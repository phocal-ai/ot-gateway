-------------------------------- MODULE ConfigSave --------------------------------
(*
 Saving the config file and applying it to the running gateway (apps/gateway/src/ConfigStore.ts, ConfigEditor.ts,
 Gateway.ts's apply and the start's recovery in Cli.ts, and the CLI's saves: ConfigFileEdit.ts, Import.ts,
 DiscoverSave.ts, ConfigEdit.ts).

 The status page saves a config under the editor's permit (one save at a time, from the ETag check to the end of the
 apply). The store takes the lock file `<file>.lock`, which every process that writes the file takes, compares the
 file with the ETag the page read and refuses a file that changed, writes `<file>.pending` (the new text's ETag,
 the previous text and what `.bak` holds), writes the previous text to `.bak`, writes the new text (to `.tmp`,
 synced, renamed over the file) and lets the lock go. Each write is a step of its own. The gateway then applies it.
 When the new config starts, `.pending` goes. When it does not, the gateway starts the previous one again, and the
 editor takes the lock and writes the previous text back, but only while the file still holds the text this save
 wrote, then puts `.bak` back to what it held before the save, while it still holds the previous text; then
 `.pending` goes. If the previous one does not start again either, the process ends while the editor restores:
 which comes first is a race.

 Other writers run in another process, with a store of their own: the CLI (`config set`, `config remove`, `config
 undo`, `points allow-commands`, `import`, `discover --save`). It reads the file, then saves through its store: the
 same lock, ETag check, `.bak` and atomic write. It never talks to the running gateway, which reads the file when it
 restarts.

 When the process starts, before it reads the config, it takes the lock and looks for `.pending`: when the file still
 holds the text whose ETag it names, a save was cut off between its write and its end, and the previous text goes
 back into the file. When the file holds the previous text, put back just now, by a rollback that was cut off, or
 never replaced, and `.bak` holds it too, `.bak` goes back to what `.pending` says it held. Then `.pending` goes.

 Not modelled: the line each save leaves in `<file>.changed-by` for the audit log, under the lock, before the file is
 renamed. No save decides anything by it, and one that cannot be written changes nothing.

 A lock left by a process that ended is stale and is broken after a while (10 s; a save holds it for milliseconds).

 Faults: a page save's config does not start (which ones is fixed per behaviour, `bad`), the previous one does not
 start again either, and a power cut at any step, after which the gateway starts again and a CLI run is gone.

 The rules (invariants):

 - FileIsWhole: the file holds one config's text, never a mix of two.
 - NoSilentOverwrite: an edit its writer was told is saved is never replaced by a writer that had not read it. That
   is what the ETag promises: a write is based on the text it replaces, or it is refused.
 - PreviousInBak: right after a save, `.bak` holds the text that save replaced, so `config undo` brings it back.
 - RolledBackKeepsBak: whenever nothing is in progress, `.bak` holds the config from before the last save that took.
   A save that is rolled back (its config did not start, or the process ended while it applied) and a save or a
   rollback that a power cut ended at any step leave `.bak` as it was before the save, so undo still goes back one
   change and a failed undo can be tried again. A CLI run cut off between its `.bak` and its file is the exception
   (below).
 - FileSaysWhatRuns: when no page save is in progress, the gateway runs what the file says, unless the file holds a
   CLI edit, which waits for a restart on purpose.
 - OneApplyAtATime: never two configs being applied at once.
 - PreviousRunsAgain: after an apply failed, the previous config runs again while the file is restored (or the
   process has ended, which ends the save too).
 - StartsAfterRestart: the gateway never stays down on a config a page saved that did not start: a start after a cut
   off save runs the previous config.
 - No deadlock: every save in progress has a next step.

 Not modelled:

 - keepsBackup: the first save over the empty config init wrote leaves no `.bak` (the model always backs up).
   `.pending` carries the previous text itself, so the start's recovery does not depend on `.bak`.
 - A failed write (full disk, read-only mount): the store removes its `.tmp` and reports it, and the message of a
   failed restore names `.bak`. The store's tests cover those.
 - A hand edit: a writer without an ETag check or the lock overwrites whatever is there by definition.
 - How a stale lock is told and broken: the model breaks only the lock of a process that ended. The code counts a
   lock as stale when it names an earlier boot of the machine, was written in the future (the clock went back) or is
   older than 10 s; it sets a stale lock aside under a name of its own and puts it back if it was not the one it
   judged, once per wait at most, and gives up after the wait on a lock it cannot read or break; a release removes
   only a lock that holds its own token; and the start waits longer than a lock takes to go
   stale (Start waits for the lock here). A save that holds the lock for longer than 10 s is not expected.
 - The same text written twice: each writer here writes a text of its own. In the code an undo writes an earlier
   one, which a start would take for a cut off page save's of the same text: why a CLI save removes `.pending`.
 - A start that cannot take a cut off save back (a full disk) and runs its config: `.pending` then goes once the
   config has done what an apply asks (outbox, broker, BACnet port), and stays for the next start until it has.
   The simulation of config saves covers both (apps/gateway/test/sim/ConfigSaves.ts).
 - A CLI edit made on top of a page's config that then does not start carries its fault: the model's CLI text always
   starts. The restore keeps that edit and says to check the file before a restart.
 - A password typed with the save: `ot-gateway.env` keeps the one before until the new config runs, is emptied before
   `.pending` goes and gets the new one after, so no start in between has one broker's password for the other.
 - The schema check, editability and the page's own refusals: a refused candidate writes nothing.
 - The request's 25 s timeout: the save runs on in the gateway's scope and the request only returns early, so the
   model's page save is that fiber and the timeout is not a step.
 - The gateway's apply queue and its one loop, a second guard for OneApplyAtATime: the model keeps only the
   editor's permit, so the planted bug "no-permit" shows what that permit holds.
 - A CLI run cut off by a power cut between its `.bak` and its file: a CLI save writes no `.pending`, so nothing
   puts its `.bak` back, and `.bak` then holds the text the file holds. RolledBackKeepsBak leaves those histories
   out (`cliCut`). While a page save's config is still being applied, the start puts the file back but leaves the
   CLI's `.bak`, which is not its own to replace.
 - `.bak` is written as the file is (temporary file and rename); only the file's write is planted torn.

 Bug plants one defect; each must break its rule (check.sh):

 - "no-etag"         the store writes without comparing the ETag                       NoSilentOverwrite
 - "no-lock"         the CLI's store does not take the lock file                       NoSilentOverwrite
 - "blind-restore"   the restore writes without checking what the file holds           NoSilentOverwrite
 - "bak-after-file"  the new text is written before the previous one goes to .bak      PreviousInBak
 - "bak-not-restored" a rollback leaves the text it restored in .bak too             RolledBackKeepsBak
 - "no-restore"      a failed apply leaves the new text in the file                    FileSaysWhatRuns
 - "no-temp"         the file is written in place, not through a temporary file        FileIsWhole
 - "no-permit"       page saves do not take the editor's permit                        OneApplyAtATime
 - "no-rollback"     a failed apply does not start the previous config again           PreviousRunsAgain
 - "no-pending"      the start does not look at .pending                               StartsAfterRestart
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Pages,            \* page saves (one browser each, or two from one), each writing its own text: the text is its name
    Cli,              \* whether a CLI run edits the file too
    PreviousCanFail,  \* whether the previous config can fail to start again after a failed apply
    MaxCrashes,       \* power cuts
    Bug               \* "none", or the defect to plant

