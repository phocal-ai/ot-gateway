-------------------------------- MODULE ConfigSave --------------------------------
(*
 Saving the config file and applying it to the running gateway (apps/gateway/src/ConfigStore.ts, ConfigEditor.ts,
 Gateway.ts's apply, and ConfigFileEdit.ts for the CLI).

 The status page saves a config in four steps, under the editor's permit (one save at a time, from the ETag check to
 the end of the apply): the store compares the file with the ETag the page read and refuses a file that changed,
 writes the previous text to `.bak`, writes the new text (to `.tmp`, synced, renamed over the file), then the
 gateway applies it. When the new config does not start, the gateway starts the previous one again and the editor
 writes the previous text back into the file (restore). If the previous one does not start either, the process ends
 and its supervisor starts it again from the file. The store's own permit covers the check and the two writes, and
 the restore.

 Other writers run in another process with a store, and a permit, of their own: the CLI (`config set`, `config
 remove`, `config undo`, `points allow-commands`, `import`, `discover --save`). The CLI reads the file, then saves
 through its store: the same ETag check, `.bak`, atomic write. It never talks to the running gateway, which reads
 the file when it restarts.

 Faults: a page save's config does not start (which ones is fixed per behaviour, `bad`), the previous one does not
 start again either, and a power cut at any step, after which the gateway starts from the file and a CLI run is gone.

 The rules (invariants):

 - FileIsWhole: the file holds one config's text, never a mix of two.
 - NoSilentOverwrite: an edit its writer was told is saved is never replaced by a writer that had not read it. That
   is what the ETag promises: a write is based on the text it replaces, or it is refused.
 - PreviousInBak: right after a save, `.bak` holds the text that save replaced, so `config undo` brings it back.
 - FileSaysWhatRuns: when no page save is in progress, the gateway runs what the file says (or nothing, when it is
   down), unless the file holds a CLI edit, which waits for a restart on purpose.
 - OneApplyAtATime: never two configs being applied at once.
 - PreviousRunsAgain: after an apply failed, the previous config runs again while the file is restored (or the
   process has ended, which ends the save too).
 - No deadlock: every save in progress has a next step.

 Known gaps of the current design, which the checker must find (the config-save-gap configs):

 - The ETag check and the write are atomic only inside one process. The CLI can pass its check, the page then saves
   (or the reverse), and the second write replaces the first without having read it
   (config-save-gap-cli-during-save, NoSilentOverwrite). Their `.bak` and file writes cross too, so `.bak` need not
   hold what the last write replaced (config-save-gap-cli-bak, PreviousInBak).
 - The restore writes the previous text back without checking what the file holds now: a CLI edit saved while the
   page's config was being applied is overwritten, and the CLI was told it was saved
   (config-save-gap-cli-during-apply, NoSilentOverwrite).

 So the config that passes (config-save.cfg) has no CLI. With Cli = TRUE every other rule holds.

 Allowed, and a design question rather than a rule: when the process ends between the write and the restore (a
 power cut after the write, or the previous config failing to start again, which ends the process while the editor
 restores the file), the gateway starts from the file, which may hold the config that does not start. Its supervisor
 then retries that config until someone changes the file: `running` stays "down", which FileSaysWhatRuns allows.

 Not modelled:

 - keepsBackup: the first save over the empty config init wrote leaves no `.bak` (the model always backs up).
 - A failed write (full disk, read-only mount): the store removes its `.tmp` and reports it, and the message of a
   failed restore names `.bak`. The store's tests cover those.
 - A hand edit: a writer without an ETag check overwrites whatever is there by definition.
 - The schema check, editability and the page's own refusals: a refused candidate writes nothing.
 - The request's 25 s timeout: the save runs on in the gateway's scope and the request only returns early, so the
   model's page save is that fiber and the timeout is not a step.
 - The gateway's apply queue and its one loop, a second guard for OneApplyAtATime: the model keeps only the
   editor's permit, so the planted bug "no-permit" shows what that permit holds.
 - `.bak` is written as the file is (temporary file and rename); only the file's write is planted torn.

 Bug plants one defect; each must break its rule (check.sh):

 - "no-etag"         the store writes without comparing the ETag                       NoSilentOverwrite
 - "bak-after-file"  the new text is written before the previous one goes to .bak      PreviousInBak
 - "no-restore"      a failed apply leaves the new text in the file                    FileSaysWhatRuns
 - "no-temp"         the file is written in place, not through a temporary file        FileIsWhole
 - "no-permit"       page saves do not take the editor's permit                        OneApplyAtATime
 - "no-rollback"     a failed apply does not start the previous config again           PreviousRunsAgain
*)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Pages,            \* page saves (one browser each, or two from one), each writing its own text: the text is its name
    Cli,              \* whether a CLI run edits the file too
    CliWindow,        \* "any": the CLI's save starts at any time; "apply": only while a page save is being applied
    PreviousCanFail,  \* whether the previous config can fail to start again after a failed apply
    MaxCrashes,       \* power cuts
    Bug               \* "none", or the defect to plant

