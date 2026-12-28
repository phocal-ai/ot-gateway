------------------------------- MODULE RouterTurns -------------------------------
(*
 Turns for requests to devices behind one BACnet router (packages/bacnet/src/RouterTurns.ts).

 The requests to a network behind a router share a few turns, at most Max at once. A request waits for one and keeps
 it until it ends: answered, unanswered after its resends, failed unsent, or interrupted at any step. A device that
 did not answer its last request is "silent": its next request waits for the one turn all silent devices share, which
 it hands on after the request timeout while it waits on for a late answer. Answers change the number of turns:
 several slow ones in a row take one away, enough quick ones give one back (Semaphore.resize, also while requests
 hold more turns than are left).

 The model has one request per device at a time, as the polling cycle does; a device may be asked again and again.
 Any request may be answered or not (a device goes off and comes back at any time, and messages are lost), so the
 model says nothing about time. When answers count as slow or quick is left open: Shrink and Grow may happen with any
 answer.

 The rules (invariants):

 - AtMostMax: at most Max requests to devices that answered last time are under way.
 - OneSilentTurn: at most one request holds the turn of the silent devices.
 - SilentAside: a request to a device known to be silent when it was made holds none of the other turns.
 - TurnsReturned: the turns counted as taken are those that requests under way hold, however requests end.
 - SilentWasAsked: a device is silent only if its last request that ended with a verdict was sent and not answered.
 - TurnsLeft: there are 1 to Max turns.

 Not modelled: the ten minutes a request waits at most (it ends as an interrupted one does), requests that take no
 turn (writes, cancelled subscriptions), several networks (each has its own turns), and forgetting an idle network
 (it holds no turn, and its silent devices are asked once more as others).

 Bug plants one defect; each must break its rule (check.sh):

 - "early-return"       a request gives its turn back after its first attempt and is resent without   AtMostMax
 - "silent-turn-kept"   the silent turn is handed on without being taken first                        OneSilentTurn
 - "one-queue"          silent devices wait for the same turns as the others                          SilentAside
 - "lost-on-interrupt"  an interrupted request keeps its turn                                         TurnsReturned
 - "unsent-is-silent"   a request that was never sent makes its device silent                         SilentWasAsked
 - "shrink-to-none"     the last turn is taken away too                                               TurnsLeft
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    NDev,  \* devices, 1..NDev
    Max,   \* turns at most (ROUTER_TURNS)
    Bug    \* "none", or the defect to plant

Devs == 1..NDev

VARIABLES
    st,       \* per device: "idle", "waiting" (its request waits for a turn), "asked" (sent)
    lane,     \* per device: "turn" or "silent", the kind of turn its request takes
    holds,    \* per device: its request holds a turn of its lane
    limit,    \* turns there are now
    taken,    \* turns the semaphore counts as taken
    silentTaken, \* the silent turn is taken
    silent,   \* the devices that did not answer their last request
    verdict   \* per device: "none", "answered" or "unanswered", its last request that said something (history)

vars == <<st, lane, holds, limit, taken, silentTaken, silent, verdict>>

TypeOK ==
    /\ st \in [Devs -> {"idle", "waiting", "asked"}]
    /\ lane \in [Devs -> {"turn", "silent"}]
    /\ holds \in [Devs -> BOOLEAN]
    /\ limit \in 0..Max
    /\ taken \in 0..NDev
    /\ silentTaken \in BOOLEAN
    /\ silent \subseteq Devs
    /\ verdict \in [Devs -> {"none", "answered", "unanswered"}]

Init ==
    /\ st = [d \in Devs |-> "idle"]
    /\ lane = [d \in Devs |-> "turn"]
    /\ holds = [d \in Devs |-> FALSE]
    /\ limit = Max
    /\ taken = 0
    /\ silentTaken = FALSE
    /\ silent = {}
    /\ verdict = [d \in Devs |-> "none"]

\* A request is made: whether its device is silent decides which turn it waits for.
Start(d) ==
    /\ st[d] = "idle"
    /\ st' = [st EXCEPT ![d] = "waiting"]
    /\ lane' = [lane EXCEPT ![d] = IF d \in silent /\ Bug # "one-queue" THEN "silent" ELSE "turn"]
    /\ UNCHANGED <<holds, limit, taken, silentTaken, silent, verdict>>

\* Its turn comes, and it is sent.
Take(d) ==
    /\ st[d] = "waiting"
    /\ IF lane[d] = "turn"
       THEN /\ taken < limit
            /\ taken' = taken + 1
            /\ UNCHANGED silentTaken
       ELSE /\ ~silentTaken
            /\ silentTaken' = (Bug # "silent-turn-kept")
            /\ UNCHANGED taken
    /\ st' = [st EXCEPT ![d] = "asked"]
    /\ holds' = [holds EXCEPT ![d] = TRUE]
    /\ UNCHANGED <<lane, limit, silent, verdict>>

\* What a request that ends, or hands its turn on, gives back.
GiveBack(d) ==
    /\ holds' = [holds EXCEPT ![d] = FALSE]
    /\ taken' = IF holds[d] /\ lane[d] = "turn" THEN taken - 1 ELSE taken
    /\ silentTaken' = IF holds[d] /\ lane[d] = "silent" THEN FALSE ELSE silentTaken

\* The request timeout passed: a request to a silent device hands its turn on and waits for a late answer.
HandOn(d) ==
    /\ st[d] = "asked"
    /\ holds[d]
    /\ lane[d] = "silent" \/ Bug = "early-return"
    /\ GiveBack(d)
    /\ UNCHANGED <<st, lane, limit, silent, verdict>>

End(d) == st' = [st EXCEPT ![d] = "idle"] /\ GiveBack(d) /\ UNCHANGED lane

\* Answered, with a value or an error. An answer in one of the turns may change their number.
Shrink == limit' = IF limit > 1 \/ Bug = "shrink-to-none" THEN (IF limit = 0 THEN 0 ELSE limit - 1) ELSE limit
Grow == limit' = IF limit < Max THEN limit + 1 ELSE limit

Answered(d) ==
    /\ st[d] = "asked"
    /\ End(d)
    /\ silent' = silent \ {d}
    /\ verdict' = [verdict EXCEPT ![d] = "answered"]
    /\ \/ UNCHANGED limit
       \/ lane[d] = "turn" /\ (Shrink \/ Grow)

\* No answer to any attempt.
Unanswered(d) ==
    /\ st[d] = "asked"
    /\ End(d)
    /\ silent' = silent \cup {d}
    /\ verdict' = [verdict EXCEPT ![d] = "unanswered"]
    /\ UNCHANGED limit

\* It had its turn and was not sent all the same (no invoke ID, the socket failed): that says nothing of the device.
NotSent(d) ==
    /\ st[d] = "asked"
    /\ End(d)
    /\ silent' = IF Bug = "unsent-is-silent" THEN silent \cup {d} ELSE silent
    /\ UNCHANGED <<verdict, limit>>

\* Interrupted while it waits or is under way (the cycle's deadline, a config apply, the gateway stops).
Interrupt(d) ==
    /\ st[d] # "idle"
    /\ IF Bug = "lost-on-interrupt"
       THEN /\ st' = [st EXCEPT ![d] = "idle"]
            /\ holds' = [holds EXCEPT ![d] = FALSE]
            /\ UNCHANGED <<taken, silentTaken, lane>>
       ELSE End(d)
    /\ UNCHANGED <<limit, silent, verdict>>

Next == \E d \in Devs :
    Start(d) \/ Take(d) \/ HandOn(d) \/ Answered(d) \/ Unanswered(d) \/ NotSent(d) \/ Interrupt(d)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------------------------------------------

UnderWay(l) == {d \in Devs : st[d] = "asked" /\ lane[d] = l}
Holding(l) == {d \in Devs : holds[d] /\ lane[d] = l}

AtMostMax == Cardinality(UnderWay("turn")) <= Max

OneSilentTurn == Cardinality(Holding("silent")) <= 1

SilentAside == \A d \in Devs : st[d] = "waiting" /\ d \in silent => lane[d] = "silent"

TurnsReturned == taken = Cardinality(Holding("turn")) /\ silentTaken = (Holding("silent") # {})

SilentWasAsked == \A d \in silent : verdict[d] = "unanswered"

TurnsLeft == limit \in 1..Max

==================================================================================================================