None == "none"
CliText == "cli"
Texts == Pages \cup {"init", CliText}
\* Who can hold the lock file: a page save (its store), the CLI, or a process that ended.
Holders == Pages \cup {"cli", "start", "stale"}

VARIABLES
    file,        \* the config file: a text, or "torn"
    bak,         \* <file>.bak: a text, or None
    pending,     \* <file>.pending: the text a save wrote and is still applying, or None
    pendingPrev, \* the previous text .pending carries
    running,     \* the config the gateway runs: a text, "down" (its supervisor retries), "starting", or None
    bad,         \* the page texts whose config does not start (fixed per behaviour)
    bakMissed,   \* a save replaced a text in the file that .bak did not hold (history)
    was,         \* what .bak held before each page save wrote it: a text, or None
    pendingWas,  \* the same, as .pending carries it for the start
    bakWant,     \* what .bak should hold: the text the last save that took replaced (history)
    wantBefore,  \* the same before the last page save's file write, for when that save is rolled back (history)
    cliCut,      \* a power cut ended a CLI run between its .bak and its file (history)
    pc,          \* each page save's step
    base,        \* the text each page read, whose ETag it sends
    cur,         \* the text the store read for each page save, which goes to .bak and is restored
    prev,        \* the config running before each page save's apply
    saving,      \* the page save holding the editor's permit, or None
    writing,     \* the holder of the lock file, or None
    applying,    \* page saves being applied
    cliPc,       \* the CLI run's step
    cliBase,     \* the text the CLI read
    cliCur,      \* the text the CLI's store read, which goes to .bak
    acked,       \* texts whose writer was told they are saved (history)
    lost,        \* texts replaced in the file by a writer that had not read them (history)
    crashes

