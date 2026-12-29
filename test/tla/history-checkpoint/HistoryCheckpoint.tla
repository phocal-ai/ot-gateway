--------------------------- MODULE HistoryCheckpoint ---------------------------
(*
 The history's checkpoints (packages/history/src/Checkpoint.ts): SQLite never waits for the disk itself
 (synchronous = OFF), the gateway does, between SQLite's steps and beside the event loop.

 Three actors:

 - the gateway writes batches to the WAL and, when a checkpoint is due, syncs the WAL, has SQLite copy it into the
   database, syncs the database, has SQLite empty the WAL, and syncs that.
 - the disk keeps what was synced. Of everything else it may hold any part, in any order.
 - whoever kills the gateway, at any step. The operating system still has every write then, synced or not; the next
   gateway opens the files as they are, and SQLite reads the whole WAL again.

 Any sync may fail. The write that found the checkpoint due fails with it and its reads wait in memory. After a
 failed sync of the database another one proves nothing: the system counts the lost pages as written, and SQLite as
 copied. So the gateway starts a new file. When it stops, SQLite checkpoints what the WAL still holds, waits for the
 disk itself, and deletes the WAL.

 The database's content is a number: the last batch it holds. A WAL that started when the database held batch b and
 ends with batch t repairs any database whose pages are all from b to t, since it holds every page changed since b.
 With no frames in it, the database must be whole on its own.

 The rule (invariant):

 - WholeAfterPowerCut: whatever the disk holds of the two files at a power cut, SQLite opens them to one batch.

 Not modeled:

 - another program on the file, which the exclusive lock keeps out;
 - the sync of the folder for the WAL's name, which some file systems do not have;
 - what the gateway does with a file it gave up: it moves it aside at once, or, within an hour of the last time, when
   it stops. A disk that does not even take that keeps a file that may be damaged under its name;
 - a sync of the WAL that failed and then succeeds, which may leave out pages for the same reason as the
   database's. The model takes the second sync at its word: losing data to that takes an I/O error and a power cut
   before the database is synced, seconds later.

 Bug plants one defect; each must break the rule (check.sh):

 - "copy-first"      the WAL is not synced before it is copied into the database
 - "truncate-first"  the WAL is emptied before the database is synced
 - "keep-old-wal"    the emptied WAL is not synced before new frames go into it
 - "forget"          a checkpoint cut short by a failed sync is forgotten: the next write goes ahead
 - "trust-retry"     the database is synced again after its sync failed, and trusted when that succeeds
 - "trust-start"     a new gateway takes the checkpoint before it as finished
*)
EXTENDS Naturals

CONSTANTS
    MaxBatch,  \* batches written
    Bug

VARIABLES
    batch,       \* the last batch written, as SQLite sees it
    base,        \* what the database held when the present WAL started
    lo, hi,      \* the disk's database pages are from batches lo..hi; whole when they are the same
    wals,        \* what the disk may hold as the WAL: it started at .base and ends with any batch in .from.. .to
    pc,          \* where the checkpoint is
    unfinished,  \* a checkpoint is due whatever the WAL's size
    lost         \* a sync of the database failed: the disk may never get those pages from this process

vars == <<batch, base, lo, hi, wals, pc, unfinished, lost>>

Wal(b, f, t) == [base |-> b, from |-> f, to |-> t]

Init ==
    /\ batch = 0 /\ base = 0 /\ lo = 0 /\ hi = 0
    /\ wals = {Wal(0, 0, 0)}
    /\ pc = "idle" /\ unfinished = TRUE /\ lost = FALSE

(* New frames overwrite whatever older WAL the disk may still hold, from its start: any part of that may be left. *)
Write ==
    /\ pc = "idle" /\ ~unfinished /\ batch < MaxBatch
    /\ batch' = batch + 1
    /\ wals' = {IF w.base = base /\ w.to = batch
                              THEN [w EXCEPT !.to = batch + 1]
                              ELSE [w EXCEPT !.from = w.base] : w \in wals}
    /\ UNCHANGED <<base, lo, hi, pc, unfinished, lost>>

