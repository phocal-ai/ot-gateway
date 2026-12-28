---------------------------------- MODULE Upgrade ----------------------------------
(*
 `ot-gateway upgrade` (apps/gateway/src/Deploy.ts, `upgrade`), from the lock to the end.

 The CLI takes the folder's upgrade lock (.ot-gateway-upgrade.json, created only when absent, kept alive by a
 heartbeat), reads compose.yaml's tag (the old release) and records it in the lock, pulls the new image, runs the
 new release's own `check` on the folder, then, inside the scope that a Ctrl-C handler (`onInterrupt`) guards,
 writes the new tag into compose.yaml (`replaceFile`: a new file renamed over the old one, uninterruptible, so a
 write is whole or absent and a Ctrl-C during it lands after it), runs `docker compose up -d` and waits for the new
 release's values. When they do not come, it rolls back: the failed release's last log lines (which cannot fail the
 upgrade), compose.yaml back, then `compose up`, then the old release's values. A Ctrl-C after the write writes
 compose.yaml back and runs `compose up` without waiting. The lock goes away when the upgrade ends, before the
 report; a killed CLI leaves it.

 A holder whose beat cannot be written (a full disk) sets the lock file's modification time instead, which takes no
 space; a lock is stale only when neither its record nor its file changed for 30 s.

 The next upgrade that finds a stale lock takes it over and recovers: it writes the release the
 lock recorded back into compose.yaml and runs `compose up` (uninterruptible), then upgrades as usual. A lock whose
 heartbeat goes on makes it stop with upgrade-running. (`up` and `restart` recover the same way; not modeled.)

 What the model abstracts:

 - `compose up` starts what compose.yaml names when it runs, not what the CLI meant: `running` becomes `file`.
 - Docker's restart policy (`unless-stopped`) restarts the container that exists after a reboot; it does not read
   compose.yaml again. So a killed CLI or a power cut leaves `running` as it was.
 - A lock is stale exactly when its holder was killed or ended without putting its release back (the heartbeat
   stopped): a holder whose record could not be written for 30 s (`silent`, while the disk is full) still shows a
   sign of life by the file's time. A stale lock is taken over in two steps, set aside and then replaced (`aside`);
   that the code checks that what moved is the stale lock it read, still unchanged, putting anything else back and
   stopping, is part of the first. A lock appears whole (linked into place) and is on the disk by then (synced).
 - A full disk (`full`, with FullDisk) fills and frees at any time. While it is full no lock can be created (the
   upgrade stops with upgrade-lock-failed, a stale lock left where it was, so the next one still recovers), no
   record written (the upgrade stops before it changes anything), and compose.yaml not written: the new tag's write
   leaves everything as it was, and one that would put the old tag back leaves the lock, so the next one does.
 - Recovery puts the recorded release back only while compose.yaml names one of the two releases that upgrade
   moved between; nothing else writes compose.yaml here, so in the model it always does.
 - Whether a release brings values (`flows`) is chosen once per behaviour: the new one may not start or bring no
   values, the old one may not come back. A pull or a config check may fail. A values check passes only for the
   release it waits for (`waitForValues` compares the version), with values.
 - Reading compose.yaml and recording its tag in the lock are one step: a kill between them leaves a lock with no
   tag, and nothing was written yet.

 Faults: a bad new release, the old one not coming back, a failed pull or check, Ctrl-C at any step, the CLI killed
 at any step (SIGKILL, a power cut), a second upgrade of the folder at any time, also after the first was killed,
 and a full disk at any time, long enough for a holder's beats to fail for 30 s.

 The rules (invariants), where "recorded" means a killed upgrade's lock names the release to put back:

 - FileNamesWhatRuns: when no upgrade is running, compose.yaml names the release that runs, or a stopped upgrade
   is recorded, so the next one puts it right.
 - NothingChangedBeforeChecks: compose.yaml and the container change only after the pull and the new release's
   check passed.
 - EndsOldOrNew: when an upgrade reports, what it says is true: success means its release is in compose.yaml and
   runs with values; rolled back means the old release is there and runs with values; rejected or stopped means it
   wrote nothing but the old tag. A rollback that failed claims nothing but says so.
 - RollbackFileFirst: a rollback, or the Ctrl-C handler, starts the container only once compose.yaml names the old
   release again, so a reboot halfway does not bring the failed release back.
 - NoUncheckedRelease: when no upgrade is running, what runs is the release that ran before or one whose values an
   upgrade saw, or a stopped upgrade is recorded.
 - WritesOverOwn: an upgrade writes compose.yaml only over what it read or last wrote itself, so two upgrades never
   undo each other.

 Not modeled: `compose up` itself failing (for the new release the same as one that brings no values; for the old
 one the lock stays, as after a write that failed), a `compose up` that goes on after its CLI was killed (seconds,
 against a lock's 30), a lock whose signs of life stopped for another reason than a dead holder (a folder that turned read-only,
 where neither the record nor the file's time can be written, logged as errors, or a wall clock that jumps while the
 disk is full and no boot id lets the monotonic clock decide), a holder's beat that lands between another
 command's takeover and its new lock (the check that the lock is still the holder's and the rename after it are two
 steps; it takes a holder silent for 30 s and resuming in that moment), the release lookup,
 `--check`, and `OT_GATEWAY_TAG` (refused before anything changes).

 Bug plants one defect; each must break its rule (check.sh):

 - "restart-first"        the rollback runs compose up before writing compose.yaml back   RollbackFileFirst
 - "no-on-interrupt"      Ctrl-C after the write ends the CLI with nothing put back       NoUncheckedRelease
 - "interrupt-no-restart" the Ctrl-C handler writes compose.yaml back but starts nothing  FileNamesWhatRuns
 - "no-values-wait"       success right after compose up, without waiting for values      EndsOldOrNew
 - "write-before-check"   the tag is written before the new release's config check        NothingChangedBeforeChecks
 - "unguarded-write"      the write before onInterrupt's scope: a Ctrl-C right after it   FileNamesWhatRuns
                          ends the CLI with the new tag in compose.yaml
 - "logs-can-fail"        the rollback's log fetch can fail and end the upgrade first     NoUncheckedRelease
 - "no-lock"              two upgrades run side by side                                   WritesOverOwn
 - "no-recovery"          a stale lock is removed without putting its release back        FileNamesWhatRuns
 - "beat-only"            only the record shows a sign of life, as before: a holder that  WritesOverOwn
                          cannot write it on a full disk is taken over while it runs
 - "forget-aside"         a takeover cut off between its two steps leaves nothing to find FileNamesWhatRuns
 - "let-go"               an upgrade that cannot put its release back removes its lock     NoUncheckedRelease
 - "no-sync"              a power cut empties the lock, and with it what it recorded       FileNamesWhatRuns
 - "lose-on-full"         a takeover that cannot create its own lock loses the stale one  FileNamesWhatRuns
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    CLIs,         \* the upgrades started on the folder
    Releases,     \* the releases there are
    Old,          \* the release compose.yaml names and that runs at the start
    None,         \* no release, no holder (a model value)
    Kill,         \* the CLI may be killed (SIGKILL, power cut) at any step
    FullDisk,     \* the disk may fill (and free again) at any time
    Bug           \* "none", or the defect to plant