ghost == <<bakWant, wantBefore, cliCut>>

vars == <<file, bak, pending, pendingPrev, running, bad, bakMissed, was, pendingWas, bakWant, wantBefore, cliCut,
          pc, base, cur, prev, saving, writing, applying,
          cliPc, cliBase, cliCur, acked, lost, crashes>>

PageSteps == {"idle", "loaded", "save", "pending", "bak", "restoreBak", "dyingRestoreBak", "torn", "file", "apply", "applying", "clearing", "restore", "dying",
              "dyingRestored", "done"}
\* Steps of a save that is under way: the process ending ends it.
InFlight == {"save", "pending", "bak", "restoreBak", "dyingRestoreBak", "torn", "file", "apply", "applying", "clearing", "restore", "dying", "dyingRestored"}

Init ==
    /\ file = "init" /\ bak = None /\ pending = None /\ pendingPrev = None /\ running = "init"
    /\ bad \in SUBSET Pages
    /\ bakMissed = FALSE /\ bakWant = None /\ wantBefore = None /\ cliCut = FALSE
    /\ was = [p \in Pages |-> None] /\ pendingWas = None
    /\ pc = [p \in Pages |-> "idle"]
    /\ base = [p \in Pages |-> None] /\ cur = [p \in Pages |-> None] /\ prev = [p \in Pages |-> None]
    /\ saving = None /\ writing = None /\ applying = {}
    /\ cliPc = "idle" /\ cliBase = None /\ cliCur = None
    /\ acked = {} /\ lost = {} /\ crashes = 0

\* A writer that had read `known` replaces the file's text with `text`: a text it had not read is lost.
Overwrite(text, known) ==
    /\ file' = text
    /\ lost' = IF file # known /\ file \in Texts THEN lost \cup {file} ELSE lost

Up == running \notin {"down", "starting", "recovering"}

---------------------------------------------------------------------------------------------------------------------
(* The status page: ConfigEditor.ts's saveAndApply, through ConfigStore.ts's save and restore. *)

\* The page reads the file and its ETag (GET /api/config/file).
Load(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "idle" /\ Up /\ file \in Texts
    /\ pc' = [pc EXCEPT ![p] = "loaded"]
    /\ base' = [base EXCEPT ![p] = file]
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, cur, prev, saving, writing, applying,
                   cliPc, cliBase, cliCur, acked, lost, crashes>>

\* The save request takes the editor's permit (saveAndApply), then the store takes the lock file (save).
Save(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "loaded" /\ Up
    /\ Bug = "no-permit" \/ saving = None
    /\ writing = None
    /\ IF file # base[p] /\ Bug # "no-etag"
       THEN \* ConfigConflict: refused, nothing written, the permit and the lock back.
            /\ pc' = [pc EXCEPT ![p] = "done"]
            /\ UNCHANGED <<writing, cur, saving>>
       ELSE /\ writing' = p
            /\ cur' = [cur EXCEPT ![p] = file]
            /\ pc' = [pc EXCEPT ![p] = "pending"]
            /\ saving' = IF Bug = "no-permit" THEN saving ELSE p
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, base, prev, applying, cliPc, cliBase,
                   cliCur, acked, lost, crashes>>

(* The `.bak` there is read (what a rollback puts back) and `.pending` is written first: the new text's ETag, the
   previous text and that earlier `.bak`. From here on a start knows a save was under way. *)
WritePending(p) ==
    /\ pc[p] = "pending"
    /\ was' = [was EXCEPT ![p] = bak]
    /\ pending' = p /\ pendingPrev' = cur[p] /\ pendingWas' = bak
    /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "file" ELSE "bak"]
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, ghost, base, cur, prev, saving, writing, applying, cliPc,
                   cliBase, cliCur, acked, lost, crashes>>

\* replaceFile(`${path}.bak`, current.text): a step of its own, a power cut may fall before or after it.
WriteBak(p) ==
    /\ pc[p] = "bak"
    /\ bak' = cur[p]
    /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "apply" ELSE IF Bug = "no-temp" THEN "torn" ELSE "file"]
    /\ writing' = IF Bug = "bak-after-file" THEN None ELSE writing
    /\ UNCHANGED <<file, pending, pendingPrev, running, bad, bakMissed, was, pendingWas, ghost, base, cur, prev,
                   saving, applying, cliPc, cliBase, cliCur, acked, lost, crashes>>

