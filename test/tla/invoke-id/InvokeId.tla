--------------------------------- MODULE InvokeId ---------------------------------
(*
 BACnet invoke IDs (packages/bacnet/src/Client.ts: withPermits, allocateInvokeId, exchange, the receive loop).

 Every confirmed request takes an invoke ID (one byte, clause 20.1.2.3) of the device it goes to, each device with
 IDs of its own, and registers it as pending there. The receive loop looks an answer up among the IDs of the device
 it came from (address and network) and completes the pending request only when the answer is about that request's
 question (its service, and for data its objects, properties and array indexes). An answer about the question of the
 request that held the ID before is a late or repeated answer to it: dropped, and the request waits on. An answer
 about neither fails the request at once with no value (the device answers wrongly; the code: invalid_response).
 A request is resent with the same ID after each timeout, ends by its deadline (waiting for a permit or an ID
 counts), and on its end deletes its pending entry. An ID rests (is quarantined) for Q ticks after a request that
 was sent and got no answer, or was sent more than once, since the answer to another attempt can still arrive; a
 resting ID is never taken early, so a request that finds every ID of its device busy or resting waits, within its
 deadline. Each device has its own permits, so requests waiting on one device's IDs hold up no other device (the COV
 pool, not modelled, is taken once a request has its ID, which it holds meanwhile).

 Small constants stand in for the real ones: N IDs and P permits per device instead of 256 each, NReq requests to two devices, T ticks per attempt, Attempts attempts, a deadline of D = Attempts * T ticks,
 answers delayed up to L ticks, lost or (with Duplicates) delivered twice, one answer from another host on any ID
 (with Strays), and any request interrupted at any step. Requests 1 and 3 go to device d1: with SameQuestion they
 ask the same question (as a poll asks the same point again), otherwise different ones; request 2 goes to d2.

 The rules (invariants):

 - NoMisdelivery: an answer completes only the request it was sent for. Between requests to one device that ask
   different questions this holds however late an answer is and however often the network delivers it
   (invoke-id-late.cfg). Between two that ask the same question it assumes answers arrive within the rest (L < Q;
   the code rests at least 10 s, against a 3 s timeout) and once: invoke-id-gap-late-same-question.cfg and
   invoke-id-gap-duplicates-same-question.cfg break it, to write down the one case left, an answer that answers the
   same question again with an older value. (The code's round robin takes an answered ID again only after the
   device's other 255, which the model's N = 1 does not show.)
 - NoWrongAnswer: an answer completes only a request to the device that sent it and about the question it answers,
   however late it is and however often it is delivered.
 - OneAnswer: a request takes at most one answer.
 - EndsByDeadline: every request ends by its deadline, also while every ID is busy.
 - IdsReturned: a request that ended, however (answer, timeout, interruption), leaves no pending entry.

 The passing configs check deadlock too, but prove little by it: any request can be interrupted, so one always
 has a next step. EndsByDeadline is the liveness that matters, as a safety rule over elapsed ticks.

 Not modelled: the COV semaphore (one more pool of permits, taken in the same withPermits), segmented answers
 (aborted, then interpreted as a failure), an Error, Reject or Abort (an Error names only its service, the others
 nothing, so they count for any question on their ID and fail the request: no wrong value is taken), and a body that does not decode (it counts, and fails
 the request as invalid). The question stands for the service, object and property the code compares.

 Bug plants one defect; each must break its rule (check.sh):

 - "no-quarantine"       an ID is free again as soon as its request ends                          NoMisdelivery
 - "rest-unanswered"     only an unanswered request's ID rests, not a retried and answered one    NoMisdelivery
 - "no-check"            an answer is taken whatever question it is about, as before: one older   NoWrongAnswer
                         than the rest lands on the next request to its device
 - "early-reuse"         with no free ID out of its rest, the one whose rest ends first is taken  NoMisdelivery
 - "id-only"             the receive loop looks the ID up among any device's, not the sender's     NoMisdelivery
 - "fresh-id"            each retry takes a new ID and frees the old one at once                  NoMisdelivery
 - "answer-twice"        a second answer completes a request again (no Deferred)                  OneAnswer
 - "deadline-at-permit"  the deadline starts when the permit comes, not when the request does     EndsByDeadline
 - "keep-pending"        the release forgets to delete the pending entry                          IdsReturned
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    N,           \* invoke IDs per device, 0..N-1
    P,           \* permits per device
    NReq,        \* requests, 1..NReq; odd ones go to device "d1", even ones to "d2"
    T,           \* ticks per attempt (requestTimeout)
    Attempts,    \* attempts per request (retries + 1)
    L,           \* ticks an answer may be on the way before it is lost
    Q,           \* ticks an ID stays quarantined
    Duplicates,  \* the network may deliver an answer twice
    Strays,      \* another host ("x") may send one answer with any ID, to no request of ours
    SameQuestion, \* requests 1 and 3, both to d1, ask the same question
    Bug          \* "none", or the defect to plant