None == "none"
CliText == "cli"
Texts == Pages \cup {"init", CliText}

VARIABLES
    file,        \* the config file: a text, or "torn"
    bak,         \* <file>.bak: a text, or None
    running,     \* the config the gateway runs: a text, "down" (not running, its supervisor retries), or None
    bad,         \* the page texts whose config does not start (fixed per behaviour)
    bakMissed,   \* a save replaced a text in the file that .bak did not hold (history)
    pc,          \* each page save's step
    base,        \* the text each page read, whose ETag it sends
    cur,         \* the text the store read for each page save, which goes to .bak and is restored
    prev,        \* the config running before each page save's apply
    saving,      \* the page save holding the editor's permit, or None
    writing,     \* who holds the gateway's store permit: a page save, "restore" is the page's own, or None
    applying,    \* page saves being applied
    cliPc,       \* the CLI run's step
    cliBase,     \* the text the CLI read
    cliCur,      \* the text the CLI's store read, which goes to .bak
    acked,       \* texts whose writer was told they are saved (history)
    lost,        \* texts replaced in the file by a writer that had not read them (history)
    crashes

vars == <<file, bak, running, bad, bakMissed, pc, base, cur, prev, saving, writing, applying,
          cliPc, cliBase, cliCur, acked, lost, crashes>>

PageSteps == {"idle", "loaded", "save", "bak", "torn", "file", "apply", "applying", "restore", "dying", "dyingRestored",
              "done"}
\* Steps of a save that is under way: a power cut ends it.
InFlight == {"save", "bak", "torn", "file", "apply", "applying", "restore", "dying", "dyingRestored"}

Init ==
    /\ file = "init" /\ bak = None /\ running = "init"
    /\ bad \in SUBSET Pages
    /\ bakMissed = FALSE
    /\ pc = [p \in Pages |-> "idle"]
    /\ base = [p \in Pages |-> None] /\ cur = [p \in Pages |-> None] /\ prev = [p \in Pages |-> None]
    /\ saving = None /\ writing = None /\ applying = {}
    /\ cliPc = "idle" /\ cliBase = None /\ cliCur = None
    /\ acked = {} /\ lost = {} /\ crashes = 0

\* A writer that had read `known` replaces the file's text with `text`: a text it had not read is lost.
Overwrite(text, known) ==
    /\ file' = text
    /\ lost' = IF file # known /\ file \in Texts THEN lost \cup {file} ELSE lost

Up == running \notin {"down"}

---------------------------------------------------------------------------------------------------------------------
(* The status page: ConfigEditor.ts's saveAndApply, through ConfigStore.ts's save and restore. *)

\* The page reads the file and its ETag (GET /api/config/file).
Load(p) ==
    /\ pc[p] = "idle" /\ Up /\ file \in Texts
    /\ pc' = [pc EXCEPT ![p] = "loaded"]
    /\ base' = [base EXCEPT ![p] = file]
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, cur, prev, saving, writing, applying,
                   cliPc, cliBase, cliCur, acked, lost, crashes>>

\* The save request takes the editor's permit (saveAndApply), then the store's (save).
Save(p) ==
    /\ pc[p] = "loaded" /\ Up
    /\ Bug = "no-permit" \/ saving = None
    /\ writing = None
    /\ IF file # base[p] /\ Bug # "no-etag"
       THEN \* ConfigConflict: refused, nothing written, both permits back.
            /\ pc' = [pc EXCEPT ![p] = "done"]
            /\ UNCHANGED <<writing, cur, saving>>
       ELSE /\ writing' = p
            /\ cur' = [cur EXCEPT ![p] = file]
            /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "file" ELSE "bak"]
            /\ saving' = IF Bug = "no-permit" THEN saving ELSE p
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, base, prev, applying, cliPc, cliBase, cliCur,
                   acked, lost, crashes>>

\* replaceFile(`${path}.bak`, current.text).
WriteBak(p) ==
    /\ pc[p] = "bak"
    /\ bak' = cur[p]
    /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "apply" ELSE IF Bug = "no-temp" THEN "torn" ELSE "file"]
    /\ writing' = IF Bug = "bak-after-file" THEN None ELSE writing
    /\ UNCHANGED <<file, running, bad, bakMissed, base, cur, prev, saving, applying, cliPc, cliBase,
                   cliCur, acked, lost, crashes>>