\* Planted "no-temp": written in place, the file holds part of each text until the write ends.
WriteTorn(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "torn"
    /\ Overwrite("torn", base[p])
    /\ bakMissed' = (bakMissed \/ bak # file)
    /\ pc' = [pc EXCEPT ![p] = "file"]
    /\ UNCHANGED <<bak, pending, pendingPrev, running, bad, base, cur, prev, saving, writing, applying, cliPc,
                   cliBase, cliCur, acked, crashes>>

\* replaceFile(path, text): the temporary file renamed over the file, in one step; then the lock goes.
WriteFile(p) ==
    /\ UNCHANGED <<was, pendingWas, cliCut>>
    \* The save takes here: what .bak should hold is the text this write replaces; a rollback takes that back.
    /\ wantBefore' = bakWant /\ bakWant' = cur[p]
    /\ pc[p] = "file"
    /\ IF Bug = "no-temp"
       THEN file' = p /\ lost' = lost /\ bakMissed' = bakMissed
       ELSE Overwrite(p, base[p]) /\ bakMissed' = (bakMissed \/ bak # file)
    /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "bak" ELSE "apply"]
    /\ writing' = IF Bug = "bak-after-file" THEN writing ELSE None
    /\ UNCHANGED <<bak, pending, pendingPrev, running, bad, base, cur, prev, saving, applying, cliPc, cliBase, cliCur,
                   acked, crashes>>

\* Gateway.ts's apply takes the saved config: the old one stops.
StartApply(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "apply"
    /\ applying' = applying \cup {p}
    /\ prev' = [prev EXCEPT ![p] = running]
    /\ pc' = [pc EXCEPT ![p] = "applying"]
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, base, cur, saving, writing, cliPc,
                   cliBase, cliCur, acked, lost, crashes>>

\* `.pending` goes, unless another save's has taken its place.
ClearPending(p) ==
    IF pending = p
    THEN pending' = None /\ pendingPrev' = None /\ pendingWas' = None
    ELSE UNCHANGED <<pending, pendingPrev, pendingWas>>

\* The new config starts.
Applied(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "applying" /\ p \notin bad
    /\ running' = p
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "clearing"]
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, base, cur, prev, saving, writing, cliPc, cliBase,
                   cliCur, acked, lost, crashes>>

\* Then `.pending` goes, and only then is the page told it is saved and applied.
Cleared(p) ==
    /\ UNCHANGED <<was, ghost>>
    /\ pc[p] = "clearing"
    /\ ClearPending(p)
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ acked' = acked \cup {p}
    /\ saving' = IF saving = p THEN None ELSE saving
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, base, cur, prev, writing, applying, cliPc, cliBase, cliCur, lost,
                   crashes>>

\* It does not start: the previous config starts again, then the editor restores the file.
ApplyFailed(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] = "applying" /\ p \in bad
    /\ running' = IF Bug = "no-rollback" THEN None ELSE prev[p]
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "restore"]
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, base, cur, prev, saving, writing, cliPc, cliBase,
                   cliCur, acked, lost, crashes>>

(* store.restore(saved, text), under the lock, in two steps a power cut may fall between. First the previous text
   is written back while the file still holds the text this save wrote; a file that changed since (a CLI edit) is
   left as it is. `Restoring(p)` says which. *)
Restoring(p) == Bug # "no-restore" /\ (file = p \/ Bug = "blind-restore")