Due ==
    /\ pc = "idle"
    /\ pc' = IF Bug = "copy-first" THEN "walSynced" ELSE "due"
    /\ unfinished' = TRUE
    /\ UNCHANGED <<batch, base, lo, hi, wals, lost>>

SyncWal ==
    /\ pc = "due"
    /\ wals' = {Wal(base, batch, batch)}
    /\ pc' = "walSynced"
    /\ UNCHANGED <<batch, base, lo, hi, unfinished, lost>>

Copy ==
    /\ pc = "walSynced"
    /\ hi' = batch
    /\ pc' = IF Bug = "truncate-first" THEN "databaseSynced" ELSE "copied"
    /\ UNCHANGED <<batch, base, lo, wals, unfinished, lost>>

SyncDatabase ==
    /\ pc = "copied"
    /\ lo' = IF lost THEN lo ELSE hi
    /\ pc' = "databaseSynced"
    /\ UNCHANGED <<batch, base, hi, wals, unfinished, lost>>

Truncate ==
    /\ pc = "databaseSynced"
    /\ base' = batch
    /\ wals' = wals \cup {Wal(batch, batch, batch)}
    /\ pc' = IF Bug = "keep-old-wal" THEN "idle" ELSE "truncated"
    /\ unfinished' = (Bug # "keep-old-wal")
    /\ UNCHANGED <<batch, lo, hi, lost>>

SyncTruncated ==
    /\ pc = "truncated"
    /\ wals' = {Wal(batch, batch, batch)}
    /\ pc' = "idle"
    /\ unfinished' = FALSE
    /\ UNCHANGED <<batch, base, lo, hi, lost>>

(* A failed sync of the WAL: the disk may have any part of it. *)
Fail ==
    /\ pc \in {"due", "truncated"}
    /\ pc' = "idle"
    /\ unfinished' = (Bug # "forget")
    /\ UNCHANGED <<batch, base, lo, hi, wals, lost>>

(* A failed sync of the database: a new file takes its place. *)
Lose ==
    /\ pc = "copied"
    /\ pc' = "idle" /\ unfinished' = TRUE
    /\ IF Bug = "trust-retry"
         THEN lost' = TRUE /\ UNCHANGED <<batch, base, lo, hi, wals>>
         ELSE /\ batch' = 0 /\ base' = 0 /\ lo' = 0 /\ hi' = 0
              /\ wals' = {Wal(0, 0, 0)}
              /\ UNCHANGED lost

(* The next gateway's SQLite reads the whole WAL again, and copies it again. *)
Kill ==
    /\ pc' = "idle" /\ lost' = FALSE
    /\ unfinished' = (Bug # "trust-start")
    /\ UNCHANGED <<batch, base, lo, hi, wals>>

(* The gateway stops and another starts: SQLite syncs, copies and syncs, then deletes the WAL. *)
Stop ==
    /\ pc = "idle"
    /\ lo' = IF lost THEN lo ELSE batch
    /\ hi' = batch /\ base' = batch
    /\ wals' = {Wal(base, batch, batch), Wal(batch, batch, batch)}
    /\ unfinished' = (Bug # "trust-start")
    /\ lost' = FALSE
    /\ UNCHANGED <<batch, pc>>

Next == Write \/ Due \/ SyncWal \/ Copy \/ SyncDatabase \/ Truncate \/ SyncTruncated \/ Fail \/ Lose \/ Kill \/ Stop

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ batch \in 0..MaxBatch /\ base \in 0..batch /\ lo \in 0..batch /\ hi \in lo..batch
    /\ wals # {} /\ wals \subseteq [base : 0..batch, from : 0..batch, to : 0..batch]
    /\ pc \in {"idle", "due", "walSynced", "copied", "databaseSynced", "truncated"}
    /\ unfinished \in BOOLEAN /\ lost \in BOOLEAN

WholeAfterPowerCut ==
    \A w \in wals : \A end \in w.from..w.to :
        IF end = w.base THEN lo = hi ELSE w.base <= lo /\ hi <= end
================================================================================
