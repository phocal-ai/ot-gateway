----------------------------------- MODULE Cov -----------------------------------
(*
 BACnet change-of-value subscriptions and the handoff between polling and pushing, for one device
 (packages/bacnet/src/Driver.ts: makeCovSubscriptions, toPoll and readDue; packages/core/src/Pipeline.ts:
 decideReading).

 Four actors act on their own:

 - the maintain fiber subscribes, renews and retries each object that is due (SubscribeCOV, unconfirmed), in rounds.
   A round reads where the device is found, whether it is reachable, and which objects are due once, at its start,
   and asks them there, several at a time, even when a cycle finds the device elsewhere or loses it meanwhile. A round
   at another address than the last one's draws a new process identifier first and forgets every subscription, since
   whoever answered at the last address knows the old one. An
   attempt is sent, then answered: accepted, refused, or silent (no answer, a busy abort, or an answer lost on the
   way back, in which case the device holds the subscription all the same);
 - the polling cycle starts (the pipeline takes polledSince, toPoll leaves out the objects that count as live),
   finds the device (at its address, by Who-Is after it was lost, or behind another route when a fixed address is
   checked again), reads, and hands its values to the pipeline, which drops a polled value when a pushed one for the
   same point was handled after polledSince. A cycle that times out marks the device lost: the next cycle reads
   every object, no round starts meanwhile, and the cycle that reaches it again calls resync, as does the first cycle
   after a BACnet/SC hub took the gateway anew (what was sent meanwhile is gone, and the gateway's address may be
   another, which the device's subscriptions do not name). Any other failure (a
   socket error, a busy device, every point refused) fails the cycle and changes nothing else;
 - the notification stream takes notifications, stamped as they arrive (receivedAt): one from the address the device
   is found at, for this device, counts (heardAt); any other is ignored. One that counts waits (in the driver's
   queue, the stream's buffer, the limit on a point that pushes faster than once a second, which keeps the newest
   for about a second at most and never lets a point's values pass each other, or for the pipeline's permit) until the pipeline handles it: published, unless a poll
   begun after it arrived was published meanwhile (polledAt), and marking a cycle in progress that began before it
   arrived, whose polled value is then dropped (pushedAt);
 - the device: its subscription table, each entry with the lifetime left, a present value per object that changes
   (each change notifies, as does each subscription it accepts), and its faults: it goes away and comes back,
   restarts (an empty table), or moves to another address (its table stays: an entry names the subscriber).

 The scope of the stream ends with stop: the maintain fiber, forked into that scope after stop was added as its
 finalizer, is interrupted first, then stop forgets every subscription and cancels them (each cancel may be lost).

 Time is in ticks of a quarter lifetime (75 s at the default 300 s), so every timer is a small count of ticks that
 goes down at each tick. Assumptions: a request, a polling cycle, a notification's flight and its wait to be handled
 each end within a tick (Tick waits for them; a notification still in flight at a tick is lost), and a restart
 drops what the device had in flight. MaxQueued bounds how many wait to be handled at once (a notification that
 would exceed it stays on the way), to keep the state space small.

 The rules (invariants). WouldSkip(o) is what toPoll decides: the device is not lost and the object counts as live.

 - PolledOrPushed: every polling cycle reads at least one object, also when every point is pushed, so a device
   that stops answering is noticed within a cycle, not when its subscriptions lapse.
 - BlindBounded: a point the cycle skips while the device holds no subscription for it (restarted, lapsed, gone)
   has been so for less than a lifetime, and never since a recovery the gateway saw.
 - RefusedIsPolled: an object the device refused is never skipped.
 - MovedNotLive: an object subscribed at a new address does not count as live until a notification arrives after
   that subscription.
 - NewestWins: a value known to be older is never published after a newer one: a polled value after a push that
   arrived after its cycle began, or a pushed value after a poll whose cycle began after the push arrived.
 - PolledKept: a polled value is dropped only for a push that arrived after its cycle began, so a push that only
   waited to be handled does not leave the point at its older value.
 - StopClears: after stop nothing is subscribed on the gateway side, so every point is polled.
 - BacksOff: an object is not asked again before its wait (renewal, retry or refusal) ends, unless the device was
   found at another address since it was last asked where it is found.

 A deadlock is a check on the model (the clock always moves on), not a rule.

 Not modeled: the order of a round and when it ends early after several silent attempts in a row (any order and
 any early end are explored, and only throughput depends on them), how many attempts run side by side, the busy backoff (a failed cycle or a silent
 attempt), an unusable value in a notification (the object is then polled, as when nothing was heard), publish
 failures (the outbox model), and wall-clock time (every timer here is monotonic, as in the code).

 Bug plants one defect; each must break its rule (check.sh):

 - "no-probe"              a cycle where every point is pushed reads nothing                   PolledOrPushed
 - "live-without-heard"    live does not ask when the object was last heard from               BlindBounded
 - "resync-keeps-heard"    resync forgets the subscriptions' schedule but keeps heardAt        BlindBounded
 - "session-keeps-heard"   a new hub session forgets the schedule but keeps heardAt          BlindBounded
 - "refused-keeps-sub"     a refusal leaves subscribedAt set                                   RefusedIsPolled
 - "move-keeps-subs"       a new process identifier for a new address forgets nothing          MovedNotLive, BacksOff
 - "no-pushed-check"       the pipeline publishes a polled value whatever was pushed meanwhile NewestWins
 - "no-push-drop"          a push older than a published poll is published all the same       NewestWins
 - "stamp-on-handle"       pushes are ordered by when they are handled, not when they arrived  PolledKept
 - "stop-before-interrupt" stop runs while an attempt is still out, and its answer lands after StopClears
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Objects,       \* the subscribed objects, each with its present-value points
    Addrs,         \* addresses the device can be at
    None,          \* no address
    Lifetime,      \* the subscription lifetime, in ticks
    Renew,         \* renew this many ticks after an accepted subscription (renewMs: half the lifetime)
    RetryBase,     \* wait after the first silent attempt (retryMs), doubling up to RetryMax (retryMaxMs)
    RetryMax,
    RefusedRetry,  \* wait after a refusal (refusedRetryMs)
    MaxVal,        \* the device's values are 0..MaxVal, each change one up
    MaxQueued,     \* notifications waiting to be handled at once; one more stays on the way meanwhile
    Bug            \* "none", or the defect to plant

ASSUME Renew < Lifetime /\ RetryBase <= RetryMax /\ None \notin Addrs

\* The first point, read when every point is pushed so that the device is still asked (toPoll's probe).
Probe == CHOOSE o \in Objects : TRUE
\* A heard age that means never heard, or heard a lifetime ago or longer.
NoHear == Lifetime
Min(a, b) == IF a <= b THEN a ELSE b
Max(a, b) == IF a >= b THEN a ELSE b
MaxWait == Max(Renew, Max(RetryMax, RefusedRetry))
SilentCap == 2
NoAttempt == [kind |-> "none", at |-> None]
Attempts == [kind : {"accepted", "refused", "silent"}, at : Addrs] \cup {NoAttempt}
Notifications == [obj : Objects, val : 0..MaxVal, from : Addrs]
Queued == [obj : Objects, val : 0..MaxVal, after : BOOLEAN, older : BOOLEAN]

VARIABLES
    \* The gateway's state per object (CovObject), and the stream's end.
    subAt,      \* subscribedAt: the address the live subscription was made at, or None
    heard,      \* ticks since the last notification that counted (heardAt); NoHear for none or too old
    wait,       \* ticks until the object is due (nextAttemptAt)
    silent,     \* attempts in a row without an answer (capped: the wait stops doubling at RetryMax)
    refused,    \* the device refuses the object
    pending,    \* the attempt out for the object: what will be answered, where it went
    stopped,    \* stop ran
    roundAt,    \* the address the maintain round in progress subscribes at (taken once, at its start), or None
    toldAt,     \* the address the process identifier in use was last sent to (toldAt), or None
    roundLeft,  \* the objects due at the round's start that it has not asked yet
    \* The polling cycle and the pipeline.
    location,   \* where the device is found, or None
    lost,       \* the last cycle could not reach the device (lostCycles > 0)
    phase,      \* "idle", "started" (polledSince taken, toPoll done), "read" (values in hand)
    polled,     \* the objects this cycle reads
    probe,      \* this cycle reads only to ask the device: its value is not a reading
    readVal,    \* the values the cycle read
    pushedDuring, \* a pushed value that arrived after the cycle's polledSince was handled (pushedAt >= polledSince)
    queued,     \* notifications that arrived and wait to be handled: value, whether they arrived after the cycle in
                \* progress began, whether a poll begun after they arrived was published since (they are older)
    \* The device.
    devUp,      \* it answers
    devAddr,    \* where it is
    devTable,   \* per object, the ticks its subscription for the gateway has left; 0: none
    devVal,     \* per object, its present value
    inFlight,   \* notifications on the way
    \* History, for the rules.
    pubPush,    \* per object, the newest value published from a push
    pubPoll,    \* per object, the newest value published from a poll
    afterHandled, \* per object, a push that arrived after the cycle in progress began was handled
    droppedNewer, \* a polled value was dropped though no push that arrived after its cycle began was handled
    regressed,  \* a polled value was published after a newer pushed one
    blindAge,   \* per object, ticks since the device stopped holding a subscription it notifies from
    blindSeen,  \* per object, the gateway found the device again since then
    heardSinceSub, \* per object, a notification counted since the subscription was made at its address
    movedSinceAttempt, \* per object, the device was found at another address since it was last asked where it is found
    earlyRetry  \* an object was asked before its wait ended, the device not having moved

gw == <<subAt, heard, wait, silent, refused, pending, stopped>>
rnd == <<roundAt, roundLeft, toldAt>>
poll == <<location, lost, phase, polled, probe, readVal, pushedDuring, queued>>
dev == <<devUp, devAddr, devTable, devVal, inFlight>>
ghost == <<pubPush, pubPoll, afterHandled, droppedNewer, regressed, blindAge, blindSeen, heardSinceSub, movedSinceAttempt, earlyRetry>>
vars == <<gw, rnd, poll, dev, ghost>>

\* The object is pushing (live): subscribed where the device is found, and heard from within the lifetime.
Live(o) == location # None /\ subAt[o] = location /\ (Bug = "live-without-heard" \/ heard[o] < Lifetime)

\* toPoll leaves the object out: the device is not lost, and the object is live.
WouldSkip(o) == ~lost /\ Live(o)

\* The device holds a subscription for the object and can notify.
Holds(up, table, o) == up /\ table[o] > 0

\* A step that changes devUp or devTable: a blind period ends, or a new one starts, where Holds changes.
BlindStep(up2, table2) ==
    /\ blindAge' = [o \in Objects |-> IF Holds(devUp, devTable, o) \/ Holds(up2, table2, o) THEN 0 ELSE blindAge[o]]
    /\ blindSeen' = [o \in Objects |-> IF Holds(devUp, devTable, o) \/ Holds(up2, table2, o) THEN FALSE ELSE blindSeen[o]]

TypeOK ==
    /\ subAt \in [Objects -> Addrs \cup {None}]
    /\ heard \in [Objects -> 0..NoHear]
    /\ wait \in [Objects -> 0..MaxWait]
    /\ silent \in [Objects -> 0..SilentCap]
    /\ refused \in [Objects -> BOOLEAN]
    /\ pending \in [Objects -> Attempts]
    /\ stopped \in BOOLEAN
    /\ roundAt \in Addrs \cup {None}
    /\ roundLeft \subseteq Objects
    /\ toldAt \in Addrs \cup {None}
    /\ location \in Addrs \cup {None}
    /\ lost \in BOOLEAN
    /\ phase \in {"idle", "started", "read"}
    /\ polled \subseteq Objects
    /\ probe \in BOOLEAN
    /\ readVal \in [Objects -> 0..MaxVal]
    /\ pushedDuring \in [Objects -> BOOLEAN]
    /\ queued \subseteq Queued
    /\ devUp \in BOOLEAN
    /\ devAddr \in Addrs
    /\ devTable \in [Objects -> 0..Lifetime]
    /\ devVal \in [Objects -> 0..MaxVal]
    /\ inFlight \subseteq Notifications
    /\ pubPush \in [Objects -> 0..MaxVal]
    /\ pubPoll \in [Objects -> 0..MaxVal]
    /\ afterHandled \in [Objects -> BOOLEAN]
    /\ droppedNewer \in BOOLEAN
    /\ regressed \in BOOLEAN
    /\ blindAge \in [Objects -> 0..Lifetime]
    /\ blindSeen \in [Objects -> BOOLEAN]
    /\ heardSinceSub \in [Objects -> BOOLEAN]
    /\ movedSinceAttempt \in [Objects -> BOOLEAN]
    /\ earlyRetry \in BOOLEAN

Init ==
    /\ subAt = [o \in Objects |-> None]
    /\ heard = [o \in Objects |-> NoHear]
    /\ wait = [o \in Objects |-> 0]
    /\ silent = [o \in Objects |-> 0]
    /\ refused = [o \in Objects |-> FALSE]
    /\ pending = [o \in Objects |-> NoAttempt]
    /\ stopped = FALSE
    /\ roundAt = None
    /\ roundLeft = {}
    /\ toldAt = None
    /\ location = None
    /\ lost = FALSE
    /\ phase = "idle"
    /\ polled = {}
    /\ probe = FALSE
    /\ readVal = [o \in Objects |-> 0]
    /\ pushedDuring = [o \in Objects |-> FALSE]
    /\ queued = {}
    /\ devUp = TRUE
    /\ devAddr \in Addrs
    /\ devTable = [o \in Objects |-> 0]
    /\ devVal = [o \in Objects |-> 0]
    /\ inFlight = {}
    /\ pubPush = [o \in Objects |-> 0]
    /\ pubPoll = [o \in Objects |-> 0]
    /\ afterHandled = [o \in Objects |-> FALSE]
    /\ droppedNewer = FALSE
    /\ regressed = FALSE
    /\ blindAge = [o \in Objects |-> 0]
    /\ blindSeen = [o \in Objects |-> FALSE]
    /\ heardSinceSub = [o \in Objects |-> FALSE]
    /\ movedSinceAttempt = [o \in Objects |-> FALSE]
    /\ earlyRetry = FALSE

---------------------------------------------------------------------------------------------------------------
\* The maintain fiber (maintain, attempt).

\* Due: its wait is over, or it is subscribed at an address the device has left.
Due(o) == wait[o] = 0 \/ (subAt[o] # None /\ subAt[o] # location)

\* A round starts while the device is found and not lost. It reads where the device is, and which objects are due,
\* once: a cycle that finds the device elsewhere or loses it meanwhile does not change what the round does.
RoundStart ==
    /\ ~stopped
    /\ roundAt = None
    /\ location # None
    /\ ~lost
    /\ LET anew == toldAt # None /\ toldAt # location
       IN /\ anew \/ \E o \in Objects : Due(o)
          /\ roundLeft' = IF anew /\ Bug # "move-keeps-subs" THEN Objects ELSE {o \in Objects : Due(o)}
          \* A new process identifier (processIdFor): nothing subscribed under the old one counts, everything is due.
          /\ IF anew /\ Bug # "move-keeps-subs"
             THEN /\ subAt' = [o \in Objects |-> None]
                  /\ heard' = [o \in Objects |-> NoHear]
                  /\ wait' = [o \in Objects |-> 0]
                  /\ silent' = [o \in Objects |-> 0]
             ELSE UNCHANGED <<subAt, heard, wait, silent>>
    /\ roundAt' = location
    /\ toldAt' = location
    /\ UNCHANGED <<refused, pending, stopped, poll, dev, ghost>>

\* A round ends when no attempt of it is out: every due object asked, or early, after several got no answer.
RoundEnd ==
    /\ roundAt # None
    /\ \A o \in Objects : pending[o] = NoAttempt
    /\ roundAt' = None
    /\ roundLeft' = {}
    /\ UNCHANGED <<gw, toldAt, poll, dev, ghost>>

\* Send SubscribeCOV for an object of the round, at the round's address. What the device does happens now; the
\* gateway learns the outcome in AttemptAnswer.
AttemptSend(o) ==
    /\ ~stopped
    /\ roundAt # None
    /\ o \in roundLeft
    /\ pending[o] = NoAttempt
    /\ roundLeft' = roundLeft \ {o}
    /\ LET reaches == devUp /\ devAddr = roundAt
       IN \E kind \in (IF reaches THEN {"accepted", "refused", "silent"} ELSE {"silent"}) :
          \* An accepted subscription is in the table; one whose answer was lost may be.
          \E took \in (IF reaches /\ kind = "accepted" THEN {TRUE}
                       ELSE IF reaches /\ kind = "silent" THEN BOOLEAN ELSE {FALSE}) :
             LET table2 == IF took THEN [devTable EXCEPT ![o] = Lifetime] ELSE devTable
             IN /\ pending' = [pending EXCEPT ![o] = [kind |-> kind, at |-> roundAt]]
                /\ devTable' = table2
                \* The device notifies the current value of a subscription it accepts.
                /\ inFlight' = IF took THEN inFlight \cup {[obj |-> o, val |-> devVal[o], from |-> devAddr]}
                               ELSE inFlight
                /\ BlindStep(devUp, table2)
                /\ earlyRetry' = (earlyRetry \/ (wait[o] > 0 /\ ~movedSinceAttempt[o]))
                /\ movedSinceAttempt' = IF roundAt = location THEN [movedSinceAttempt EXCEPT ![o] = FALSE]
                                        ELSE movedSinceAttempt
    /\ UNCHANGED <<subAt, heard, wait, silent, refused, stopped, roundAt, toldAt, poll, devUp, devAddr, devVal,
                   pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub>>

\* The gateway takes the outcome and schedules the next attempt by it.
AttemptAnswer(o) ==
    /\ pending[o] # NoAttempt
    /\ LET p == pending[o] IN
       CASE p.kind = "accepted" ->
                /\ silent' = [silent EXCEPT ![o] = 0]
                \* Heard from nothing yet at a new address, or since subscribing afresh.
                /\ heard' = IF subAt[o] = None
                            THEN [heard EXCEPT ![o] = NoHear] ELSE heard
                /\ heardSinceSub' = IF subAt[o] # p.at THEN [heardSinceSub EXCEPT ![o] = FALSE] ELSE heardSinceSub
                /\ subAt' = [subAt EXCEPT ![o] = p.at]
                /\ wait' = [wait EXCEPT ![o] = Renew]
                /\ refused' = [refused EXCEPT ![o] = FALSE]
         [] p.kind = "refused" ->
                /\ silent' = [silent EXCEPT ![o] = 0]
                /\ subAt' = IF Bug = "refused-keeps-sub" THEN subAt ELSE [subAt EXCEPT ![o] = None]
                /\ wait' = [wait EXCEPT ![o] = RefusedRetry]
                /\ refused' = [refused EXCEPT ![o] = TRUE]
                /\ UNCHANGED <<heard, heardSinceSub>>
         [] p.kind = "silent" ->
                LET s == Min(silent[o] + 1, SilentCap) IN
                /\ silent' = [silent EXCEPT ![o] = s]
                \* The subscription may still be live.
                /\ wait' = [wait EXCEPT ![o] = Min(RetryMax, RetryBase * 2 ^ (s - 1))]
                /\ UNCHANGED <<subAt, heard, refused, heardSinceSub>>
    /\ pending' = [pending EXCEPT ![o] = NoAttempt]
    /\ UNCHANGED <<stopped, rnd, poll, dev, pubPush, pubPoll, afterHandled, droppedNewer, regressed, blindAge, blindSeen, movedSinceAttempt, earlyRetry>>

---------------------------------------------------------------------------------------------------------------
\* The notification stream (readingsOf) and the pipeline's push side (decideReading without polledSince).

\* A notification arrives and is stamped (receivedAt). One that counts is heard now and waits to be handled: in the
\* driver's queue, the stream's buffer, or for the pipeline's permit.
Deliver(n) ==
    /\ n \in inFlight
    /\ inFlight' = inFlight \ {n}
    /\ IF stopped \/ location = None \/ n.from # location
       THEN UNCHANGED <<heard, heardSinceSub, queued>>
       ELSE /\ heard' = [heard EXCEPT ![n.obj] = 0]
            /\ heardSinceSub' = [heardSinceSub EXCEPT ![n.obj] = TRUE]
            /\ Cardinality(queued) < MaxQueued
            /\ queued' = queued \cup {[obj |-> n.obj, val |-> n.val, after |-> phase # "idle", older |-> FALSE]}
    /\ UNCHANGED <<subAt, wait, silent, refused, pending, stopped, rnd, location, lost, phase, polled, probe, readVal,
                   pushedDuring, devUp, devAddr, devTable, devVal, pubPush, pubPoll, afterHandled, droppedNewer,
                   regressed, blindAge, blindSeen, movedSinceAttempt, earlyRetry>>

\* The pipeline handles a pushed value: dropped when a poll begun after it arrived was published since (polledAt), else
\* published, and a cycle in progress drops its polled value if the push arrived after the cycle began (pushedAt).
\* Planted: "stamp-on-handle" orders by when it is handled, as before receivedAt; "no-push-drop" never drops it.
Handle(q) ==
    /\ q \in queued
    /\ queued' = queued \ {q}
    /\ LET drop == q.older /\ Bug \notin {"stamp-on-handle", "no-push-drop"}
           marks == phase # "idle" /\ (q.after \/ Bug = "stamp-on-handle")
       IN IF drop
          THEN UNCHANGED <<pushedDuring, pubPush, afterHandled, regressed>>
          ELSE /\ pubPush' = [pubPush EXCEPT ![q.obj] = Max(@, q.val)]
               /\ pushedDuring' = IF marks THEN [pushedDuring EXCEPT ![q.obj] = TRUE] ELSE pushedDuring
               /\ afterHandled' = IF phase # "idle" /\ q.after THEN [afterHandled EXCEPT ![q.obj] = TRUE]
                                  ELSE afterHandled
               /\ regressed' = (regressed \/ (q.older /\ q.val < pubPoll[q.obj]))
    /\ UNCHANGED <<gw, rnd, location, lost, phase, polled, probe, readVal, dev, pubPoll, droppedNewer,
                   blindAge, blindSeen, heardSinceSub, movedSinceAttempt, earlyRetry>>

Lose(n) ==
    /\ n \in inFlight
    /\ inFlight' = inFlight \ {n}
    /\ UNCHANGED <<gw, rnd, poll, devUp, devAddr, devTable, devVal, ghost>>

---------------------------------------------------------------------------------------------------------------
\* The polling cycle (pollCycle, toPoll, readDue, locate) and the pipeline's poll side.

CycleStart ==
    /\ phase = "idle"
    /\ LET toRead == IF lost THEN Objects ELSE {o \in Objects : ~WouldSkip(o)}
       IN /\ polled' = IF toRead = {} /\ Bug # "no-probe" THEN {Probe} ELSE toRead
          /\ probe' = (toRead = {})
    /\ phase' = "started"
    /\ pushedDuring' = [o \in Objects |-> FALSE]
    /\ afterHandled' = [o \in Objects |-> FALSE]
    \* polledSince: everything waiting arrived before it.
    /\ queued' = {[q EXCEPT !.after = FALSE] : q \in queued}
    /\ UNCHANGED <<rnd, gw, location, lost, readVal, dev, pubPush, pubPoll, droppedNewer, regressed, blindAge, blindSeen,
                   heardSinceSub, movedSinceAttempt, earlyRetry>>

\* The first cycle after a BACnet/SC hub took the gateway anew resyncs before it decides what to read (readDue). The
\* device's subscriptions name an address the gateway no longer has, and what was on the way did not arrive.
NewSession ==
    /\ phase = "idle"
    /\ \E o \in Objects : devTable[o] > 0
    /\ heard' = IF Bug = "session-keeps-heard" THEN heard ELSE [o \in Objects |-> NoHear]
    /\ wait' = [o \in Objects |-> 0]
    /\ silent' = [o \in Objects |-> 0]
    /\ devTable' = [o \in Objects |-> 0]
    /\ inFlight' = {}
    /\ blindAge' = [o \in Objects |-> IF Holds(devUp, devTable, o) THEN 0 ELSE blindAge[o]]
    \* The gateway saw it happen: from now on no object may be skipped until it is heard from again.
    /\ blindSeen' = [o \in Objects |-> TRUE]
    /\ UNCHANGED <<rnd, subAt, refused, pending, stopped, poll, devUp, devAddr, devVal, pubPush, pubPoll, afterHandled,
                   droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

\* Where the cycle sends its reads: where the device is found, or where it is now when Who-Is finds it (after it
\* was lost, or before it was ever found) or the check of a fixed address finds it behind another route.
Targets == ({location} \cup (IF devUp THEN {devAddr} ELSE {})) \ {None}

CycleRead ==
    /\ phase = "started"
    /\ \/ \E target \in Targets :
             /\ devUp /\ devAddr = target
             /\ location' = target
             /\ readVal' = [o \in Objects |-> IF o \in polled THEN devVal[o] ELSE 0]
             /\ movedSinceAttempt' = IF target # location THEN [o \in Objects |-> TRUE] ELSE movedSinceAttempt
             /\ lost' = FALSE
             /\ phase' = "read"
             \* resync: it answers again after it was lost, and may have restarted. Subscribe again now, and poll until
             \* the first notifications arrive.
             /\ IF lost
                THEN /\ heard' = IF Bug = "resync-keeps-heard" THEN heard ELSE [o \in Objects |-> NoHear]
                     /\ wait' = [o \in Objects |-> 0]
                     /\ silent' = [o \in Objects |-> 0]
                     /\ blindSeen' = [o \in Objects |-> blindSeen[o] \/ ~Holds(devUp, devTable, o)]
                ELSE UNCHANGED <<heard, wait, silent, blindSeen>>
       \* No answer (nowhere to send, the device is not there, or the reads time out): the device is lost, nothing is
       \* read. Where Who-Is or the check of a fixed address found it, that is where it is found from now on.
       \/ /\ lost' = TRUE
          /\ phase' = "idle"
          /\ location' \in {location} \cup {target \in Targets : devUp /\ devAddr = target}
          /\ movedSinceAttempt' = IF location' # location THEN [o \in Objects |-> TRUE] ELSE movedSinceAttempt
          /\ UNCHANGED <<readVal, heard, wait, silent, blindSeen>>
       \* A failure that is not a timeout (a socket error, a busy device, every point refused): the cycle fails, the
       \* device is not marked lost and nothing is resynced.
       \/ /\ phase' = "idle"
          /\ UNCHANGED <<lost, location, readVal, movedSinceAttempt, heard, wait, silent, blindSeen>>
    \* What the cycle held is forgotten when it ends (here, or in CycleEnd), so that idle states do not differ by it.
    /\ polled' = IF phase' = "idle" THEN {} ELSE polled
    /\ probe' = (phase' # "idle" /\ probe)
    /\ pushedDuring' = IF phase' = "idle" THEN [o \in Objects |-> FALSE] ELSE pushedDuring
    /\ UNCHANGED <<rnd, subAt, refused, pending, stopped, dev, queued,
                   pubPush, pubPoll, afterHandled, droppedNewer, regressed, blindAge, heardSinceSub, earlyRetry>>

\* The pipeline decides each polled value: dropped when a pushed value for the point was handled after polledSince.
\* A probe's value is not a reading.
CycleEnd ==
    /\ phase = "read"
    /\ LET read == IF probe THEN {} ELSE polled
           published == {o \in read : Bug = "no-pushed-check" \/ ~pushedDuring[o]}
       IN /\ regressed' = (regressed \/ \E o \in published : readVal[o] < pubPush[o])
          /\ droppedNewer' = (droppedNewer \/ \E o \in read \ published : ~afterHandled[o])
          /\ pubPoll' = [o \in Objects |-> IF o \in published THEN Max(pubPoll[o], readVal[o]) ELSE pubPoll[o]]
          \* What waits from before this cycle began is older than the value just published.
          /\ queued' = {[q EXCEPT !.older = q.older \/ (q.obj \in published /\ ~q.after)] : q \in queued}
    /\ phase' = "idle"
    /\ polled' = {}
    /\ probe' = FALSE
    /\ readVal' = [o \in Objects |-> 0]
    /\ pushedDuring' = [o \in Objects |-> FALSE]
    /\ UNCHANGED <<rnd, gw, location, lost, dev,
                   pubPush, afterHandled, blindAge, blindSeen, heardSinceSub, movedSinceAttempt, earlyRetry>>

---------------------------------------------------------------------------------------------------------------
\* stop: the stream's scope closes. The maintain fiber is interrupted first (its attempt out is dropped), then every
\* subscription is forgotten and cancelled where it was made; each cancel may be lost.

Stop ==
    /\ ~stopped
    /\ stopped' = TRUE
    /\ subAt' = [o \in Objects |-> None]
    /\ heard' = [o \in Objects |-> NoHear]
    /\ wait' = [o \in Objects |-> 0]
    /\ silent' = [o \in Objects |-> 0]
    /\ pending' = IF Bug = "stop-before-interrupt" THEN pending ELSE [o \in Objects |-> NoAttempt]
    /\ roundAt' = None
    /\ roundLeft' = {}
    /\ \E cancelled \in SUBSET {o \in Objects : subAt[o] # None /\ devUp /\ subAt[o] = devAddr} :
          LET table2 == [o \in Objects |-> IF o \in cancelled THEN 0 ELSE devTable[o]]
          IN /\ devTable' = table2
             /\ BlindStep(devUp, table2)
    \* The stream ends: what waits is not handled.
    /\ queued' = {}
    /\ UNCHANGED <<toldAt, refused, location, lost, phase, polled, probe, readVal, pushedDuring, devUp, devAddr, devVal, inFlight,
                   pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

---------------------------------------------------------------------------------------------------------------
\* The device.

\* Its present value changes; a subscription it holds notifies it.
DevChange(o) ==
    /\ devUp
    /\ devVal[o] < MaxVal
    /\ devVal' = [devVal EXCEPT ![o] = @ + 1]
    /\ inFlight' = IF devTable[o] > 0 THEN inFlight \cup {[obj |-> o, val |-> devVal[o] + 1, from |-> devAddr]}
                   ELSE inFlight
    /\ UNCHANGED <<rnd, gw, poll, devUp, devAddr, devTable, ghost>>

DevDown ==
    /\ devUp
    /\ devUp' = FALSE
    /\ BlindStep(FALSE, devTable)
    /\ UNCHANGED <<rnd, gw, poll, devAddr, devTable, devVal, inFlight,
                   pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

\* It comes back, at its address or another.
DevUp ==
    /\ ~devUp
    /\ devUp' = TRUE
    /\ devAddr' \in Addrs
    /\ BlindStep(TRUE, devTable)
    /\ UNCHANGED <<rnd, gw, poll, devTable, devVal, inFlight, pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

\* It restarts, quickly enough that no cycle need notice, or while away: its table is empty.
DevRestart ==
    /\ \E o \in Objects : devTable[o] > 0
    /\ devTable' = [o \in Objects |-> 0]
    /\ inFlight' = {}
    /\ BlindStep(devUp, [o \in Objects |-> 0])
    /\ UNCHANGED <<rnd, gw, poll, devUp, devAddr, devVal, pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

\* It moves while it answers; its table stays.
DevMove ==
    /\ devUp
    /\ devAddr' \in Addrs \ {devAddr}
    /\ UNCHANGED <<rnd, gw, poll, devUp, devTable, devVal, inFlight, ghost>>

---------------------------------------------------------------------------------------------------------------
\* Time: a quarter lifetime passes. Requests and cycles end within it, notifications still in flight are lost.

Tick ==
    /\ phase = "idle"
    /\ roundAt = None
    /\ queued = {}
    /\ \A o \in Objects : pending[o] = NoAttempt
    /\ LET table2 == [o \in Objects |-> IF devTable[o] > 0 THEN devTable[o] - 1 ELSE 0]
       IN /\ devTable' = table2
          /\ blindAge' = [o \in Objects |->
                IF Holds(devUp, devTable, o) \/ Holds(devUp, table2, o) THEN 0 ELSE Min(blindAge[o] + 1, Lifetime)]
          /\ blindSeen' = [o \in Objects |->
                IF Holds(devUp, devTable, o) \/ Holds(devUp, table2, o) THEN FALSE ELSE blindSeen[o]]
    /\ heard' = [o \in Objects |-> Min(heard[o] + 1, NoHear)]
    /\ wait' = [o \in Objects |-> IF wait[o] > 0 THEN wait[o] - 1 ELSE 0]
    /\ inFlight' = {}
    /\ UNCHANGED <<rnd, subAt, silent, refused, pending, stopped, poll, devUp, devAddr, devVal,
                   pubPush, pubPoll, afterHandled, droppedNewer, regressed, heardSinceSub, movedSinceAttempt, earlyRetry>>

Next ==
    \/ Tick
    \/ RoundStart \/ RoundEnd
    \/ \E o \in Objects : AttemptSend(o) \/ AttemptAnswer(o) \/ DevChange(o)
    \/ \E n \in inFlight : Deliver(n) \/ Lose(n)
    \/ \E q \in queued : Handle(q)
    \/ CycleStart \/ NewSession \/ CycleRead \/ CycleEnd
    \/ Stop
    \/ DevDown \/ DevUp \/ DevRestart \/ DevMove

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------------------------------------------
\* The rules.

PolledOrPushed == phase # "idle" => polled # {}

BlindBounded ==
    \A o \in Objects : (WouldSkip(o) /\ ~Holds(devUp, devTable, o)) => (blindAge[o] < Lifetime /\ ~blindSeen[o])

RefusedIsPolled == \A o \in Objects : refused[o] => ~WouldSkip(o)

MovedNotLive == \A o \in Objects : Live(o) => heardSinceSub[o]

NewestWins == ~regressed

PolledKept == ~droppedNewer

StopClears == stopped => \A o \in Objects : subAt[o] = None

BacksOff == ~earlyRetry

\* Addresses are interchangeable.
Symmetry == Permutations(Addrs)
=================================================================================================================
