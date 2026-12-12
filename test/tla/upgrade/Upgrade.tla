---------------------------------- MODULE Upgrade ----------------------------------
(*
 `ot-gateway upgrade` (apps/gateway/src/Deploy.ts, `upgrade`), from the snapshot of what flows now to the end.

 The CLI reads compose.yaml's tag (the old release), pulls the new image, runs the new release's own `check` on the
 folder, writes the new tag into compose.yaml (`replaceFile`: a new file renamed over the old one, so a write is
 whole or absent), runs `docker compose up -d` and waits for the new release's values. When they do not come, it
 rolls back: the failed release's last log lines (`docker compose logs`), compose.yaml back, then `compose up`, then
 the old release's values. A Ctrl-C after the write
 (`onInterrupt`) writes compose.yaml back and runs `compose up` without waiting.

 What the model abstracts:

 - `compose up` starts what compose.yaml names when it runs, not what the CLI meant: `running` becomes `file`.
 - Docker's restart policy (`unless-stopped`) restarts the container that exists after a reboot; it does not read
   compose.yaml again. So a killed CLI or a power cut leaves `running` as it was, and only the next `up` reads the
   file. That is why a file that names something else than what runs matters (FileNamesWhatRuns).
 - Whether a release brings values (`flows`) is chosen once per behaviour: the new one may not start or bring no
   values, the old one may not come back. A pull or a config check may fail. A values check passes only for the
   release it waits for (`waitForValues` compares the version), with values.
 - `required` (the points that had a value before) is folded into `flows`.

 Faults: a bad new release, the old one not coming back, a failed pull or check, Ctrl-C at any step, and, in the
 known-gap configs, the CLI killed at any step (Kill), Ctrl-C from the rename of the write until `onInterrupt`'s
 scope starts (CtrlCWindow: the fiber stops, the rename it started still lands), the log fetch at the start of the
 rollback failing (LogsFail: a Docker that hangs times out there too), and a second `upgrade` of the same folder at
 the same time (two CLIs).

 The rules (invariants):

 - FileNamesWhatRuns: when no upgrade is running, compose.yaml names the release that runs.
 - NothingChangedBeforeChecks: compose.yaml and the container change only after the pull and the new release's
   check passed.
 - EndsOldOrNew: once the upgrades have ended, one that reported success left its release in compose.yaml and
   running with values; one that rolled back left the old release there, running with values; one that was
   rejected or stopped wrote nothing but the old tag into compose.yaml. A rollback that failed, or an upgrade that
   failed with another error, claims nothing but says so.
 - RollbackFileFirst: a rollback, or the Ctrl-C handler, starts the container only once compose.yaml names the old
   release again, so a reboot halfway does not bring the failed release back.
 - NoUncheckedRelease: when no upgrade is running, what runs is the release that ran before or one whose values an
   upgrade saw.

 The design passes all of them with one CLI that is never killed (upgrade.cfg). The known gaps, each a config that
 must break a rule until the design changes (check.sh):

 - upgrade-gap-ctrl-c-after-write   Ctrl-C during the rename or before onInterrupt's scope   FileNamesWhatRuns
 - upgrade-gap-kill-after-write     the CLI killed between the write and compose up          FileNamesWhatRuns
 - upgrade-gap-kill-after-start     the CLI killed before the values came                    NoUncheckedRelease
 - upgrade-gap-logs-fail            docker compose logs fails, so the rollback never starts  NoUncheckedRelease
 - upgrade-gap-two-upgrades         a second upgrade of the folder at the same time           EndsOldOrNew

 Not modeled: a failed write of compose.yaml (the rename is atomic; a failed write in the rollback reports
 rollback-failed with the command to fix it), `compose up` itself failing (the same as a release that brings no
 values; Docker's own state after a failed `up` is not modeled), the release lookup, `--check`, and `OT_GATEWAY_TAG` (refused before anything changes).

 Bug plants one defect; each must break its rule (check.sh):

 - "restart-first"        the rollback runs compose up before writing compose.yaml back   RollbackFileFirst
 - "no-on-interrupt"      Ctrl-C after the write ends the CLI with nothing put back       NoUncheckedRelease
 - "interrupt-no-restart" the Ctrl-C handler writes compose.yaml back but starts nothing  FileNamesWhatRuns
 - "no-values-wait"       success right after compose up, without waiting for values      EndsOldOrNew
 - "write-before-check"   the tag is written before the new release's config check        NothingChangedBeforeChecks
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    CLIs,         \* the upgrades started on the folder
    Releases,     \* the releases there are
    Old,          \* the release compose.yaml names and that runs at the start
    None,         \* no release (a model value)
    Kill,         \* the CLI may be killed (SIGKILL, power cut) at any step
    CtrlCWindow,  \* Ctrl-C may land during the rename or between it and onInterrupt's scope
    LogsFail,     \* docker compose logs at the start of the rollback may fail (DeployFailed)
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
    verified,      \* releases whose values an upgrade saw, and the one that ran before (history)
    changedEarly,  \* compose.yaml or the container changed before that CLI's checks passed (history)
    restartFile,   \* per CLI: what compose.yaml named when its rollback or Ctrl-C handler ran compose up (history)
    wrote          \* per CLI: the tag it last wrote into compose.yaml, None when it wrote none (history)

vars == <<file, running, flows, target, pc, old, checked, outcome, verified, changedEarly, restartFile, wrote>>

Steps == {"read", "pull", "check", "write", "arm", "up", "values", "rb_logs", "rb_write", "rb_up", "rb_values", "int_write",
          "int_up", "done", "killed"}
Outcomes == {"none", "nothing", "rejected", "upgraded", "rolled-back", "rollback-failed", "interrupted", "failed"}
Ended == {"done", "killed"}

\* Inside onInterrupt's scope: from compose up to the end of the rollback.
Guarded == {"up", "values", "rb_logs", "rb_write", "rb_up", "rb_values"}
NoCliRunning == \A c \in CLIs : pc[c] \in Ended

\* The order of the steps, and where a planted bug changes it.
AfterPull == IF Bug = "write-before-check" THEN "write" ELSE "check"
AfterCheck == IF Bug = "write-before-check" THEN "up" ELSE "write"
AfterArm == IF Bug = "write-before-check" THEN "check" ELSE "up"

Init ==
    /\ file = Old
    /\ running = Old
    /\ flows \in [Releases -> BOOLEAN]
    /\ target \in [CLIs -> Releases \ {Old}]
    /\ pc = [c \in CLIs |-> "read"]
    /\ old = [c \in CLIs |-> None]
    /\ checked = [c \in CLIs |-> FALSE]
    /\ outcome = [c \in CLIs |-> "none"]
    /\ verified = {Old}
    /\ changedEarly = FALSE
    /\ restartFile = [c \in CLIs |-> None]
    /\ wrote = [c \in CLIs |-> None]

Finish(c, result) == pc' = [pc EXCEPT ![c] = "done"] /\ outcome' = [outcome EXCEPT ![c] = result]
Goto(c, step) == pc' = [pc EXCEPT ![c] = step]

\* readCompose and composeTag: the CLI's `text` and `current`. Nothing to do when it already names the target.
Read(c) ==
    /\ pc[c] = "read"
    /\ old' = [old EXCEPT ![c] = file]
    /\ IF file = target[c] THEN Finish(c, "nothing") ELSE Goto(c, "pull") /\ UNCHANGED outcome
    /\ UNCHANGED <<file, running, flows, target, checked, verified, changedEarly, restartFile, wrote>>

\* docker pull (or the copy on this machine): fails with pull-failed, nothing changed.
Pull(c) ==
    /\ pc[c] = "pull"
    /\ \/ Goto(c, AfterPull) /\ UNCHANGED outcome
       \/ Finish(c, "rejected")
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote>>

\* The new release's own check of the folder: config-rejected, nothing changed.
Check(c) ==
    /\ pc[c] = "check"
    /\ \/ /\ Goto(c, AfterCheck)
          /\ checked' = [checked EXCEPT ![c] = TRUE]
          /\ UNCHANGED outcome
       \/ Finish(c, "rejected") /\ UNCHANGED checked
    /\ UNCHANGED <<file, running, flows, target, old, verified, changedEarly, restartFile, wrote>>

\* replaceFile(compose, withComposeTag(text, release.tag)): whole or not at all.
Write(c) ==
    /\ pc[c] = "write"
    /\ file' = target[c]
    /\ wrote' = [wrote EXCEPT ![c] = target[c]]
    /\ changedEarly' = (changedEarly \/ ~checked[c])
    /\ Goto(c, "arm")
    /\ UNCHANGED <<running, flows, target, old, checked, outcome, verified, restartFile>>

\* The step from the write into the Effect.gen that catchTag and onInterrupt wrap.
Arm(c) ==
    /\ pc[c] = "arm"
    /\ Goto(c, AfterArm)
    /\ UNCHANGED <<file, running, flows, target, old, checked, outcome, verified, changedEarly, restartFile, wrote>>

\* composeUp: starts what compose.yaml names now.
Up(c) ==
    /\ pc[c] = "up"
    /\ running' = file
    /\ changedEarly' = (changedEarly \/ ~checked[c])
    /\ IF Bug = "no-values-wait" THEN Finish(c, "upgraded") ELSE Goto(c, "values") /\ UNCHANGED outcome
    /\ UNCHANGED <<file, flows, target, old, checked, verified, restartFile, wrote>>

\* valuesFor the new release: its version answering with the required values, or DeployFailed into rollback.
Values(c) ==
    /\ pc[c] = "values"
    /\ IF running = target[c] /\ flows[running]
         THEN Finish(c, "upgraded") /\ verified' = verified \cup {target[c]}
         ELSE Goto(c, "rb_logs") /\ UNCHANGED <<outcome, verified>>
    /\ UNCHANGED <<file, running, flows, target, old, checked, changedEarly, restartFile, wrote>>

\* rollback starts with the failed release's last log lines: a docker.run whose DeployFailed (docker-timeout,
\* docker-missing) ends the upgrade with that error, before anything is put back.
RbLogs(c) ==
    /\ pc[c] = "rb_logs"
    /\ \/ Goto(c, IF Bug = "restart-first" THEN "rb_up" ELSE "rb_write") /\ UNCHANGED outcome
       \/ LogsFail /\ Finish(c, "failed")
    /\ UNCHANGED <<file, running, flows, target, old, checked, verified, changedEarly, restartFile, wrote>>

\* Then compose.yaml back, before compose up.
RbWrite(c) ==
    /\ pc[c] = "rb_write"
    /\ file' = old[c]
    /\ wrote' = [wrote EXCEPT ![c] = old[c]]
    /\ Goto(c, IF Bug = "restart-first" THEN "rb_values" ELSE "rb_up")
    /\ UNCHANGED <<running, flows, target, old, checked, outcome, verified, changedEarly, restartFile>>

RbUp(c) ==
    /\ pc[c] = "rb_up"
    /\ running' = file
    /\ restartFile' = [restartFile EXCEPT ![c] = file]
    /\ Goto(c, IF Bug = "restart-first" THEN "rb_write" ELSE "rb_values")
    /\ UNCHANGED <<file, flows, target, old, checked, outcome, verified, changedEarly, wrote>>

\* valuesFor the old release: upgrade-rolled-back, or rollback-failed when it does not come back.
RbValues(c) ==
    /\ pc[c] = "rb_values"
    /\ IF running = old[c] /\ flows[running]
         THEN Finish(c, "rolled-back") /\ verified' = verified \cup {old[c]}
         ELSE Finish(c, "rollback-failed") /\ UNCHANGED verified
    /\ UNCHANGED <<file, running, flows, target, old, checked, changedEarly, restartFile, wrote>>

\* Ctrl-C: NodeRuntime.runMain interrupts the fiber. Before the write nothing changed; inside onInterrupt's scope
\* the handler runs (uninterruptible). During the rename (the fiber stops, the rename lands) and in the step after
\* it, only when CtrlCWindow lets it land there.
CtrlC(c) ==
    /\ \/ /\ pc[c] \in {"read", "pull", "check", "write"}
          /\ Finish(c, "interrupted")
          /\ UNCHANGED <<file, wrote>>
       \/ /\ pc[c] = "write" /\ CtrlCWindow
          /\ file' = target[c]
          /\ wrote' = [wrote EXCEPT ![c] = target[c]]
          /\ Finish(c, "interrupted")
       \/ /\ pc[c] = "arm" /\ CtrlCWindow
          /\ Finish(c, "interrupted")
          /\ UNCHANGED <<file, wrote>>
       \/ /\ pc[c] \in Guarded
          /\ IF Bug = "no-on-interrupt" THEN Finish(c, "interrupted") ELSE Goto(c, "int_write") /\ UNCHANGED outcome
          /\ UNCHANGED <<file, wrote>>
    /\ UNCHANGED <<running, flows, target, old, checked, verified, changedEarly, restartFile>>

\* onInterrupt: replaceFile(compose, text), then composeUp, without waiting for values.
IntWrite(c) ==
    /\ pc[c] = "int_write"
    /\ file' = old[c]
    /\ wrote' = [wrote EXCEPT ![c] = old[c]]
    /\ IF Bug = "interrupt-no-restart" THEN Finish(c, "interrupted") ELSE Goto(c, "int_up") /\ UNCHANGED outcome
    /\ UNCHANGED <<running, flows, target, old, checked, verified, changedEarly, restartFile>>

IntUp(c) ==
    /\ pc[c] = "int_up"
    /\ running' = file
    /\ restartFile' = [restartFile EXCEPT ![c] = file]
    /\ Finish(c, "interrupted")
    /\ UNCHANGED <<file, flows, target, old, checked, verified, changedEarly, wrote>>

\* SIGKILL, a second Ctrl-C that ends the process, or a power cut: the CLI is gone, the container keeps running.
Killed(c) ==
    /\ Kill
    /\ pc[c] \notin Ended
    /\ Goto(c, "killed")
    /\ UNCHANGED <<file, running, flows, target, old, checked, outcome, verified, changedEarly, restartFile, wrote>>

\* Every upgrade has ended: nothing more happens.
Terminating == NoCliRunning /\ UNCHANGED vars

Next ==
    \/ \E c \in CLIs :
        \/ Read(c) \/ Pull(c) \/ Check(c) \/ Write(c) \/ Arm(c) \/ Up(c) \/ Values(c) \/ RbLogs(c)
        \/ RbWrite(c) \/ RbUp(c) \/ RbValues(c) \/ CtrlC(c) \/ IntWrite(c) \/ IntUp(c) \/ Killed(c)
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
    /\ verified \subseteq Releases
    /\ changedEarly \in BOOLEAN
    /\ restartFile \in [CLIs -> Releases \cup {None}]
    /\ wrote \in [CLIs -> Releases \cup {None}]

FileNamesWhatRuns == NoCliRunning => file = running

NothingChangedBeforeChecks == ~changedEarly

EndsOldOrNew ==
    NoCliRunning =>
        \A c \in CLIs :
            /\ outcome[c] = "upgraded" => file = target[c] /\ running = target[c] /\ flows[target[c]]
            /\ outcome[c] = "rolled-back" => file = old[c] /\ running = old[c] /\ flows[old[c]]
            /\ outcome[c] \in {"rejected", "interrupted"} => wrote[c] \in {None, old[c]}

RollbackFileFirst == \A c \in CLIs : restartFile[c] \in {None, old[c]}

NoUncheckedRelease == NoCliRunning => running \in verified

===================================================================================