\* Planted "no-temp": written in place, the file holds part of each text until the write ends.
WriteTorn(p) ==
    /\ pc[p] = "torn"
    /\ Overwrite("torn", base[p])
    /\ bakMissed' = (bakMissed \/ bak # file)
    /\ pc' = [pc EXCEPT ![p] = "file"]
    /\ UNCHANGED <<bak, running, bad, base, cur, prev, saving, writing, applying, cliPc, cliBase, cliCur,
                   acked, crashes>>

\* replaceFile(path, text): the temporary file renamed over the file, in one step.
WriteFile(p) ==
    /\ pc[p] = "file"
    /\ IF Bug = "no-temp"
       THEN file' = p /\ lost' = lost /\ bakMissed' = bakMissed
       ELSE Overwrite(p, base[p]) /\ bakMissed' = (bakMissed \/ bak # file)
    /\ pc' = [pc EXCEPT ![p] = IF Bug = "bak-after-file" THEN "bak" ELSE "apply"]
    /\ writing' = IF Bug = "bak-after-file" THEN writing ELSE None
    /\ UNCHANGED <<bak, running, bad, base, cur, prev, saving, applying, cliPc, cliBase, cliCur, acked, crashes>>

\* Gateway.ts's apply takes the saved config: the old one stops.
StartApply(p) ==
    /\ pc[p] = "apply"
    /\ applying' = applying \cup {p}
    /\ prev' = [prev EXCEPT ![p] = running]
    /\ pc' = [pc EXCEPT ![p] = "applying"]
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, base, cur, saving, writing, cliPc, cliBase, cliCur,
                   acked, lost, crashes>>

\* The new config starts: the page is told it is saved and applied.
Applied(p) ==
    /\ pc[p] = "applying" /\ p \notin bad
    /\ running' = p
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ acked' = acked \cup {p}
    /\ saving' = IF saving = p THEN None ELSE saving
    /\ UNCHANGED <<file, bak, bad, bakMissed, base, cur, prev, writing, cliPc, cliBase, cliCur, lost,
                   crashes>>

\* It does not start: the previous config starts again, then the editor restores the file.
ApplyFailed(p) ==
    /\ pc[p] = "applying" /\ p \in bad
    /\ running' = IF Bug = "no-rollback" THEN None ELSE prev[p]
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "restore"]
    /\ UNCHANGED <<file, bak, bad, bakMissed, base, cur, prev, saving, writing, cliPc, cliBase, cliCur,
                   acked, lost, crashes>>

(* The process ends (power cut, or Deferred.die when the previous config did not start again) and its supervisor
   starts it from the file: saves under way are gone with it; a page that only loaded keeps its ETag. *)
Reboot ==
    /\ running' = IF file \in bad \/ file = "torn" THEN "down" ELSE file
    /\ pc' = [p \in Pages |-> IF pc[p] \in InFlight THEN "done" ELSE pc[p]]
    /\ saving' = None /\ writing' = None /\ applying' = {}

(* The previous config does not start again either: Deferred.die ends the process, while the editor, told the apply
   failed, restores the file. Which comes first is a race: the restore may or may not land before the process ends. *)
PreviousFails(p) ==
    /\ PreviousCanFail
    /\ pc[p] = "applying" /\ p \in bad
    /\ running' = None
    /\ applying' = applying \ {p}
    /\ pc' = [pc EXCEPT ![p] = "dying"]
    /\ UNCHANGED <<file, bak, bad, bakMissed, base, cur, prev, saving, writing, cliPc, cliBase, cliCur, acked, lost,
                   crashes>>

DyingRestore(p) ==
    /\ pc[p] = "dying"
    /\ writing = None
    /\ Overwrite(cur[p], p)
    /\ pc' = [pc EXCEPT ![p] = "dyingRestored"]
    /\ UNCHANGED <<bak, running, bad, bakMissed, base, cur, prev, saving, writing, applying, cliPc, cliBase, cliCur,
                   acked, crashes>>

ProcessEnds(p) ==
    /\ pc[p] \in {"dying", "dyingRestored"}
    /\ Reboot
    /\ UNCHANGED <<file, bak, bad, bakMissed, base, cur, prev, cliPc, cliBase, cliCur, acked, lost, crashes>>

\* store.restore(saved.previous): the previous text written back, whatever the file holds now.
Restore(p) ==
    /\ pc[p] = "restore"
    /\ writing = None
    /\ IF Bug = "no-restore"
       THEN UNCHANGED <<file, lost>>
       ELSE Overwrite(cur[p], p)
    /\ pc' = [pc EXCEPT ![p] = "done"]
    /\ saving' = IF saving = p THEN None ELSE saving
    /\ UNCHANGED <<bak, running, bad, bakMissed, base, cur, prev, writing, applying, cliPc, cliBase, cliCur, acked,
                   crashes>>

