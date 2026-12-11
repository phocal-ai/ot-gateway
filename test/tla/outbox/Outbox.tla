---------------------------------- MODULE Outbox ----------------------------------
(*
 The store-and-forward outbox (packages/buffer/src/BufferedPublisher.ts and Outbox.ts), between "sent" and
 "marked sent" (RULES.md R5.1).

 A producer appends values to the outbox table on disk. The drainer reads a batch of the oldest rows after its
 floor, sends them to the broker side by side, deletes the ones the broker answered, and moves its floor past the
 rows at the head of the batch that are settled. Anything can go wrong at any step:

 - the broker takes a message and the connection breaks before its answer arrives (in flight: sent again later),
 - a send fails, and the drainer starts no new send in that batch,
 - a delete fails (full disk, locked file): the drainer remembers the row as stale and skips it,
 - the gateway restarts, or reopens the file (deleted, replaced, corrupt) while it runs: everything the drainer
   holds in memory is gone, the table and what the broker got stay,
 - a row is unreadable, or breaks the connection every time it is sent (the third strike): dropped and counted,
 - the outbox overflows maxRows and drops its oldest rows, except the batch being delivered.

 The rules (invariants):

 - NoLoss: every QoS 1 value appended is in the table, at the broker, or dropped and counted. A QoS 0 value counts
   as delivered once it is written to the socket (at most once), so it can be lost with the connection: that is
   what QoS 0 means, and the model lets it happen.
 - NoSkip: a QoS 1 row under the floor, which the drainer never reads again, is at the broker or dropped.
 - DeliveredNotResent: a row the broker answered is not sent again while the drainer keeps its memory. After a
   restart or a reopened file it may be: that is the in-flight window the simulation allows (apps/gateway/test/sim).
 - OverflowSparesInFlight: overflow never drops a row of the batch being delivered.
 - No deadlock: the drainer always has a next step until every row is out of the table (Done), so a batch that can
   never end, or rows that can never be read again, are found as deadlocks.

 Not modeled: the `pending` counter (the model counts the table exactly) and the order of rows within a batch.

 Bug plants one defect; each must break its rule (check.sh):

 - "floor-skips"        the floor moves past the whole batch, settled or not             NoSkip
 - "forget-stale"       a failed delete is not remembered, so the row goes out again     DeliveredNotResent
 - "delete-on-send"     the row is deleted when it is sent, before the broker's answer   NoLoss
 - "overflow-in-flight" overflow protects the floor and stale rows, not the batch        OverflowSparesInFlight
 - "end-needs-all"      a batch ends only when every row was sent, also after a failure  deadlock
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    N,                \* values the producer appends, with ids 1..N
    Qos0,             \* the ids that are QoS 0 values
    Batch,            \* rows the drainer reads at a time (batchSize)
    MaxRows,          \* the outbox's maxRows
    MaxCrashes,       \* gateway restarts
    MaxDeleteFaults,  \* deletes that fail
    MaxSendFaults,    \* sends that fail (the broker is not down forever)
    Bug               \* "none", or the defect to plant

VARIABLES
    next,         \* the id the next value gets
    table,        \* ids in the outbox table, on disk
    received,     \* ids the broker has received at least once
    dropped,      \* ids dropped and counted (overflow, rejected)
    floor,        \* the drainer's floor: every row up to it is handled (memory)
    stale,        \* handled rows whose delete failed, skipped until a delete works (memory)
    batch,        \* ids of the batch being delivered, {} between batches (memory)
    toSend,       \* rows of the batch not sent yet
    inFlight,     \* rows sent and waiting for the broker's answer
    answered,     \* rows the broker answered (delivered or rejected), not deleted yet
    handled,      \* rows of the batch that are settled
    failed,       \* a send of this batch failed: no new ones start
    ackedLife,    \* rows the broker answered as delivered since the last restart (history)
    resentAcked,  \* a row in ackedLife was sent again (history)
    overflowHit,  \* overflow dropped a row of the batch (history)
    crashes, deleteFaults, sendFaults

vars == <<next, table, received, dropped, floor, stale, batch, toSend, inFlight, answered, handled, failed,
          ackedLife, resentAcked, overflowHit, crashes, deleteFaults, sendFaults>>

Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : x >= y
\* The k smallest ids of S.
Smallest(S, k) == {x \in S : Cardinality({y \in S : y < x}) < k}

\* Rows waiting for delivery, as setPending counts them: after the floor, not stale.
Pending == Cardinality({r \in table : r > floor} \ stale)

Init ==
    /\ next = 1
    /\ table = {} /\ received = {} /\ dropped = {}
    /\ floor = 0 /\ stale = {}
    /\ batch = {} /\ toSend = {} /\ inFlight = {} /\ answered = {} /\ handled = {} /\ failed = FALSE
    /\ ackedLife = {} /\ resentAcked = FALSE /\ overflowHit = FALSE
    /\ crashes = 0 /\ deleteFaults = 0 /\ sendFaults = 0

(* store: append the value, then drop the oldest rows past maxRows after protectedThrough. *)
Append ==
    /\ next <= N
    /\ LET appended == table \cup {next}
           over == Cardinality({r \in appended : r > floor} \ stale) - MaxRows  \* Pending, after the append
           inFlightThrough == Max(batch)
           protected == IF Bug = "overflow-in-flight" THEN Max({floor} \cup stale)
                        ELSE Max({inFlightThrough, floor} \cup stale)
           victims == IF over > 0 THEN Smallest({r \in appended : r > protected}, over) ELSE {}
       IN /\ table' = appended \ victims
          /\ dropped' = dropped \cup victims
          /\ overflowHit' = (overflowHit \/ victims \cap batch /= {})
    /\ next' = next + 1
    /\ UNCHANGED <<received, floor, stale, batch, toSend, inFlight, answered, handled, failed, ackedLife,
                   resentAcked, crashes, deleteFaults, sendFaults>>

(* retryStale: delete the stale rows, and the rows under the floor, again; it may fail again (then nothing). The
   drainer runs it before each batch, and the file check every checkInterval, also while a batch is out. *)
RetryStale ==
    /\ stale /= {}
    /\ table' = {r \in table : r > floor} \ stale
    /\ stale' = {}
    /\ UNCHANGED <<next, received, dropped, floor, batch, toSend, inFlight, answered, handled, failed, ackedLife,
                   resentAcked, overflowHit, crashes, deleteFaults, sendFaults>>

(* readBatch: the oldest rows after the floor; stale ones count as settled and are not sent. *)
ReadBatch ==
    /\ batch = {}
    /\ Pending > 0
    /\ LET ids == Smallest({r \in table : r > floor}, Batch)
       IN /\ batch' = ids
          /\ toSend' = ids \ stale
          /\ handled' = ids \cap stale
    /\ failed' = FALSE
    /\ UNCHANGED <<next, table, received, dropped, floor, stale, inFlight, answered, ackedLife, resentAcked,
                   overflowHit, crashes, deleteFaults, sendFaults>>

(* deliverRow: send one row, unless a send in this batch failed. *)
Send(r) ==
    /\ r \in toSend
    /\ ~failed
    /\ toSend' = toSend \ {r}
    /\ inFlight' = inFlight \cup {r}
    /\ resentAcked' = (resentAcked \/ r \in ackedLife)
    /\ table' = IF Bug = "delete-on-send" THEN table \ {r} ELSE table
    /\ UNCHANGED <<next, received, dropped, floor, stale, batch, answered, handled, failed, ackedLife,
                   overflowHit, crashes, deleteFaults, sendFaults>>

(* The broker takes a message; its answer may still be lost with the connection. *)
BrokerTakes(r) ==
    /\ r \in inFlight
    /\ r \notin received
    /\ received' = received \cup {r}
    /\ UNCHANGED <<next, table, dropped, floor, stale, batch, toSend, inFlight, answered, handled, failed, ackedLife,
                   resentAcked, overflowHit, crashes, deleteFaults, sendFaults>>

Delivered(r) ==
    /\ r \in inFlight
    /\ r \in received \/ r \in Qos0
    /\ inFlight' = inFlight \ {r}
    /\ answered' = answered \cup {r}
    /\ handled' = handled \cup {r}
    /\ ackedLife' = ackedLife \cup {r}
    /\ UNCHANGED <<next, table, received, dropped, floor, stale, batch, toSend, failed, resentAcked, overflowHit,
                   crashes, deleteFaults, sendFaults>>

(* The broker refuses the message for good (too large, not authorized): dropped and counted, deleted below. *)
Rejected(r) ==
    /\ r \in inFlight
    /\ inFlight' = inFlight \ {r}
    /\ answered' = answered \cup {r}
    /\ handled' = handled \cup {r}
    /\ dropped' = dropped \cup {r}
    /\ UNCHANGED <<next, table, received, floor, stale, batch, toSend, failed, ackedLife, resentAcked, overflowHit,
                   crashes, deleteFaults, sendFaults>>

(* The send fails (the connection broke, the broker is down): the row stays, nothing new starts. *)
SendFails(r) ==
    /\ r \in inFlight
    /\ sendFaults < MaxSendFaults
    /\ sendFaults' = sendFaults + 1
    /\ inFlight' = inFlight \ {r}
    /\ failed' = TRUE
    /\ UNCHANGED <<next, table, received, dropped, floor, stale, batch, toSend, answered, handled, ackedLife,
                   resentAcked, overflowHit, crashes, deleteFaults>>

(* The third strike: the row broke the connection every time it was in flight. Dropped and counted, deleted below. *)
Undeliverable(r) ==
    /\ r \in inFlight
    /\ inFlight' = inFlight \ {r}
    /\ failed' = TRUE
    /\ answered' = answered \cup {r}
    /\ handled' = handled \cup {r}
    /\ dropped' = dropped \cup {r}
    /\ UNCHANGED <<next, table, received, floor, stale, batch, toSend, ackedLife, resentAcked, overflowHit,
                   crashes, deleteFaults, sendFaults>>

(* readBatch: a row that does not decode is dropped and counted, deleted below, and never sent. *)
Unreadable(r) ==
    /\ r \in toSend
    /\ ~failed
    /\ toSend' = toSend \ {r}
    /\ answered' = answered \cup {r}
    /\ handled' = handled \cup {r}
    /\ dropped' = dropped \cup {r}
    /\ UNCHANGED <<next, table, received, floor, stale, batch, inFlight, failed, ackedLife, resentAcked, overflowHit,
                   crashes, deleteFaults, sendFaults>>

(* flush -> discard: delete the answered rows; if the delete fails, remember them as stale. *)
Flush ==
    /\ answered /= {}
    /\ table' = table \ answered
    /\ answered' = {}
    /\ UNCHANGED <<next, received, dropped, floor, stale, batch, toSend, inFlight, handled, failed, ackedLife,
                   resentAcked, overflowHit, crashes, deleteFaults, sendFaults>>

FlushFails ==
    /\ answered /= {}
    /\ deleteFaults < MaxDeleteFaults
    /\ stale' = IF Bug = "forget-stale" THEN stale ELSE stale \cup answered
    /\ answered' = {}
    /\ deleteFaults' = deleteFaults + 1
    /\ UNCHANGED <<next, table, received, dropped, floor, batch, toSend, inFlight, handled, failed, ackedLife,
                   resentAcked, overflowHit, crashes, sendFaults>>

(* The end of drainStep, once every send started has its answer and the answers are flushed: advanceFloor. *)
RECURSIVE Advance(_, _)
\* The floor after walking `ids` in order from `from`, while each row is settled.
Advance(from, ids) ==
    IF ids = {} THEN from
    ELSE LET first == CHOOSE x \in ids : \A y \in ids : x <= y
         IN IF first \in handled \/ first \in stale THEN Advance(first, ids \ {first}) ELSE from

EndBatch ==
    /\ batch /= {}
    /\ inFlight = {}
    /\ answered = {}
    /\ toSend = {} \/ (failed /\ Bug /= "end-needs-all")
    /\ floor' = IF Bug = "floor-skips" THEN Max(batch) ELSE Advance(floor, batch)
    /\ batch' = {} /\ toSend' = {} /\ handled' = {} /\ failed' = FALSE
    /\ UNCHANGED <<next, table, received, dropped, stale, inFlight, answered, ackedLife, resentAcked, overflowHit,
                   crashes, deleteFaults, sendFaults>>

(* A restart, or the file reopened under the running gateway (a new Store), at any step: the drainer's memory is
   gone, and answers of the old store's batch are never deleted from the new file; the table and what the broker
   received stay. *)
Crash ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ floor' = 0 /\ stale' = {}
    /\ batch' = {} /\ toSend' = {} /\ inFlight' = {} /\ answered' = {} /\ handled' = {} /\ failed' = FALSE
    /\ ackedLife' = {}
    /\ UNCHANGED <<next, table, received, dropped, resentAcked, overflowHit, deleteFaults, sendFaults>>

(* Everything appended has left the table: the run may end here. Any other state with no next step is a deadlock. *)
Done ==
    /\ next = N + 1
    /\ table = {}
    /\ batch = {}
    /\ UNCHANGED vars

Next ==
    \/ Append \/ RetryStale \/ ReadBatch \/ Flush \/ FlushFails \/ EndBatch \/ Crash \/ Done
    \/ \E r \in 1..N : Send(r) \/ BrokerTakes(r) \/ Delivered(r) \/ Rejected(r) \/ SendFails(r) \/ Undeliverable(r)
                     \/ Unreadable(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ next \in 1..(N + 1)
    /\ table \subseteq 1..N /\ received \subseteq 1..N /\ dropped \subseteq 1..N
    /\ floor \in 0..N /\ stale \subseteq 1..N
    /\ batch \subseteq 1..N /\ toSend \subseteq batch /\ inFlight \subseteq batch /\ answered \subseteq batch

NoLoss == \A r \in (1..(next - 1)) \ Qos0 : r \in table \/ r \in received \/ r \in dropped

\* A QoS 0 row under the floor was written to the socket, which is all QoS 0 promises.
NoSkip == \A r \in table : r <= floor => r \in received \/ r \in dropped \/ r \in Qos0

DeliveredNotResent == ~resentAcked

OverflowSparesInFlight == ~overflowHit
====================================================================================