None == 0
Ids == 0..(N - 1)
NoId == N   \* not an ID: a request before its first
Reqs == 1..NReq
Dev(r) == IF r % 2 = 1 THEN "d1" ELSE "d2"
Devs == {"d1", "d2"}
Qs == {"a", "b"}
Question(r) == IF r = 3 /\ ~SameQuestion THEN "b" ELSE "a"
Stray == NReq + 1   \* the req of an answer no request of ours asked for
D == Attempts * T   \* requestDeadline
Min(a, b) == IF a < b THEN a ELSE b

VARIABLES
    st,        \* per request: "idle", "waiting" (for a permit), "active" (holds an ID), "done"
    id,        \* per request: its invoke ID once it has one, NoId before
    phase,     \* per active request: "send" (the attempt is about to be written) or "wait" (for its answer)
    sent,      \* per request: attempts written
    timer,     \* per request: ticks left in the current attempt
    left,      \* per request: ticks left until its deadline
    elapsed,   \* per request: ticks since it started (history, for EndsByDeadline)
    got,       \* per request: the request whose answer completed it, None while unanswered
    answers,   \* per request: answers it took
    pending,   \* per device and ID: the request registered on it, None when free
    quar,      \* per device and ID: ticks of quarantine left
    prevQ,     \* per device and ID: the question of the last request that was sent on it, "none" before
    wire,      \* answers on the way: [id, dev, req, q (the question it answers), age]
    strayed    \* the stray answer was sent

vars == <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar, prevQ, wire, strayed>>

Messages == [id : Ids, dev : Devs \cup {"x"}, req : Reqs \cup {Stray}, q : Qs, age : 0..L]

TypeOK ==
    /\ st \in [Reqs -> {"idle", "waiting", "active", "done"}]
    /\ id \in [Reqs -> Ids \cup {NoId}]
    /\ phase \in [Reqs -> {"send", "wait"}]
    /\ sent \in [Reqs -> 0..Attempts]
    /\ timer \in [Reqs -> 0..T]
    /\ left \in [Reqs -> 0..D]
    /\ elapsed \in [Reqs -> 0..(2 * D + 1)]
    /\ got \in [Reqs -> Reqs \cup {None, Stray}]
    /\ answers \in [Reqs -> 0..2]
    /\ pending \in [Devs -> [Ids -> Reqs \cup {None}]]
    /\ quar \in [Devs -> [Ids -> 0..Q]]
    /\ prevQ \in [Devs -> [Ids -> Qs \cup {"none"}]]
    /\ wire \subseteq Messages
    /\ strayed \in BOOLEAN

Init ==
    /\ st = [r \in Reqs |-> "idle"]
    /\ id = [r \in Reqs |-> NoId]
    /\ phase = [r \in Reqs |-> "send"]
    /\ sent = [r \in Reqs |-> 0]
    /\ timer = [r \in Reqs |-> 0]
    /\ left = [r \in Reqs |-> 0]
    /\ elapsed = [r \in Reqs |-> 0]
    /\ got = [r \in Reqs |-> None]
    /\ answers = [r \in Reqs |-> 0]
    /\ pending = [d \in Devs |-> [i \in Ids |-> None]]
    /\ quar = [d \in Devs |-> [i \in Ids |-> 0]]
    /\ prevQ = [d \in Devs |-> [i \in Ids |-> "none"]]
    /\ wire = {}
    /\ strayed = FALSE

\* allocateInvokeId: a free ID of the device out of quarantine; none while every one is pending or resting. Which
\* one the round robin picks is left open, which covers it. "early-reuse" plants the old fallback: the free one whose
\* rest ends first, or with none free (only after "keep-pending" lost an entry) the next ID, any ID here.
Free(d) == {i \in Ids : pending[d][i] = None}
Clean(d) == {i \in Free(d) : quar[d][i] = 0}
Candidates(d) ==
    IF Clean(d) # {} THEN Clean(d)
    ELSE IF Bug # "early-reuse" THEN {}
    ELSE IF Free(d) # {} THEN {i \in Free(d) : \A j \in Free(d) : quar[d][i] <= quar[d][j]}
    ELSE Ids

Active == {r \in Reqs : st[r] = "active"}

\* A request starts: withPermits notes its deadline and waits for a permit.
Start(r) ==
    /\ st[r] = "idle"
    /\ st' = [st EXCEPT ![r] = "waiting"]
    /\ left' = [left EXCEPT ![r] = D]
    /\ UNCHANGED <<id, phase, sent, timer, elapsed, got, answers, pending, quar, wire, prevQ>>