VARIABLES
    file,          \* the tag compose.yaml names
    running,       \* the tag of the container that runs
    flows,         \* per release: it starts and brings its values
    target,        \* per CLI: the release it upgrades to
    pc,            \* per CLI: its next step
    old,           \* per CLI: the tag it read from compose.yaml (its `text`), None before it read
    checked,       \* per CLI: its pull and the new release's check passed
    outcome,       \* per CLI: what it reported
    lock,          \* the upgrade lock: its holder and the release it recorded to put back
    aside,         \* the release a stale lock recorded that was set aside in a takeover, None when none
    verified,      \* releases whose values an upgrade saw, and the one that ran before (history)
    changedEarly,  \* compose.yaml or the container changed before that CLI's checks passed (history)
    restartFile,   \* per CLI: what compose.yaml named when its rollback or Ctrl-C handler ran compose up (history)
    wrote,         \* per CLI: the tag it last wrote into compose.yaml for its own upgrade, None when none (history)
    claimOk,       \* per CLI: what it reported was true when it reported (history)
    expected,      \* per CLI: what it last read, wrote or took over in compose.yaml (history)
    lostUpdate,    \* a CLI wrote over a compose.yaml it had not read or written (history)
    full,          \* the disk is full: nothing new can be written, a file's time can
    silent         \* the holder whose lock record has not been written for 30 s while it runs, None when none