RestoreFile(p) ==
    /\ Overwrite(cur[p], p)
    \* The save is taken back: so is what .bak should hold.
    /\ bakWant' = IF file = p THEN wantBefore ELSE bakWant
    /\ UNCHANGED <<wantBefore, cliCut>>

(* Then `.bak` gets back what it held before this save, while it still holds what this save put there: the folder is
   as it was before the save, and undo still goes back one change. *)
RestoreBak(p) ==
    bak' = IF bak = cur[p] /\ Bug # "bak-not-restored" THEN was[p] ELSE bak

(* The process ends (a power cut, or Deferred.die when the previous config did not start again): saves under way
   are gone with it, and a page that only loaded keeps its ETag. *)
Reboot ==
    /\ running' = "starting"
    /\ pc' = [p \in Pages |-> IF pc[p] \in InFlight THEN "done" ELSE pc[p]]
    /\ saving' = None /\ applying' = {}

\* The previous config does not start again either: Deferred.die ends the process, while the editor restores.
PreviousFails(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ PreviousCanFail
    /\ pc[p] = "applying" /\ p \in bad
    /\ running' = None
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "dying"]
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, base, cur, prev, saving, writing, cliPc, cliBase,
                   cliCur, acked, lost, crashes>>

DyingRestore(p) ==
    /\ pc[p] = "dying"
    /\ writing = None
    /\ IF Restoring(p)
       THEN /\ RestoreFile(p)
            /\ writing' = p
            /\ pc' = [pc EXCEPT ![p] = "dyingRestoreBak"]
            /\ UNCHANGED <<pending, pendingPrev, pendingWas>>
       ELSE /\ ClearPending(p)
            /\ pc' = [pc EXCEPT ![p] = "dyingRestored"]
            /\ UNCHANGED <<file, lost, ghost, writing>>
    /\ UNCHANGED <<bak, was, running, bad, bakMissed, base, cur, prev, saving, applying, cliPc, cliBase, cliCur,
                   acked, crashes>>

DyingRestoreBak(p) ==
    /\ pc[p] = "dyingRestoreBak"
    /\ RestoreBak(p)
    /\ ClearPending(p)
    /\ writing' = None
    /\ pc' = [pc EXCEPT ![p] = "dyingRestored"]
    /\ UNCHANGED <<file, lost, was, ghost, running, bad, bakMissed, base, cur, prev, saving, applying, cliPc,
                   cliBase, cliCur, acked, crashes>>

\* The process ends: a lock its store held is stale.
ProcessEnds(p) ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ pc[p] \in {"dying", "dyingRestoreBak", "dyingRestored"}
    /\ Reboot
    /\ writing' = IF writing \in Pages THEN "stale" ELSE writing
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, base, cur, prev, cliPc, cliBase, cliCur, acked,
                   lost, crashes>>

Restore(p) ==
    /\ pc[p] = "restore"
    /\ writing = None
    /\ IF Restoring(p)
       THEN /\ RestoreFile(p)
            /\ writing' = p
            /\ pc' = [pc EXCEPT ![p] = "restoreBak"]
            /\ UNCHANGED <<pending, pendingPrev, pendingWas, saving>>
       ELSE /\ ClearPending(p)
            /\ pc' = [pc EXCEPT ![p] = "done"]
            /\ saving' = IF saving = p THEN None ELSE saving
            /\ UNCHANGED <<file, lost, ghost, writing>>
    /\ UNCHANGED <<bak, was, running, bad, bakMissed, base, cur, prev, applying, cliPc, cliBase, cliCur, acked,
                   crashes>>

RestoreBakStep(p) ==
    /\ pc[p] = "restoreBak"
    /\ RestoreBak(p)
    /\ ClearPending(p)
    /\ writing' = None
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ saving' = IF saving = p THEN None ELSE saving
    /\ UNCHANGED <<file, lost, was, ghost, running, bad, bakMissed, base, cur, prev, applying, cliPc, cliBase,
                   cliCur, acked, crashes>>

---------------------------------------------------------------------------------------------------------------------
(* The start: Cli.ts's run, through ConfigStore.ts's recoverPending, before the config is read. *)

(* Under the lock, in two steps a power cut may fall between. First a file that still holds the text `.pending`
   names gets the previous text back. *)