\* A permit and a rested ID before the deadline: exchangeOnce's acquire takes the ID and registers it,
\* uninterruptibly. A request without one waits, woken when a release frees an ID or a rest ends.
Acquire(r) ==
    /\ st[r] = "waiting"
    /\ Cardinality({a \in Active : Dev(a) = Dev(r)}) < P
    /\ left[r] > 0
    /\ \E i \in Candidates(Dev(r)) :
        /\ st' = [st EXCEPT ![r] = "active"]
        /\ id' = [id EXCEPT ![r] = i]
        /\ phase' = [phase EXCEPT ![r] = "send"]
        /\ pending' = [pending EXCEPT ![Dev(r)][i] = r]
        /\ quar' = [quar EXCEPT ![Dev(r)][i] = 0]
        /\ left' = IF Bug = "deadline-at-permit" THEN [left EXCEPT ![r] = D] ELSE left
    /\ UNCHANGED <<sent, timer, elapsed, got, answers, wire, prevQ>>

\* No permit or no ID by the deadline: noFreeInvokeId, a timeout. Nothing was sent.
GiveUp(r) ==
    /\ st[r] = "waiting"
    /\ left[r] = 0
    /\ st' = [st EXCEPT ![r] = "done"]
    /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, pending, quar, wire, prevQ>>

\* The release of acquireUseRelease: delete the pending entry; the ID rests if it was sent and not answered, or
\* sent more than once.
Rests(r) ==
    CASE Bug = "no-quarantine" -> FALSE
      [] Bug = "rest-unanswered" -> answers[r] = 0
      [] OTHER -> sent[r] > 0 /\ (answers[r] = 0 \/ sent[r] > 1)

Release(r) ==
    LET d == Dev(r)
        i == id[r] IN
    /\ st' = [st EXCEPT ![r] = "done"]
    /\ pending' = IF Bug = "keep-pending" THEN pending ELSE [pending EXCEPT ![d][i] = None]
    /\ quar' = IF Rests(r) THEN [quar EXCEPT ![d][i] = Q] ELSE quar
    /\ prevQ' = IF sent[r] > 0 THEN [prevQ EXCEPT ![d][i] = Question(r)] ELSE prevQ

\* An attempt: the budget is the request timeout or what is left of the deadline; none starts after it. The device
\* answers on the wire (Lose drops the answer, or the request, which looks the same from here).
Send(r) ==
    /\ st[r] = "active"
    /\ phase[r] = "send"
    /\ answers[r] = 0
    /\ IF left[r] = 0
       THEN /\ Release(r)
            /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, wire>>
       ELSE /\ phase' = [phase EXCEPT ![r] = "wait"]
            /\ sent' = [sent EXCEPT ![r] = @ + 1]
            /\ timer' = [timer EXCEPT ![r] = Min(T, left[r])]
            /\ wire' = wire \cup {[id |-> id[r], dev |-> Dev(r), req |-> r, q |-> Question(r), age |-> 0]}
            /\ UNCHANGED <<st, id, left, elapsed, got, answers, pending, quar, prevQ>>

\* The attempt timed out: resend with the same ID (clause 5.4.4.1), or end with a timeout after the last.
Timeout(r) ==
    /\ st[r] = "active"
    /\ phase[r] = "wait"
    /\ answers[r] = 0
    /\ timer[r] = 0
    /\ IF sent[r] < Attempts
       THEN IF Bug = "fresh-id"
            THEN \E j \in {k \in Ids : (pending[Dev(r)][k] = None /\ quar[Dev(r)][k] = 0) \/ k = id[r]} :
                    /\ phase' = [phase EXCEPT ![r] = "send"]
                    /\ id' = [id EXCEPT ![r] = j]
                    /\ pending' = [[pending EXCEPT ![Dev(r)][id[r]] = None] EXCEPT ![Dev(r)][j] = r]
                    /\ quar' = [quar EXCEPT ![Dev(r)][j] = 0]
                    /\ UNCHANGED <<st, sent, timer, left, elapsed, got, answers, wire, prevQ>>
            ELSE /\ phase' = [phase EXCEPT ![r] = "send"]
                 /\ UNCHANGED <<st, id, sent, timer, left, elapsed, got, answers, pending, quar, wire, prevQ>>
       ELSE /\ Release(r)
            /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, wire>>

\* The answer came: the request ends.
Answered(r) ==
    /\ st[r] = "active"
    /\ answers[r] > 0
    /\ Release(r)
    /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, wire>>