vars == <<file, running, flows, target, pc, old, checked, outcome, lock, verified, changedEarly, restartFile, wrote,
          claimOk, expected, lostUpdate, full, silent, aside>>
disk == <<full, silent>>

Steps == {"lock", "take", "adopt", "recover_write", "recover_up", "read", "pull", "check", "write", "up", "values", "rb_logs",
          "rb_write", "rb_up", "rb_values", "int_write", "int_up", "done", "killed"}
Outcomes == {"none", "busy", "nothing", "rejected", "upgraded", "rolled-back", "rollback-failed", "interrupted",
             "failed"}
Ended == {"done", "killed"}

\* Inside onInterrupt's scope: from the write to the end of the rollback. With "unguarded-write" the write and the
\* step after it are outside.
Guarded == IF Bug = "unguarded-write" THEN {"values", "rb_logs", "rb_write", "rb_up", "rb_values"}
           ELSE {"up", "values", "rb_logs", "rb_write", "rb_up", "rb_values"}
NoCliRunning == \A c \in CLIs : pc[c] \in Ended
\* The lock of an upgrade that was killed, or could not put its release back, names that release, or the lock set aside
\* in a takeover that was cut off does: the next upgrade (or up) recovers.
Recorded == (lock.owner # None /\ pc[lock.owner] \in Ended /\ lock.from # None) \/ aside # None
\* The holder shows a sign of life: by its record, or by the file's time when the record cannot be written. With
\* "beat-only" a holder whose record went unwritten for 30 s looks gone.
Alive(o) == pc[o] \notin Ended /\ ~(Bug = "beat-only" /\ silent = o)

\* The order of the steps, and where a planted bug changes it.
AfterPull == IF Bug = "write-before-check" THEN "write" ELSE "check"
AfterCheck == IF Bug = "write-before-check" THEN "up" ELSE "write"
AfterWrite == IF Bug = "write-before-check" THEN "check" ELSE "up"

Init ==
    /\ file = Old
    /\ running = Old
    /\ flows \in [Releases -> BOOLEAN]
    /\ target \in [CLIs -> Releases \ {Old}]
    /\ pc = [c \in CLIs |-> "lock"]
    /\ old = [c \in CLIs |-> None]
    /\ checked = [c \in CLIs |-> FALSE]
    /\ outcome = [c \in CLIs |-> "none"]
    /\ lock = [owner |-> None, from |-> None]
    /\ verified = {Old}
    /\ changedEarly = FALSE
    /\ restartFile = [c \in CLIs |-> None]
    /\ wrote = [c \in CLIs |-> None]
    /\ claimOk = [c \in CLIs |-> TRUE]
    /\ expected = [c \in CLIs |-> None]
    /\ lostUpdate = FALSE
    /\ full = FALSE
    /\ silent = None
    /\ aside = None

\* What a report claims, against the state it reports in (the step that reports leaves file, running and wrote as
\* they are).
Claim(c, result) ==
    CASE result = "upgraded" -> file = target[c] /\ running = target[c] /\ flows[target[c]]
      [] result = "rolled-back" -> file = old[c] /\ running = old[c] /\ flows[old[c]]
      [] result \in {"rejected", "interrupted"} -> wrote[c] \in {None, old[c]}
      [] OTHER -> TRUE

\* The upgrade ends: the lock goes (its scope closes), then the report.
Finish(c, result) ==
    /\ pc' = [pc EXCEPT ![c] = "done"]
    /\ outcome' = [outcome EXCEPT ![c] = result]
    /\ claimOk' = [claimOk EXCEPT ![c] = Claim(c, result)]
    /\ lock' = IF lock.owner = c THEN [owner |-> None, from |-> None] ELSE lock
\* It ends with the release still to be put back, since a full disk took no write or a Ctrl-C came first: the lock stays, as a killed one's.
FinishOwing(c, result) ==
    /\ pc' = [pc EXCEPT ![c] = "done"]
    /\ outcome' = [outcome EXCEPT ![c] = result]
    /\ claimOk' = [claimOk EXCEPT ![c] = Claim(c, result)]
    /\ lock' = IF Bug = "let-go" /\ lock.owner = c THEN [owner |-> None, from |-> None] ELSE lock
Goto(c, step) == pc' = [pc EXCEPT ![c] = step]
Stay == UNCHANGED <<outcome, claimOk, lock>>

\* A write of compose.yaml by c: whole, and over what c had last seen there.
WriteFile(c, tag) ==
    /\ file' = tag
    /\ wrote' = [wrote EXCEPT ![c] = tag]
    /\ lostUpdate' = (lostUpdate \/ file # expected[c])
    /\ expected' = [expected EXCEPT ![c] = tag]

\* The lock: created when absent; a live holder's makes this upgrade stop; a stale one that recorded a release is set
\* aside, then the new one made (Take), so the name is free in between. On a full disk no lock of its own can be
\* written: the upgrade stops, a stale lock left in place ("lose-on-full" loses it).
Lock(c) ==
    /\ pc[c] = "lock"
    /\ IF Bug = "no-lock"
         THEN Goto(c, "read") /\ Stay /\ UNCHANGED aside
       ELSE IF full
         THEN /\ Goto(c, "done")
              /\ outcome' = [outcome EXCEPT ![c] = "failed"]
              /\ lock' = IF Bug = "lose-on-full" /\ lock.owner # None /\ ~Alive(lock.owner)
                         THEN [owner |-> None, from |-> None] ELSE lock
              /\ UNCHANGED <<claimOk, aside>>
       ELSE IF lock.owner = None
         THEN Goto(c, "adopt") /\ lock' = [owner |-> c, from |-> None] /\ UNCHANGED <<outcome, claimOk, aside>>
       ELSE IF Alive(lock.owner)
         THEN Finish(c, "busy") /\ UNCHANGED aside
       ELSE IF lock.from = None \/ Bug = "no-recovery"
         THEN Goto(c, "adopt") /\ lock' = [owner |-> c, from |-> None] /\ UNCHANGED <<outcome, claimOk, aside>>
       ELSE /\ Goto(c, "take")
            /\ aside' = lock.from
            /\ lock' = [owner |-> None, from |-> None]
            /\ UNCHANGED <<outcome, claimOk>>
    /\ expected' = [expected EXCEPT ![c] = file]
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, lostUpdate>>

\* The new lock takes over what the one set aside recorded, unless another upgrade was faster: then that one has it. A
\* full disk takes no lock: the stale one stays, here as set aside (the code puts it back under its name first, where
\* it is just as much found).
Take(c) ==
    /\ pc[c] = "take"
    /\ IF lock.owner # None
         THEN Finish(c, "busy") /\ UNCHANGED aside
       ELSE IF full
         THEN Finish(c, "failed") /\ UNCHANGED aside
       ELSE /\ Goto(c, IF aside = None THEN "read" ELSE "recover_write")
            /\ lock' = [owner |-> c, from |-> aside]
            /\ aside' = None
            /\ UNCHANGED <<outcome, claimOk>>
    /\ expected' = [expected EXCEPT ![c] = file]
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, lostUpdate>>

\* The holder of a new lock looks for one that a takeover left aside, and takes what it recorded into its own before
\* that file goes; a full disk stops it there.
Adopt(c) ==
    /\ pc[c] = "adopt"
    /\ IF aside = None \/ Bug = "forget-aside"
         THEN Goto(c, "read") /\ Stay /\ aside' = None
       ELSE IF full
         THEN Finish(c, "failed") /\ UNCHANGED aside
       ELSE /\ Goto(c, "recover_write")
            /\ lock' = [lock EXCEPT !.from = aside]
            /\ aside' = None
            /\ UNCHANGED <<outcome, claimOk>>
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected,
                   lostUpdate>>

\* Recovery of a stopped upgrade: the release its lock recorded back into compose.yaml, then compose up. Putting
\* back is not this upgrade's own write (`wrote`), so a report after it claims nothing about it.
RecoverWrite(c) ==
    /\ pc[c] = "recover_write"
    /\ IF full /\ file # lock.from
         THEN FinishOwing(c, "failed") /\ UNCHANGED <<file, lostUpdate, expected>>
         ELSE /\ file' = lock.from
              /\ lostUpdate' = (lostUpdate \/ file # expected[c])
              /\ expected' = [expected EXCEPT ![c] = lock.from]
              /\ Goto(c, "recover_up") /\ Stay
    /\ UNCHANGED <<running, flows, target, old, checked, verified, changedEarly, restartFile, wrote>>

RecoverUp(c) ==
    /\ pc[c] = "recover_up"
    /\ running' = file
    /\ Goto(c, "read") /\ Stay
    /\ UNCHANGED <<file, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected, lostUpdate>>

\* readCompose and composeTag: the CLI's `text` and `current`, recorded in the lock. Nothing to do when it already
\* names the target. A record that cannot be written (a full disk) stops the upgrade before it changes anything.
Read(c) ==
    /\ pc[c] = "read"
    /\ old' = [old EXCEPT ![c] = file]
    /\ expected' = [expected EXCEPT ![c] = file]
    /\ IF file = target[c]
         THEN Finish(c, "nothing")
       ELSE IF full /\ lock.owner = c
         THEN Finish(c, "failed")
         ELSE /\ Goto(c, "pull")
              /\ lock' = IF lock.owner = c THEN [lock EXCEPT !.from = file] ELSE lock
              /\ UNCHANGED <<outcome, claimOk>>
    /\ UNCHANGED <<file, running, flows, target, checked, verified, changedEarly, restartFile, wrote, lostUpdate>>

\* docker pull (or the copy on this machine): fails with pull-failed, nothing changed.
Pull(c) ==
    /\ pc[c] = "pull"
    /\ \/ Goto(c, AfterPull) /\ Stay
       \/ Finish(c, "rejected")
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected,
                   lostUpdate>>

\* The new release's own check of the folder: config-rejected, nothing changed.
Check(c) ==
    /\ pc[c] = "check"
    /\ \/ /\ Goto(c, AfterCheck) /\ Stay
          /\ checked' = [checked EXCEPT ![c] = TRUE]
       \/ Finish(c, "rejected") /\ UNCHANGED checked
    /\ UNCHANGED <<file, running, flows, target, old, verified, changedEarly, restartFile, wrote, expected, lostUpdate>>

\* replaceFile(compose, withComposeTag(text, release.tag)), uninterruptible, inside onInterrupt's scope.
Write(c) ==
    /\ pc[c] = "write"
    /\ IF full
         THEN Finish(c, "failed") /\ UNCHANGED <<file, wrote, lostUpdate, expected, changedEarly>>
         ELSE /\ WriteFile(c, target[c])
              /\ changedEarly' = (changedEarly \/ ~checked[c])
              /\ Goto(c, AfterWrite) /\ Stay
    /\ UNCHANGED <<running, flows, target, old, checked, verified, restartFile>>

\* composeUp: starts what compose.yaml names now.
Up(c) ==
    /\ pc[c] = "up"
    /\ running' = file
    /\ changedEarly' = (changedEarly \/ ~checked[c])
    /\ IF Bug = "no-values-wait" THEN Finish(c, "upgraded") ELSE Goto(c, "values") /\ Stay
    /\ UNCHANGED <<file, flows, target, old, checked, verified, restartFile, wrote, expected, lostUpdate>>

\* valuesFor the new release: its version answering with the required values, or DeployFailed into rollback.
Values(c) ==
    /\ pc[c] = "values"
    /\ IF running = target[c] /\ flows[running]
         THEN Finish(c, "upgraded") /\ verified' = verified \cup {target[c]}
         ELSE Goto(c, "rb_logs") /\ Stay /\ UNCHANGED verified
    /\ UNCHANGED <<file, running, flows, target, old, checked, changedEarly, restartFile, wrote, expected, lostUpdate>>

\* rollback starts with the failed release's last log lines; a failure there only loses them.
RbLogs(c) ==
    /\ pc[c] = "rb_logs"
    /\ \/ Goto(c, IF Bug = "restart-first" THEN "rb_up" ELSE "rb_write") /\ Stay
       \/ Bug = "logs-can-fail" /\ Finish(c, "failed")
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected,
                   lostUpdate>>

\* Then compose.yaml back, before compose up.
RbWrite(c) ==
    /\ pc[c] = "rb_write"
    /\ IF full
         THEN FinishOwing(c, "rollback-failed") /\ UNCHANGED <<file, wrote, lostUpdate, expected>>
         ELSE /\ WriteFile(c, old[c])
              /\ Goto(c, IF Bug = "restart-first" THEN "rb_values" ELSE "rb_up") /\ Stay
    /\ UNCHANGED <<running, flows, target, old, checked, verified, changedEarly, restartFile>>

RbUp(c) ==
    /\ pc[c] = "rb_up"
    /\ running' = file
    /\ restartFile' = [restartFile EXCEPT ![c] = file]
    /\ Goto(c, IF Bug = "restart-first" THEN "rb_write" ELSE "rb_values") /\ Stay
    /\ UNCHANGED <<file, flows, target, old, checked, verified, changedEarly, wrote, expected, lostUpdate>>

\* valuesFor the old release: upgrade-rolled-back, or rollback-failed when it does not come back.
RbValues(c) ==
    /\ pc[c] = "rb_values"
    /\ IF running = old[c] /\ flows[running]
         THEN Finish(c, "rolled-back") /\ verified' = verified \cup {old[c]}
         ELSE Finish(c, "rollback-failed") /\ UNCHANGED verified
    /\ UNCHANGED <<file, running, flows, target, old, checked, changedEarly, restartFile, wrote, expected, lostUpdate>>

\* Ctrl-C: NodeRuntime.runMain interrupts the fiber. Before the write nothing changed; inside onInterrupt's scope
\* the handler runs (uninterruptible). Recovery and the write are uninterruptible: a Ctrl-C there lands after them.
\* Between taking a stale lock over and that recovery it ends the CLI, and the lock stays.
CtrlC(c) ==
    /\ \/ /\ pc[c] \in {"lock", "take", "adopt", "read", "pull", "check", "write"} \cup ({"up"} \ Guarded)
          /\ Finish(c, "interrupted")
       \/ /\ pc[c] \in Guarded
          /\ IF Bug = "no-on-interrupt" THEN Finish(c, "interrupted") ELSE Goto(c, "int_write") /\ Stay
       \/ /\ pc[c] = "recover_write"
          /\ FinishOwing(c, "interrupted")
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected,
                   lostUpdate>>

\* onInterrupt: replaceFile(compose, text), then composeUp, without waiting for values.
IntWrite(c) ==
    /\ pc[c] = "int_write"
    /\ IF full
         THEN FinishOwing(c, "failed") /\ UNCHANGED <<file, wrote, lostUpdate, expected>>
         ELSE /\ WriteFile(c, old[c])
              /\ IF Bug = "interrupt-no-restart" THEN Finish(c, "interrupted") ELSE Goto(c, "int_up") /\ Stay
    /\ UNCHANGED <<running, flows, target, old, checked, verified, changedEarly, restartFile>>

IntUp(c) ==
    /\ pc[c] = "int_up"
    /\ running' = file
    /\ restartFile' = [restartFile EXCEPT ![c] = file]
    /\ Finish(c, "interrupted")
    /\ UNCHANGED <<file, flows, target, old, checked, verified, changedEarly, wrote, expected, lostUpdate>>

\* SIGKILL, a second Ctrl-C that ends the process, or a power cut: the CLI is gone, its lock stays and its heartbeat
\* stops, the container keeps running.
Killed(c) ==
    /\ Kill
    /\ pc[c] \notin Ended
    /\ Goto(c, "killed")
    \* "no-sync": the power cut empties the lock, which was written and not yet on the disk.
    /\ lock' = IF Bug = "no-sync" /\ lock.owner = c THEN [lock EXCEPT !.from = None] ELSE lock
    /\ UNCHANGED <<outcome, claimOk>>
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote, expected,
                   lostUpdate>>

\* The disk fills and frees. While it is full, 30 s of the holder's beats fail to write its record (the file's time
\* still changes); once there is space, its next beat writes the record again.
DiskFills == FullDisk /\ ~full /\ full' = TRUE /\ UNCHANGED silent
DiskFrees == full /\ full' = FALSE /\ UNCHANGED silent
BeatsFail ==
    /\ full
    /\ lock.owner # None /\ pc[lock.owner] \notin Ended /\ silent # lock.owner
    /\ silent' = lock.owner
    /\ UNCHANGED full
