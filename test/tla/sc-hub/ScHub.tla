------------------------------ MODULE ScHub ------------------------------
(*
 The BACnet/SC hub connector (packages/bacnet/src/ScHubConnector.ts, ASHRAE 135-2020 Annex AB.5.3 and AB.6): the
 gateway's one connection to the site's hub, with a failover hub beside the primary. The connector says which hub
 holds it (status, doctor and the log read that) and sends every NPDU through that hub, so what it says must not
 outlive the hub's hold for long, and it must not stay on the failover once the primary is back.

 Actors:

 - the connector. Without a connection it tries the primary, then the failover, and when neither takes it waits
   the reconnect time (from MinReconnect, doubling up to MaxReconnect, jittered down by up to half) before the next
   round. On the failover it tries the primary again at the reconnect time (its own wait, from MinReconnect), and
   when the primary takes it, the primary carries the traffic and the failover connection is closed with
   Disconnect-Request beside it. A connection that ends within Heartbeat of its start counts as a failed round: the
   next round waits the reconnect time, and the wait goes back to MinReconnect only after a connection that lasted. It hears from a hub that holds it (traffic, or the ACK
   of the Heartbeat-Request it sends after Heartbeat of silence), and leaves a hub it has heard nothing from for
   twice Heartbeat. A closed connection it may notice at once (TCP), or not at all (a pulled cable).
 - each hub, which holds the node from Connect-Accept until Disconnect-Request, may drop it while staying up (its
   own Disconnect-Request, or another node with the same UUID taking its place), and may go down (a restart or a
   pulled cable), losing every node, and come up again.

 Connecting is one step: the WebSocket, Connect-Request and the wait for Connect-Accept end within the connect wait
 timeout, shorter than a tick here. A refusal (a duplicate VMAC, which the connector answers with a new VMAC at
 once) is a failed attempt like a hub that is down. Letting a hub go is one step too: the connector closes its
 socket whether or not the Disconnect-ACK comes, within the disconnect wait timeout, and a hub that sees the socket
 close lets the node go. A hub cut off by a pulled cable sees nothing and keeps the node until its own heartbeat
 timeout; the model takes that hub as down.

 The rules (invariants):

 - ClaimIsHeld: while the connector says a hub holds it, that hub does, or lost it at most twice Heartbeat ago.
 - OneHub: the connector is never held by both hubs while it uses the primary: the failover is let go when the
   primary takes over.
 - PrimaryPreferred: once the primary has been up for longer than Heartbeat plus MaxReconnect (a failover connection
   that ended at once may add a reconnect wait), and has not let the node go for twice Heartbeat plus MaxReconnect,
   the connector uses it.
 - Paced: after a connection that ended within Heartbeat of its start, the next round is not before the reconnect
   wait, so a hub that drops the node at once is not asked again in a loop.

 Bug plants one defect; each must break its rule (check.sh):

 - "no-heartbeat"      silence is never taken as a lost hub                                 ClaimIsHeld
 - "no-disconnect"     the failover connection is kept after the primary takes over         OneHub
 - "stay-on-failover"  the primary is not tried again while on the failover                  PrimaryPreferred
 - "no-flap-backoff"   a connection that ended at once is followed by a round at once        Paced
*)
EXTENDS Naturals

CONSTANTS
    Heartbeat,     \* the heartbeat timeout, in ticks
    MinReconnect,  \* the first wait after a round that found no hub
    MaxReconnect,  \* the longest wait
    MaxFaults,     \* hub downs and ups in all
    Horizon,       \* ticks modeled
    Bug            \* "none", or the defect to plant

Hubs == {"primary", "failover"}

VARIABLES
    now,
    conn,        \* the hub the connector says holds it: "primary", "failover" or "none"
    heardAt,     \* when it last heard from that hub
    nextAt,      \* without a connection: when the next round is due; on the failover: the next try of the primary
    delay,       \* the reconnect time the next failure waits
    up,          \* [hub -> whether it is up]
    upSince,     \* [hub -> since when it is up]
    holds,       \* [hub -> whether it holds the node]
    lostAt,      \* [hub -> when it last lost the node]
    faults,
    connAt,      \* when the connection in use started
    tryDelay,    \* on the failover: the wait before the next try of the primary
    shortEnd,    \* whether the last connection ended within Heartbeat of its start
    endedAt      \* when the last connection ended

