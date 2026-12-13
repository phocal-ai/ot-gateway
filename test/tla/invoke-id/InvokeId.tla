--------------------------------- MODULE InvokeId ---------------------------------
(*
 BACnet invoke IDs (packages/bacnet/src/Client.ts: withPermits, allocateInvokeId, exchange, the receive loop).

 Every confirmed request takes an invoke ID (one byte, clause 20.1.2.3) and registers it as pending with the
 device it went to. The receive loop completes the pending request whose ID, address and network match an answer.
 A request is resent with the same ID after each timeout, ends by its deadline (waiting for a permit or an ID
 counts), and on its end deletes its pending entry. An ID rests (is quarantined) for Q ticks after a request that
 was sent and got no answer, or was sent more than once, since the answer to another attempt can still arrive; a
 resting ID is never taken early, so a request that finds every ID busy or resting waits, within its deadline.

 Small constants stand in for the real ones: N IDs instead of 256 (the semaphore holds N permits), NReq requests
 to two devices, T ticks per attempt, Attempts attempts, a deadline of D = Attempts * T ticks, answers delayed up
 to L ticks, lost or (with Duplicates) delivered twice, one answer from another host on any ID (with Strays),
 and any request interrupted at any step.

 The rules (invariants):

 - NoMisdelivery: an answer completes only the request it was sent for. This assumes answers arrive in less than
   the rest (L < Q; the code rests at least 10 s, against a 3 s timeout) and that the network does not deliver one
   answer twice: invoke-id-gap-late-answer.cfg (L = Q) and invoke-id-gap-duplicates.cfg break it, to write that down.
 - OneAnswer: a request takes at most one answer.
 - EndsByDeadline: every request ends by its deadline, also while every ID is busy.
 - IdsReturned: a request that ended, however (answer, timeout, interruption), leaves no pending entry.

 The passing configs check deadlock too, but prove little by it: any request can be interrupted, so one always
 has a next step. EndsByDeadline is the liveness that matters, as a safety rule over elapsed ticks.

 Not modelled: the COV semaphore (one more pool of permits, taken in the same withPermits), segmented answers
 (aborted, then interpreted as a failure), and what the answer says: the model asks only which request's answer
 completed which request, so a wrong-service answer that fails a request still counts as misdelivered.

 Bug plants one defect; each must break its rule (check.sh):

 - "no-quarantine"       an ID is free again as soon as its request ends                          NoMisdelivery
 - "rest-unanswered"     only an unanswered request's ID rests, not a retried and answered one    NoMisdelivery
 - "early-reuse"         with no free ID out of its rest, the one whose rest ends first is taken  NoMisdelivery
 - "id-only"             the receive loop matches on the ID alone, not the device                 NoMisdelivery
 - "fresh-id"            each retry takes a new ID and frees the old one at once                  NoMisdelivery
 - "answer-twice"        a second answer completes a request again (no Deferred)                  OneAnswer
 - "deadline-at-permit"  the deadline starts when the permit comes, not when the request does     EndsByDeadline
 - "keep-pending"        the release forgets to delete the pending entry                          IdsReturned
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    N,           \* invoke IDs, 0..N-1, and the semaphore's permits
    NReq,        \* requests, 1..NReq; odd ones go to device "d1", even ones to "d2"
    T,           \* ticks per attempt (requestTimeout)
    Attempts,    \* attempts per request (retries + 1)
    L,           \* ticks an answer may be on the way before it is lost
    Q,           \* ticks an ID stays quarantined
    Duplicates,  \* the network may deliver an answer twice
    Strays,      \* another host ("x") may send one answer with any ID, to no request of ours
    Bug          \* "none", or the defect to plant

None == 0
Ids == 0..(N - 1)
NoId == N   \* not an ID: a request before its first
Reqs == 1..NReq
Dev(r) == IF r % 2 = 1 THEN "d1" ELSE "d2"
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
    pending,   \* per ID: the request registered on it, None when free
    quar,      \* per ID: ticks of quarantine left
    wire,      \* answers on the way: [id, dev, req, age]
    strayed    \* the stray answer was sent

vars == <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar, wire, strayed>>

Messages == [id : Ids, dev : {"d1", "d2", "x"}, req : Reqs \cup {Stray}, age : 0..L]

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
    /\ pending \in [Ids -> Reqs \cup {None}]
    /\ quar \in [Ids -> 0..Q]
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
    /\ pending = [i \in Ids |-> None]
    /\ quar = [i \in Ids |-> 0]
    /\ wire = {}
    /\ strayed = FALSE

\* allocateInvokeId: a free ID out of quarantine; none while every ID is pending or resting. Which one the round
\* robin picks is left open, which covers it. "early-reuse" plants the old fallback: the free one whose rest ends
\* first, or with none free (only after "keep-pending" lost an entry) nextInvokeId, any ID here.
Free == {i \in Ids : pending[i] = None}
Clean == {i \in Free : quar[i] = 0}
Candidates ==
    IF Clean # {} THEN Clean
    ELSE IF Bug # "early-reuse" THEN {}
    ELSE IF Free # {} THEN {i \in Free : \A j \in Free : quar[i] <= quar[j]}
    ELSE Ids

Active == {r \in Reqs : st[r] = "active"}

\* A request starts: withPermits notes its deadline and waits for a permit.
Start(r) ==
    /\ st[r] = "idle"
    /\ st' = [st EXCEPT ![r] = "waiting"]
    /\ left' = [left EXCEPT ![r] = D]
    /\ UNCHANGED <<id, phase, sent, timer, elapsed, got, answers, pending, quar, wire>>

\* A permit and a rested ID before the deadline: exchangeOnce's acquire takes the ID and registers it,
\* uninterruptibly. A request without one waits, woken when a release frees an ID or a rest ends.
Acquire(r) ==
    /\ st[r] = "waiting"
    /\ Cardinality(Active) < N
    /\ left[r] > 0
    /\ \E i \in Candidates :
        /\ st' = [st EXCEPT ![r] = "active"]
        /\ id' = [id EXCEPT ![r] = i]
        /\ phase' = [phase EXCEPT ![r] = "send"]
        /\ pending' = [pending EXCEPT ![i] = r]
        /\ quar' = [quar EXCEPT ![i] = 0]
        /\ left' = IF Bug = "deadline-at-permit" THEN [left EXCEPT ![r] = D] ELSE left
    /\ UNCHANGED <<sent, timer, elapsed, got, answers, wire>>

\* No permit or no ID by the deadline: noFreeInvokeId, a timeout. Nothing was sent.
GiveUp(r) ==
    /\ st[r] = "waiting"
    /\ left[r] = 0
    /\ st' = [st EXCEPT ![r] = "done"]
    /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, pending, quar, wire>>

\* The release of acquireUseRelease: delete the pending entry; the ID rests if it was sent and not answered, or
\* sent more than once.
Rests(r) ==
    CASE Bug = "no-quarantine" -> FALSE
      [] Bug = "rest-unanswered" -> answers[r] = 0
      [] OTHER -> sent[r] > 0 /\ (answers[r] = 0 \/ sent[r] > 1)

Release(r) ==
    LET i == id[r] IN
    /\ st' = [st EXCEPT ![r] = "done"]
    /\ pending' = IF Bug = "keep-pending" THEN pending ELSE [pending EXCEPT ![i] = None]
    /\ quar' = IF Rests(r) THEN [quar EXCEPT ![i] = Q] ELSE quar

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
            /\ wire' = wire \cup {[id |-> id[r], dev |-> Dev(r), req |-> r, age |-> 0]}
            /\ UNCHANGED <<st, id, left, elapsed, got, answers, pending, quar>>

\* The attempt timed out: resend with the same ID (clause 5.4.4.1), or end with a timeout after the last.
Timeout(r) ==
    /\ st[r] = "active"
    /\ phase[r] = "wait"
    /\ answers[r] = 0
    /\ timer[r] = 0
    /\ IF sent[r] < Attempts
       THEN IF Bug = "fresh-id"
            THEN \E j \in {k \in Ids : (pending[k] = None /\ quar[k] = 0) \/ k = id[r]} :
                    /\ phase' = [phase EXCEPT ![r] = "send"]
                    /\ id' = [id EXCEPT ![r] = j]
                    /\ pending' = [[pending EXCEPT ![id[r]] = None] EXCEPT ![j] = r]
                    /\ quar' = [quar EXCEPT ![j] = 0]
                    /\ UNCHANGED <<st, sent, timer, left, elapsed, got, answers, wire>>
            ELSE /\ phase' = [phase EXCEPT ![r] = "send"]
                 /\ UNCHANGED <<st, id, sent, timer, left, elapsed, got, answers, pending, quar, wire>>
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
            /\ UNCHANGED <<pending, quar>>
       ELSE Release(r)
    /\ UNCHANGED <<id, phase, sent, timer, left, elapsed, got, answers, wire>>

\* The receive loop: the pending request on the answer's ID, if it went to the device that answered, takes it
\* (Deferred.succeed, which does nothing the second time).
Deliver(m) ==
    /\ m \in wire
    /\ LET p == pending[m.id] IN
       IF /\ p # None
          /\ Bug = "id-only" \/ Dev(p) = m.dev
          /\ answers[p] = 0 \/ Bug = "answer-twice"
       THEN /\ answers' = [answers EXCEPT ![p] = Min(@ + 1, 2)]
            /\ got' = IF answers[p] = 0 \/ got[p] = p THEN [got EXCEPT ![p] = m.req] ELSE got
       ELSE UNCHANGED <<answers, got>>
    /\ \/ wire' = wire \ {m}
       \/ Duplicates /\ wire' = wire
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, pending, quar>>

\* Another host sends an answer with an ID of its choosing (a device that mixes up its peers, or a spoofer).
StrayAnswer(i) ==
    /\ Strays /\ ~strayed
    /\ strayed' = TRUE
    /\ wire' = wire \cup {[id |-> i, dev |-> "x", req |-> Stray, age |-> 0]}
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar>>

Lose(m) ==
    /\ m \in wire
    /\ wire' = wire \ {m}
    /\ UNCHANGED <<st, id, phase, sent, timer, left, elapsed, got, answers, pending, quar>>

\* Steps the code takes at once, before time goes on: a write after the ID, the end after an answer or the last
\* timeout, the give-up at the deadline.
Urgent ==
    \E r \in Reqs :
        \/ st[r] = "active" /\ (phase[r] = "send" \/ answers[r] > 0 \/ timer[r] = 0)
        \/ st[r] = "waiting" /\ left[r] = 0

Running == {r \in Reqs : st[r] \in {"waiting", "active"}}

Tick ==
    /\ ~Urgent
    /\ Running # {} \/ wire # {} \/ \E i \in Ids : quar[i] > 0
    /\ left' = [r \in Reqs |-> IF r \in Running THEN left[r] - 1 ELSE left[r]]
    /\ timer' = [r \in Reqs |-> IF st[r] = "active" THEN timer[r] - 1 ELSE timer[r]]
    /\ elapsed' = [r \in Reqs |-> IF r \in Running THEN elapsed[r] + 1 ELSE elapsed[r]]
    /\ quar' = [i \in Ids |-> IF quar[i] > 0 THEN quar[i] - 1 ELSE 0]
    /\ wire' = {[m EXCEPT !.age = m.age + 1] : m \in {n \in wire : n.age < L}}
    /\ UNCHANGED <<st, id, phase, sent, got, answers, pending>>

\* Every request has ended and nothing is left on the wire or in quarantine: the model stops here on purpose.
Finished ==
    /\ \A r \in Reqs : st[r] = "done"
    /\ wire = {}
    /\ \A i \in Ids : quar[i] = 0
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

OneAnswer == \A r \in Reqs : answers[r] <= 1

EndsByDeadline == \A r \in Reqs : st[r] \in {"waiting", "active"} => elapsed[r] <= D

IdsReturned == \A i \in Ids : pending[i] # None => st[pending[i]] = "active"

=================================================================================================================
