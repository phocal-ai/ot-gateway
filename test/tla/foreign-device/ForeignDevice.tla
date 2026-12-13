------------------------------ MODULE ForeignDevice ------------------------------
(*
 The foreign device registration (packages/bacnet/src/Client.ts, ASHRAE 135 Annex J.5.2): a gateway on a subnet
 without a BBMD registers with one on another subnet, which then passes the gateway's broadcasts on. The BBMD keeps
 the entry for the time-to-live the gateway asked for and a grace period after it heard the registration, and drops
 it then. The gateway says whether it is registered (doctor, discover and the log read that), so what it says must
 not outlive the entry.

 Two actors and a network between them:

 - the gateway sends Register-Foreign-Device and waits at most W for the BBMD's BVLC-Result. With an answer it says
   "registered" and registers again Renew later; without one it says "failed" and tries again Retry later.
 - the BBMD, on a registration, keeps the entry until TTL + Grace later, counted from when it heard it, and answers.
 - the network delivers each message within D, or loses it. A BVLC-Result names no request, so an answer to an
   earlier registration that arrives while the gateway waits for a later one is taken for that one's.
 - the BBMD may restart and lose its table; the gateway cannot see that until its next registration.

 The rules (invariants):

 - ClaimedIsHeld: while the BBMD has not restarted, the gateway says "registered" only while the BBMD holds its
   entry. That takes the renewal before the entry runs out (Renew), the claim dropped when a renewal goes
   unanswered, and a wait for the answer short enough that both fit: D + Renew + W < TTL + Grace.
 - RestartNoticed: after a BBMD restart the gateway may say "registered" without an entry only until its next
   registration has ended, at most D + Renew + W after the restart.

 Not modeled: a BBMD that refuses (the gateway says "refused" and retries, as after no answer), and the early
 registration a refused broadcast triggers (Distribute-Broadcast-To-Network NAK), which only shortens the time
 after a restart.

 Bug plants one defect; each must break its rule (check.sh):

 - "renew-at-expiry"  the gateway registers again only when the time-to-live and grace have passed   ClaimedIsHeld
 - "wait-long"        the wait for the answer is as long as the time-to-live, not capped             ClaimedIsHeld
 - "keep-claim"       an unanswered registration leaves "registered" standing                        RestartNoticed
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    TTL,          \* the time-to-live the gateway asks for, in ticks
    Grace,        \* how much longer the BBMD keeps an entry (30 s in Annex J.5.2.3)
    Renew,        \* how long after an answer the gateway registers again (half the time-to-live)
    W,            \* how long the gateway waits for the answer (the request timeout, at most a quarter of the TTL)
    Retry,        \* how long after an unanswered registration the gateway tries again
    D,            \* the longest a message travels
    MaxRestarts,  \* BBMD restarts
    Horizon,      \* ticks modeled
    Bug           \* "none", or the defect to plant

VARIABLES
    now,        \* the time
    claim,      \* what the gateway says: "none", "registered" or "failed"
    waiting,    \* whether a registration waits for its answer
    sentAt,     \* when the waiting registration was sent
    nextAt,     \* when the next registration is due
    net,        \* messages in flight: [kind |-> "register" or "result", due |-> the latest it arrives]
    expiresAt,  \* until when the BBMD holds the gateway's entry; 0 for none
    restarts,   \* BBMD restarts so far
    lostAt      \* when the BBMD last restarted

vars == <<now, claim, waiting, sentAt, nextAt, net, expiresAt, restarts, lostAt>>

RenewAfter == IF Bug = "renew-at-expiry" THEN TTL + Grace ELSE Renew
AnswerWithin == IF Bug = "wait-long" THEN TTL ELSE W

Held == expiresAt > now

Messages == [kind : {"register", "result"}, due : 0..(Horizon + D)]

TypeOK ==
    /\ now \in 0..Horizon
    /\ claim \in {"none", "registered", "failed"}
    /\ waiting \in BOOLEAN
    /\ sentAt \in 0..Horizon
    /\ nextAt \in 0..(Horizon + TTL + Grace + W)
    /\ net \subseteq Messages
    /\ expiresAt \in 0..(Horizon + TTL + Grace)
    /\ restarts \in 0..MaxRestarts
    /\ lostAt \in 0..Horizon

Init ==
    /\ now = 0
    /\ claim = "none"
    /\ waiting = FALSE
    /\ sentAt = 0
    /\ nextAt = 0
    /\ net = {}
    /\ expiresAt = 0
    /\ restarts = 0
    /\ lostAt = 0

\* The gateway sends a registration when one is due, and waits for its answer.
Register ==
    /\ ~waiting
    /\ now >= nextAt
    /\ waiting' = TRUE
    /\ sentAt' = now
    /\ net' = net \cup {[kind |-> "register", due |-> now + D]}
    /\ UNCHANGED <<now, claim, nextAt, expiresAt, restarts, lostAt>>

\* A BVLC-Result arrives while a registration waits: it is that one's answer, whichever registration it answered.
Answered ==
    /\ waiting
    /\ \E m \in net :
        /\ m.kind = "result"
        /\ net' = net \ {m}
    /\ waiting' = FALSE
    /\ claim' = "registered"
    /\ nextAt' = now + RenewAfter
    /\ UNCHANGED <<now, sentAt, expiresAt, restarts, lostAt>>

\* No answer within the wait: the gateway no longer says it is registered, and tries again later.
Unanswered ==
    /\ waiting
    /\ now >= sentAt + AnswerWithin
    /\ waiting' = FALSE
    /\ claim' = IF Bug = "keep-claim" THEN claim ELSE "failed"
    /\ nextAt' = now + Retry
    /\ UNCHANGED <<now, sentAt, net, expiresAt, restarts, lostAt>>

\* A BVLC-Result that arrives while no registration waits is dropped.
DropResult ==
    /\ ~waiting
    /\ \E m \in net :
        /\ m.kind = "result"
        /\ net' = net \ {m}
    /\ UNCHANGED <<now, claim, waiting, sentAt, nextAt, expiresAt, restarts, lostAt>>

\* The BBMD hears a registration: the entry lives a time-to-live and the grace from now, and it answers.
BbmdRegisters ==
    /\ \E m \in net :
        /\ m.kind = "register"
        /\ net' = (net \ {m}) \cup {[kind |-> "result", due |-> now + D]}
    /\ expiresAt' = now + TTL + Grace
    /\ UNCHANGED <<now, claim, waiting, sentAt, nextAt, restarts, lostAt>>

\* The network loses a message.
Lose ==
    /\ \E m \in net : net' = net \ {m}
    /\ UNCHANGED <<now, claim, waiting, sentAt, nextAt, expiresAt, restarts, lostAt>>

\* The BBMD restarts and forgets its table.
BbmdRestarts ==
    /\ restarts < MaxRestarts
    /\ restarts' = restarts + 1
    /\ expiresAt' = 0
    /\ lostAt' = now
    /\ UNCHANGED <<now, claim, waiting, sentAt, nextAt, net>>

\* Time passes, once everything due now has happened: a registration that is due is sent, a wait that is over has
\* ended, and no message travels longer than D.
Tick ==
    /\ now < Horizon
    /\ ~(~waiting /\ now >= nextAt)
    /\ ~(waiting /\ now >= sentAt + AnswerWithin)
    /\ \A m \in net : m.due > now
    /\ now' = now + 1
    /\ UNCHANGED <<claim, waiting, sentAt, nextAt, net, expiresAt, restarts, lostAt>>

Next ==
    \/ Register
    \/ Answered
    \/ Unanswered
    \/ DropResult
    \/ BbmdRegisters
    \/ Lose
    \/ BbmdRestarts
    \/ Tick

Spec == Init /\ [][Next]_vars

ClaimedIsHeld == (restarts = 0 /\ claim = "registered") => Held

RestartNoticed ==
    (claim = "registered" /\ ~Held) => (restarts > 0 /\ now <= lostAt + D + Renew + W)

=============================================================================