BeatWritten == ~full /\ silent # None /\ silent' = None /\ UNCHANGED full

\* Every upgrade has ended: nothing more happens.
Terminating == NoCliRunning /\ UNCHANGED vars

Next ==
    \/ /\ \E c \in CLIs :
            \/ Lock(c) \/ Take(c) \/ Adopt(c)
            \/ /\ \/ RecoverWrite(c) \/ RecoverUp(c) \/ Read(c) \/ Pull(c) \/ Check(c) \/ Write(c) \/ Up(c)
                  \/ Values(c) \/ RbLogs(c) \/ RbWrite(c) \/ RbUp(c) \/ RbValues(c) \/ CtrlC(c) \/ IntWrite(c)
                  \/ IntUp(c) \/ Killed(c)
               /\ UNCHANGED aside
       /\ UNCHANGED disk
    \/ /\ DiskFills \/ DiskFrees \/ BeatsFail \/ BeatWritten
       /\ UNCHANGED <<file, running, flows, target, pc, old, checked, outcome, lock, verified, changedEarly, restartFile,
                      wrote, claimOk, expected, lostUpdate, aside>>
    \/ Terminating

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------------

TypeOK ==
    /\ file \in Releases
    /\ running \in Releases
    /\ flows \in [Releases -> BOOLEAN]
    /\ target \in [CLIs -> Releases]
    /\ pc \in [CLIs -> Steps]
    /\ old \in [CLIs -> Releases \cup {None}]
    /\ checked \in [CLIs -> BOOLEAN]
    /\ outcome \in [CLIs -> Outcomes]
    /\ lock \in [owner : CLIs \cup {None}, from : Releases \cup {None}]
    /\ verified \subseteq Releases
    /\ changedEarly \in BOOLEAN
    /\ restartFile \in [CLIs -> Releases \cup {None}]
    /\ wrote \in [CLIs -> Releases \cup {None}]
    /\ claimOk \in [CLIs -> BOOLEAN]
    /\ expected \in [CLIs -> Releases \cup {None}]
    /\ lostUpdate \in BOOLEAN
    /\ full \in BOOLEAN
    /\ silent \in CLIs \cup {None}
    /\ aside \in Releases \cup {None}

FileNamesWhatRuns == NoCliRunning => file = running \/ Recorded

NothingChangedBeforeChecks == ~changedEarly

EndsOldOrNew == \A c \in CLIs : claimOk[c]

RollbackFileFirst == \A c \in CLIs : restartFile[c] \in {None, old[c]}

NoUncheckedRelease == NoCliRunning => running \in verified \/ Recorded

WritesOverOwn == ~lostUpdate

===================================================================================