StartFile ==
    /\ running = "starting"
    /\ writing = None
    /\ IF pending # None /\ file = pending /\ Bug # "no-pending"
       THEN Overwrite(pendingPrev, pending) /\ bakWant' = wantBefore
       ELSE UNCHANGED <<file, lost, bakWant>>
    /\ running' = "recovering"
    /\ writing' = "start"
    /\ UNCHANGED <<bak, pending, pendingPrev, bad, bakMissed, was, pendingWas, wantBefore, cliCut, pc, base, cur, prev,
                   saving, applying, cliPc, cliBase, cliCur, acked, crashes>>

(* Then, when the file holds the text from before that save (put back just now, by a rollback that was cut off, or
   never replaced because the save was cut off before its file write) and `.bak` still holds it too, `.bak` gets back
   what it held before that save. `.pending` goes, and the gateway starts with the file. *)
StartBak ==
    /\ running = "recovering"
    /\ bak' = IF Bug \notin {"no-pending", "bak-not-restored"} /\ pending # None /\ file = pendingPrev
                 /\ bak = pendingPrev
              THEN pendingWas ELSE bak
    /\ pending' = IF Bug = "no-pending" THEN pending ELSE None
    /\ pendingPrev' = IF Bug = "no-pending" THEN pendingPrev ELSE None
    /\ pendingWas' = IF Bug = "no-pending" THEN pendingWas ELSE None
    /\ running' = IF file \in bad \/ file = "torn" THEN "down" ELSE file
    /\ writing' = None
    /\ UNCHANGED <<file, lost, bad, bakMissed, was, ghost, pc, base, cur, prev, saving, applying, cliPc, cliBase,
                   cliCur, acked, crashes>>

\* A gateway that is down is started again by its supervisor, and runs once the file holds a config that starts.
Supervise ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ running = "down" /\ file \in Texts /\ file \notin bad
    /\ running' = file
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, pc, base, cur, prev, saving, writing, applying,
                   cliPc, cliBase, cliCur, acked, lost, crashes>>