vars == <<now, conn, heardAt, nextAt, delay, up, upSince, holds, lostAt, faults, connAt, tryDelay, shortEnd, endedAt>>

TypeOK ==
    /\ now \in 0..Horizon
    /\ conn \in Hubs \cup {"none"}
    /\ heardAt \in 0..Horizon
    /\ nextAt \in 0..(Horizon + MaxReconnect)
    /\ delay \in MinReconnect..MaxReconnect
    /\ up \in [Hubs -> BOOLEAN]
    /\ upSince \in [Hubs -> 0..Horizon]
    /\ holds \in [Hubs -> BOOLEAN]
    /\ lostAt \in [Hubs -> 0..Horizon]
    /\ faults \in 0..MaxFaults
    /\ connAt \in 0..Horizon
    /\ tryDelay \in MinReconnect..MaxReconnect
    /\ shortEnd \in BOOLEAN
    /\ endedAt \in 0..Horizon

Init ==
    /\ now = 0
    /\ conn = "none"
    /\ heardAt = 0
    /\ nextAt = 0
    /\ delay = MinReconnect
    /\ up \in [Hubs -> BOOLEAN]
    /\ upSince = [h \in Hubs |-> 0]
    /\ holds = [h \in Hubs |-> FALSE]
    /\ lostAt = [h \in Hubs |-> 0]
    /\ faults = 0
    /\ connAt = 0
    /\ tryDelay = MinReconnect
    /\ shortEnd = FALSE
    /\ endedAt = 0

Min(a, b) == IF a < b THEN a ELSE b

\* A wait of `d` jittered down by up to half.
Waits(d) == (d - d \div 2)..d

\* A round without a connection: the primary, then the failover; when neither is up, wait and double the wait. The
\* wait is not reset here: only a connection that lasted resets it (Notice, Silent).
Round ==
    /\ conn = "none"
    /\ now >= nextAt
    /\ IF up["primary"] THEN
            /\ conn' = "primary"
            /\ holds' = [holds EXCEPT !["primary"] = TRUE]
            /\ heardAt' = now
            /\ connAt' = now
            /\ UNCHANGED <<nextAt, delay, tryDelay>>
       ELSE IF up["failover"] THEN
            /\ conn' = "failover"
            /\ holds' = [holds EXCEPT !["failover"] = TRUE]
            /\ heardAt' = now
            /\ connAt' = now
            /\ tryDelay' = Min(2 * MinReconnect, MaxReconnect)
            /\ \E w \in Waits(MinReconnect) : nextAt' = now + w
            /\ UNCHANGED delay
       ELSE
            /\ \E w \in Waits(delay) : nextAt' = now + w
            /\ delay' = Min(2 * delay, MaxReconnect)
            /\ UNCHANGED <<conn, holds, heardAt, connAt, tryDelay>>
    /\ UNCHANGED <<now, up, upSince, lostAt, faults, shortEnd, endedAt>>

\* On the failover, the primary is tried again when it is due; when it takes the node, the failover is let go.
TryPrimary ==
    /\ conn = "failover"
    /\ Bug /= "stay-on-failover"
    /\ now >= nextAt
    /\ IF up["primary"] THEN
            /\ conn' = "primary"
            /\ holds' = [holds EXCEPT !["primary"] = TRUE,
                                      !["failover"] = IF Bug = "no-disconnect" THEN @ ELSE FALSE]
            /\ heardAt' = now
            /\ connAt' = now
            /\ UNCHANGED <<nextAt, tryDelay>>
       ELSE
            /\ \E w \in Waits(tryDelay) : nextAt' = now + w
            /\ tryDelay' = Min(2 * tryDelay, MaxReconnect)
            /\ UNCHANGED <<conn, holds, heardAt, connAt>>
    /\ UNCHANGED <<now, delay, up, upSince, lostAt, faults, shortEnd, endedAt>>

\* The connector hears from the hub that holds it: traffic, or a heartbeat's ACK.
Hear ==
    /\ conn /= "none"
    /\ holds[conn]
    /\ heardAt' = now
    /\ UNCHANGED <<now, conn, nextAt, delay, up, upSince, holds, lostAt, faults, connAt, tryDelay, shortEnd, endedAt>>