\* Interrupted at any step (the device's fiber stopped, a config apply): waiting gives up, active releases.
Interrupt(r) ==
    /\ st[r] \in {"waiting", "active"}
    /\ IF st[r] = "waiting"
       THEN /\ st' = [st EXCEPT ![r] = "done"]
            /\ UNCHANGED <<pending, quar, prevQ>>
       ELSE Release(r)
    /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, wire>>

\* The receive loop: the pending request on the answer's ID among the IDs of the device that answered takes it, if
\* the answer is about its question (Deferred.succeed, which does nothing the second time). One about the question
\* of the request that held the ID before is dropped (a late or repeated answer to it); one about neither fails the
\* request, without a value. An answer from a host we asked nothing has no IDs to look in. "id-only" looks among any
\* device's.
Lookup(m) == IF Bug = "id-only" THEN Devs ELSE IF m.dev \in Devs THEN {m.dev} ELSE {}

Deliver(m) ==
    /\ m \in wire
    /\ \E d \in Lookup(m) :
        LET p == pending[d][m.id] IN
        IF p = None \/ (answers[p] > 0 /\ Bug # "answer-twice")
        THEN UNCHANGED <<answers, got>>
        ELSE IF Bug = "no-check" \/ m.q = Question(p)
        THEN /\ answers' = [answers EXCEPT ![p] = Min(@ + 1, 2)]
             /\ got' = IF answers[p] = 0 \/ got[p] = p THEN [got EXCEPT ![p] = m.req] ELSE got
        ELSE IF m.q = prevQ[d][m.id]
        THEN UNCHANGED <<answers, got>>
        \* about neither: the device answers wrongly, and the request fails at once (invalid_response)
        ELSE /\ answers' = [answers EXCEPT ![p] = Min(@ + 1, 2)]
             /\ UNCHANGED got
    /\ \/ wire' = wire \ {m}
       \/ Duplicates /\ wire' = wire
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, pending, quar, prevQ>>

\* Another host sends an answer with an ID of its choosing (a device that mixes up its peers, or a spoofer).
StrayAnswer(i) ==
    /\ Strays /\ ~strayed
    /\ strayed' = TRUE
    /\ wire' = wire \cup {[id |-> i, dev |-> "x", req |-> Stray, q |-> "a", age |-> 0]}
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar, prevQ>>

Lose(m) ==
    /\ m \in wire
    /\ wire' = wire \ {m}
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar, prevQ>>

\* Steps the code takes at once, before time goes on: a write after the ID, the end after an answer or the last
\* timeout, the give-up at the deadline.
Urgent ==
    \E r \in Reqs :
        \/ st[r] = "active" /\ (phase[r] = "send" \/ answers[r] > 0 \/ timer[r] = 0)
        \/ st[r] = "waiting" /\ left[r] = 0

Running == {r \in Reqs : st[r] \in {"waiting", "active"}}

Tick ==
    /\ ~Urgent
    /\ Running # {} \/ wire # {} \/ \E d \in Devs, i \in Ids : quar[d][i] > 0
    /\ left' = [r \in Reqs |-> IF r \in Running THEN left[r] - 1 ELSE left[r]]
    /\ timer' = [r \in Reqs |-> IF st[r] = "active" THEN timer[r] - 1 ELSE timer[r]]
    /\ elapsed' = [r \in Reqs |-> IF r \in Running THEN elapsed[r] + 1 ELSE elapsed[r]]
    /\ quar' = [d \in Devs |-> [i \in Ids |-> IF quar[d][i] > 0 THEN quar[d][i] - 1 ELSE 0]]
    /\ wire' = {[m EXCEPT !.age = m.age + 1] : m \in {n \in wire : n.age < L}}
    /\ UNCHANGED <<st, id, phase, sent, got, answers, pending, prevQ>>

\* Every request has ended and nothing is left on the wire or in quarantine: the model stops here on purpose.
Finished ==
    /\ \A r \in Reqs : st[r] = "done"
    /\ wire = {}
    /\ \A d \in Devs, i \in Ids : quar[d][i] = 0
    /\ UNCHANGED vars

Next ==
    \/ /\ \/ \E r \in Reqs : Start(r) \/ Acquire(r) \/ GiveUp(r) \/ Send(r) \/ Timeout(r) \/ Answered(r) \/ Interrupt(r)
          \/ \E m \in wire : Deliver(m) \/ Lose(m)
          \/ Tick
       /\ UNCHANGED strayed
    \/ \E i \in Ids : StrayAnswer(i)
    \/ Finished

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------------------------------------------

NoMisdelivery == \A r \in Reqs : got[r] \in {None, r}

NoWrongAnswer ==
    \A r \in Reqs : got[r] = None \/ (got[r] # Stray /\ Dev(got[r]) = Dev(r) /\ Question(got[r]) = Question(r))

OneAnswer == \A r \in Reqs : answers[r] <= 1

EndsByDeadline == \A r \in Reqs : st[r] \in {"waiting", "active"} => elapsed[r] <= D

IdsReturned == \A d \in Devs, i \in Ids : pending[d][i] # None => st[pending[d][i]] = "active"

=================================================================================================================