---------------------------------------------------------------------------------------------------------------------
(* The CLI: ConfigFileEdit.ts's editConfigFile (and import, discover --save, config undo), in a process of its own. *)

CliRead ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ Cli /\ cliPc = "idle" /\ file \in Texts
    /\ cliBase' = file
    /\ cliPc' = "read"
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, pc, base, cur, prev, saving, writing,
                   applying, cliCur, acked, lost, crashes>>

\* Its store's save: the lock file, then the ETag check.
CliSave ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ cliPc = "read"
    /\ Bug = "no-lock" \/ writing = None
    /\ IF file # cliBase
       THEN cliPc' = "done" /\ cliCur' = cliCur /\ writing' = writing
       ELSE cliPc' = "bak" /\ cliCur' = file /\ writing' = IF Bug = "no-lock" THEN writing ELSE "cli"
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, pc, base, cur, prev, saving, applying,
                   cliBase, acked, lost, crashes>>

CliWriteBak ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ cliPc = "bak"
    /\ bak' = cliCur
    /\ cliPc' = "file"
    /\ UNCHANGED <<file, pending, pendingPrev, running, bad, bakMissed, pc, base, cur, prev, saving, writing,
                   applying, cliBase, cliCur, acked, lost, crashes>>

\* The file written, the lock let go, and the CLI says so.
CliWriteFile ==
    /\ UNCHANGED <<was, wantBefore, cliCut>>
    /\ bakWant' = file
    \* The file is the CLI's now: a cut off page save's .pending goes (one step: until it has, nobody is told).
    /\ pending' = None /\ pendingPrev' = None /\ pendingWas' = None
    /\ cliPc = "file"
    /\ Overwrite(CliText, cliBase)
    /\ bakMissed' = (bakMissed \/ bak # file)
    /\ writing' = IF writing = "cli" THEN None ELSE writing
    /\ cliPc' = "done"
    /\ acked' = acked \cup {CliText}
    /\ UNCHANGED <<bak, running, bad, pc, base, cur, prev, saving, applying, cliBase, cliCur,
                   crashes>>

---------------------------------------------------------------------------------------------------------------------
(* Faults and the lock's timeout. *)

\* A power cut at any step: the gateway starts again, a CLI run is gone, and a lock either held is stale.
PowerCut ==
    /\ UNCHANGED <<was, pendingWas, bakWant, wantBefore>>
    \* A CLI run cut off between its .bak and its file leaves .bak holding the file's text: nothing records it.
    /\ cliCut' = (cliCut \/ cliPc = "file")
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ Reboot
    /\ writing' = IF writing = None THEN None ELSE "stale"
    /\ cliPc' = IF cliPc \in {"read", "bak", "file"} THEN "done" ELSE cliPc
    /\ UNCHANGED <<file, bak, pending, pendingPrev, bad, bakMissed, base, cur, prev, cliBase, cliCur, acked, lost>>

\* A lock left by a process that ended is old enough to break.
BreakStale ==
    /\ UNCHANGED <<was, pendingWas, ghost>>
    /\ writing = "stale"
    /\ writing' = None
    /\ UNCHANGED <<file, bak, pending, pendingPrev, running, bad, bakMissed, pc, base, cur, prev, saving, applying,
                   cliPc, cliBase, cliCur, acked, lost, crashes>>

(* Every save has ended (a page that only loaded may wait while the gateway is down): the run may end here. Any other
   state with no next step is a deadlock. *)
Done ==
    /\ \A p \in Pages : pc[p] = "done" \/ (pc[p] \in {"idle", "loaded"} /\ running = "down")
    /\ ~Cli \/ cliPc = "done"
    /\ running \notin {"starting", "recovering"}
    /\ UNCHANGED vars

Next ==
    \/ CliRead \/ CliSave \/ CliWriteBak \/ CliWriteFile \/ PowerCut \/ BreakStale \/ StartFile \/ StartBak \/ Supervise \/ Done
    \/ \E p \in Pages : Load(p) \/ Save(p) \/ WritePending(p) \/ WriteBak(p) \/ WriteTorn(p) \/ WriteFile(p) \/ StartApply(p)
                       \/ Applied(p) \/ Cleared(p) \/ ApplyFailed(p) \/ PreviousFails(p) \/ DyingRestore(p) \/ DyingRestoreBak(p)
                       \/ ProcessEnds(p) \/ Restore(p) \/ RestoreBakStep(p)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------------------------------------------------

TypeOK ==
    /\ file \in Texts \cup {"torn"}
    /\ bak \in Texts \cup {"torn", None}
    /\ pending \in Pages \cup {None} /\ pendingPrev \in Texts \cup {None}
    /\ was \in [Pages -> Texts \cup {"torn", None}] /\ pendingWas \in Texts \cup {"torn", None}
    /\ running \in Texts \cup {"down", "starting", "recovering", None}
    /\ bakWant \in Texts \cup {"torn", None} /\ wantBefore \in Texts \cup {"torn", None} /\ cliCut \in BOOLEAN
    /\ bad \subseteq Pages
    /\ pc \in [Pages -> PageSteps]
    /\ saving \in Pages \cup {None} /\ writing \in Holders \cup {None}
    /\ applying \subseteq Pages
    /\ cliPc \in {"idle", "read", "bak", "file", "done"}
    /\ acked \subseteq Texts /\ lost \subseteq Texts
    /\ crashes \in 0..MaxCrashes

FileIsWhole == file # "torn"

NoSilentOverwrite == acked \cap lost = {}

\* Checked when the file is written: .bak holds the text the write replaces.
PreviousInBak == ~bakMissed

(* When nothing is under way (no page save, no start, no lock held), .bak holds the text the last save that took
   replaced: a save that was rolled back, by the editor or by the start after a power cut at any of its steps, left
   .bak as it was before it. Not after a CLI run that a power cut ended between its .bak and its file. *)
Quiet == (\A p \in Pages : pc[p] \notin InFlight) /\ running \notin {"starting", "recovering"} /\ writing = None
RolledBackKeepsBak == Quiet /\ ~cliCut => bak = bakWant

FileSaysWhatRuns ==
    (\A p \in Pages : pc[p] \notin InFlight) /\ file # CliText /\ running \notin {"starting", "recovering"}
        => running \in {file, "down"}

OneApplyAtATime == Cardinality(applying) <= 1

PreviousRunsAgain == \A p \in Pages : pc[p] = "restore" => running = prev[p]

StartsAfterRestart == running # "down"
====================================================================================