\* The connector notices a connection that ended (the hub closed it). After one that lasted, a round starts at once
\* with the shortest wait; after one that ended within Heartbeat of its start, the next round waits.
Notice ==
    /\ conn /= "none"
    /\ ~holds[conn]
    /\ conn' = "none"
    /\ shortEnd' = (now < connAt + Heartbeat)
    /\ endedAt' = now
    /\ IF now < connAt + Heartbeat /\ Bug /= "no-flap-backoff" THEN
            /\ \E w \in Waits(delay) : nextAt' = now + w
            /\ delay' = Min(2 * delay, MaxReconnect)
       ELSE
            /\ nextAt' = now
            /\ delay' = MinReconnect
    /\ UNCHANGED <<now, heardAt, up, upSince, holds, lostAt, faults, connAt, tryDelay>>

\* Twice the heartbeat timeout without a word: the hub is gone.
Silent ==
    /\ conn /= "none"
    /\ Bug /= "no-heartbeat"
    /\ now >= heardAt + 2 * Heartbeat
    /\ conn' = "none"
    /\ nextAt' = now
    \* Twice Heartbeat after the last word, so the connection lasted: the wait starts over.
    /\ delay' = MinReconnect
    /\ shortEnd' = FALSE
    /\ endedAt' = now
    /\ holds' = [holds EXCEPT ![conn] = FALSE]
    /\ UNCHANGED <<now, heardAt, up, upSince, lostAt, faults, connAt, tryDelay>>

HubDown(h) ==
    /\ faults < MaxFaults
    /\ up[h]
    /\ up' = [up EXCEPT ![h] = FALSE]
    /\ holds' = [holds EXCEPT ![h] = FALSE]
    /\ lostAt' = IF holds[h] THEN [lostAt EXCEPT ![h] = now] ELSE lostAt
    /\ faults' = faults + 1
    /\ UNCHANGED <<now, conn, heardAt, nextAt, delay, upSince, connAt, tryDelay, shortEnd, endedAt>>

\* A hub that stays up lets the node go: its own Disconnect-Request, or another node with the same UUID.
Drop(h) ==
    /\ faults < MaxFaults
    /\ up[h]
    /\ holds[h]
    /\ holds' = [holds EXCEPT ![h] = FALSE]
    /\ lostAt' = [lostAt EXCEPT ![h] = now]
    /\ faults' = faults + 1
    /\ UNCHANGED <<now, conn, heardAt, nextAt, delay, up, upSince, connAt, tryDelay, shortEnd, endedAt>>

HubUp(h) ==
    /\ faults < MaxFaults
    /\ ~up[h]
    /\ up' = [up EXCEPT ![h] = TRUE]
    /\ upSince' = [upSince EXCEPT ![h] = now]
    /\ faults' = faults + 1
    /\ UNCHANGED <<now, conn, heardAt, nextAt, delay, holds, lostAt, connAt, tryDelay, shortEnd, endedAt>>

\* Time passes once what is due has happened: a round, a try of the primary, leaving a silent hub, and hearing the
\* heartbeat's answer from a hub that holds the node.
Tick ==
    /\ now < Horizon
    /\ ~(conn = "none" /\ now >= nextAt)
    /\ ~(conn = "failover" /\ Bug /= "stay-on-failover" /\ now >= nextAt)
    /\ ~(conn /= "none" /\ Bug /= "no-heartbeat" /\ now >= heardAt + 2 * Heartbeat)
    \* A hub that holds the node answers the Heartbeat-Request sent after Heartbeat of silence.
    /\ ~(conn /= "none" /\ holds[conn] /\ now >= heardAt + Heartbeat)
    /\ now' = now + 1
    /\ UNCHANGED <<conn, heardAt, nextAt, delay, up, upSince, holds, lostAt, faults, connAt, tryDelay, shortEnd, endedAt>>

Next ==
    \/ Round
    \/ TryPrimary
    \/ Hear
    \/ Notice
    \/ Silent
    \/ \E h \in Hubs : HubDown(h) \/ HubUp(h) \/ Drop(h)
    \/ Tick

Spec == Init /\ [][Next]_vars

ClaimIsHeld == conn /= "none" => (holds[conn] \/ now <= lostAt[conn] + 2 * Heartbeat)

OneHub == ~(conn = "primary" /\ holds["primary"] /\ holds["failover"])

PrimaryPreferred ==
    (/\ up["primary"]
     /\ now > upSince["primary"] + Heartbeat + MaxReconnect
     /\ now > lostAt["primary"] + 2 * Heartbeat + MaxReconnect) => conn = "primary"

Paced == (conn = "none" /\ shortEnd) => nextAt > endedAt

=============================================================================