---------------------------------------------------------------------------------------------------------------------
(* The CLI: ConfigFileEdit.ts's editConfigFile (and import, discover --save, config undo), in a process of its own. *)

CliRead ==
    /\ Cli /\ cliPc = "idle" /\ file \in Texts
    /\ cliBase' = file
    /\ cliPc' = "read"
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, pc, base, cur, prev, saving, writing, applying,
                   cliCur, acked, lost, crashes>>

\* Its store's save: the ETag check. Its permit is its own, so nothing here waits for the gateway's.
CliSave ==
    /\ cliPc = "read"
    /\ CliWindow = "any" \/ \E p \in Pages : pc[p] = "applying"
    /\ IF file # cliBase
       THEN cliPc' = "done" /\ cliCur' = cliCur
       ELSE cliPc' = "bak" /\ cliCur' = file
    /\ UNCHANGED <<file, bak, running, bad, bakMissed, pc, base, cur, prev, saving, writing, applying,
                   cliBase, acked, lost, crashes>>

CliWriteBak ==
    /\ cliPc = "bak"
    /\ bak' = cliCur
    /\ cliPc' = "file"
    /\ UNCHANGED <<file, running, bad, bakMissed, pc, base, cur, prev, saving, writing, applying, cliBase,
                   cliCur, acked, lost, crashes>>

\* The file written, and the CLI says so.
CliWriteFile ==
    /\ cliPc = "file"
    /\ Overwrite(CliText, cliBase)
    /\ bakMissed' = (bakMissed \/ bak # file)
    /\ cliPc' = "done"
    /\ acked' = acked \cup {CliText}
    /\ UNCHANGED <<bak, running, bad, pc, base, cur, prev, saving, writing, applying, cliBase, cliCur, crashes>>

---------------------------------------------------------------------------------------------------------------------
(* Faults and the supervisor. *)

\* A power cut at any step: the gateway starts again from the file, a CLI run is gone.
PowerCut ==
    /\ crashes < MaxCrashes
    /\ crashes' = crashes + 1
    /\ Reboot
    /\ cliPc' = IF cliPc \in {"read", "bak", "file"} THEN "done" ELSE cliPc
    /\ UNCHANGED <<file, bak, bad, bakMissed, base, cur, prev, cliBase, cliCur, acked, lost>>

\* A gateway that is down is started again by its supervisor, and runs once the file holds a config that starts.
Supervise ==
    /\ running = "down" /\ file \in Texts /\ file \notin bad
    /\ running' = file
    /\ UNCHANGED <<file, bak, bad, bakMissed, pc, base, cur, prev, saving, writing, applying, cliPc, cliBase, cliCur,
                   acked, lost, crashes>>

(* Every save has ended (a page that only loaded may wait while the gateway is down): the run may end here. Any other
   state with no next step is a deadlock. *)
Done ==
    /\ \A p \in Pages : pc[p] = "done" \/ (pc[p] \in {"idle", "loaded"} /\ ~Up)
    /\ ~Cli \/ cliPc = "done"
    /\ UNCHANGED vars

Next ==
    \/ CliRead \/ CliSave \/ CliWriteBak \/ CliWriteFile \/ PowerCut \/ Supervise \/ Done
    \/ \E p \in Pages : Load(p) \/ Save(p) \/ WriteBak(p) \/ WriteTorn(p) \/ WriteFile(p) \/ StartApply(p)
                       \/ Applied(p) \/ ApplyFailed(p) \/ PreviousFails(p) \/ DyingRestore(p) \/ ProcessEnds(p)
                       \/ Restore(p)

Spec == Init /\ [][Next]_vars

---------------------------------------------------------------------------------------------------------------------

TypeOK ==
    /\ file \in Texts \cup {"torn"}
    /\ bak \in Texts \cup {"torn", None}
    /\ running \in Texts \cup {"down", None}
    /\ bad \subseteq Pages
    /\ pc \in [Pages -> PageSteps]
    /\ saving \in Pages \cup {None} /\ writing \in Pages \cup {None}
    /\ applying \subseteq Pages
    /\ cliPc \in {"idle", "read", "bak", "file", "done"}
    /\ acked \subseteq Texts /\ lost \subseteq Texts
    /\ crashes \in 0..MaxCrashes

FileIsWhole == file # "torn"

NoSilentOverwrite == acked \cap lost = {}

\* Checked when the file is written: .bak holds the text the write replaces.
PreviousInBak == ~bakMissed

FileSaysWhatRuns ==
    (\A p \in Pages : pc[p] \notin InFlight) /\ file # CliText => running \in {file, "down"}

OneApplyAtATime == Cardinality(applying) <= 1

PreviousRunsAgain == \A p \in Pages : pc[p] = "restore" => running = prev[p]
====================================================================================
