# Field eval

How well `ot-gateway debug analyze` reads a recording of a field test, against what a person said about that recording. It measures the analysis (`apps/gateway/src/DebugAnalyze.ts`), so run it before and after changing that, and compare. A field-test session is where its cases come from: each session leaves a recording, and the person who was there knows what really happened.

A case is a folder: the shared copy of a `run --debug` recording (`recording/`, what `debug export` wrote, without the pcap) and `labels.json`, a person's verdict on it. `run.sh` runs the analysis on each case and compares its findings with the labels, by a script, never by a model.

| Number      | What it says                                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Recall      | Of what a person expected a finding for, or saw and found no finding for, the share the analysis found                       |
| Noise share | Of the warnings and problems the analysis gave, the share a person called noise: true, but it says nothing the others do not |
| No verdict  | Findings no label covers. The case needs a look: a new kind of finding, or a change in the analysis, gets a person's verdict |

A finding is matched by its `kind` (`requests-failed`, `cycles-failed`, `log`, …: `FindingKind` in `DebugAnalyze.ts`) and, when the label names one, its `subject` (the device, the peer and service, the log level and message), never by its wording, so rewording a finding changes no score. Findings of severity `info` are not counted.

## Run it

```bash
evals/field/run.sh                 # every case: the table, then each case
evals/field/run.sh --set train     # or held-out
evals/field/run.sh --json
evals/field/run.sh --check         # the public cases against baseline.json; CI runs this
evals/field/run.sh --write-baseline
```

It reads the public cases in `evals/field/cases/` and, when the folder is there, the private ones in `plans/field-cases/` (git-ignored; `FIELD_CASES_DIR` names another folder). `--check` and `--write-baseline` read the public ones only, so CI and a laptop with a building's cases agree. `--check` fails when recall is below the baseline or the noise share above it, when a set has fewer cases than the baseline, or when a public case has open verdicts or labels that cannot be read: a change to the analysis that finds less, or says more that a person called noise, does not merge unnoticed. A change that makes it better ends with `--write-baseline` in the same pull request.

## Train and held-out

A third of the cases is held out, by the checksum of the case's name: nobody picks which, and a case never moves. Try a change to the analysis on the train cases, where you may read every label; then look at held-out once. When train gets better and held-out does not, the change learned these recordings, not recordings: drop it. With few cases the held-out set is small or empty (a row of 0 cases in `run.sh`'s table); it fills as sessions come in.

## A case from a session

After a field-test session (`/field-test`, "After"), on the laptop with the recording:

```bash
ot-gateway debug export <recording>                                      # the shared copy, <recording>-shared
evals/field/new-case.sh <recording>-shared <name>                                # a building: plans/field-cases/<name>/, private
evals/field/new-case.sh <recording>-shared <name> --public --source simulator    # a simulated one: evals/field/cases/<name>/
```

The name says what the case shows (`router-drops-broadcasts`), never where it is from. A case is private unless `--public` says otherwise, and a building's stays so: its shared copy has the config's names and addresses replaced, but a note or a text value can still say whose building it is. It becomes public only when its owner agreed and someone has read every file of it, as a recording that becomes a test fixture does (`debug fixture`).

## Labels

`new-case.sh` writes `labels.json` with every finding under `todo`. The person who was on site gives each a verdict, and `run.sh` leaves the case out until `todo` is empty (`--check`, and so CI, refuses a public case that still has some):

```json
{
  "format": 1,
  "source": "building",
  "what": "What happened, in a sentence: what was done to the network, what a controller's display showed.",
  "expected": [
    { "kind": "cycles-failed", "subject": "device-2", "verdict": "site-action", "why": "its cable was pulled" }
  ],
  "noise": [{ "kind": "requests-resent", "why": "the retries to the device that was away" }],
  "missed": [{ "what": "the router restarted at 10:40 and no finding says so", "verdict": "site-action" }],
  "todo": []
}
```

- **expected:** a finding the analysis should give. `verdict` is `site-action` (something for the people on site) or `gateway-bug` (the gateway did something wrong with what the site gave it), the same sorting as the field review's. Leave `subject` out to match any finding of the kind; a label with a subject wins over one without. A finding may not be both expected and noise, and no label may be there twice: `run.sh` refuses such a case.
- **noise:** a finding that is true and tells the reader nothing new, or that points away from the cause.

Two calls that come up in every outage, decided once so each case labels them alike:

- Two log findings that restate one event (a device that "stopped answering" and its "device read failed"; a connection "lost" and its "connect failed") are both **expected** as long as they carry the only times of the outage. The analysis saying when it began and ended in one finding is written as a `missed` entry; when it does, the second line of each pair becomes noise.
- A warning that only follows from the outage and adds no time or cause the others lack ("health publish failed" while the broker is away) is **noise**.
- **missed:** something you saw, or needed to know, that no finding says. Each one counts against recall until the analysis has a finding for it, which then moves to `expected`.

A hard case is one a person can say why it is hard ("two devices share an instance number"), not one picked because today's analysis fails it: cases picked that way measure one version's blind spots.

## What is here now

Three cases recorded from the verify bench (`.claude/skills/verify/scripts/control.sh launch` with `VERIFY_GATEWAY_ARGS=--debug`, then `stop` and `start` of a part): nothing done, the devices away for 50 seconds, the broker away for 45. Their labels follow from what was done to the bench. They are a floor for the analysis, not a picture of a building; the cases that matter come from the sessions.

## The chaos loop

A person's cases are few. `chaos.sh` makes its own: it breaks the verify bench in ways a seed chooses (the devices away, the broker away, one after the other, for 30 to 60 seconds), records each round with `run --debug`, and labels the round from what it did, so nobody has to say what happened. Three rules, and a round that breaks one fails the run:

- a round where nothing was broken has no finding;
- every fault shows in the findings it must show in;
- nothing else is said: a finding that is neither expected nor known noise is new, and is either a bug the fault brought out or a line the analysis should not print.

```bash
evals/field/chaos.sh --rounds 5            # a new seed
evals/field/chaos.sh --seed 4711 --rounds 5 --keep /tmp/rounds   # the same rounds again, each kept as a case (a new or empty folder)
evals/field/chaos.sh --grade /tmp/rounds   # the rules on rounds kept before, after a change to the analysis
```

The `Soak` workflow runs it every night with a new seed. A failure names the seed, and its rounds are in the run's `chaos` artifact. When a fault is taught to the script (a new entry in `labels_of`), say what it must show as and what it is known to show as beside that; a known noise line there is a debt, and the place to pay it is `DebugAnalyze.ts`, after which the line leaves the list. A round that found a real bug becomes a public case with `new-case.sh --public --source simulator`, so the fix stays measured.
