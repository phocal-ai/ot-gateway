#!/usr/bin/env bash
# Model-checks every TLA+ model under test/tla with TLC and requires each config's verdict: the design passes, and
# each planted bug (a *-mutation-*.cfg) breaks the rule it names (RULES.md R9.7). CI runs it on every pull request.
#
#   test/tla/check.sh                      # every model
#   test/tla/check.sh --quick              # without the deep configs (minutes each): what a pull request runs
#   test/tla/check.sh outbox-mutation-floor-skips   # only the configs named
#
# Needs Java 11 or newer and tla2tools.jar: TLA2TOOLS_JAR, or ~/.local/share/tla/tla2tools.jar. Get it with
#   curl -fsSL -o ~/.local/share/tla/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
set -euo pipefail
cd "$(dirname "$0")"

jar=${TLA2TOOLS_JAR:-$HOME/.local/share/tla/tla2tools.jar}
[ -f "$jar" ] || { echo "tla2tools.jar not found at $jar (set TLA2TOOLS_JAR; see the header of $0)" >&2; exit 2; }
java -version > /dev/null 2>&1 || { echo "no Java runtime (Java 11 or newer)" >&2; exit 2; }
work=$(mktemp -d "${TMPDIR:-/tmp}/ot-gateway-tla.XXXXXX")
trap 'rm -rf "$work"' EXIT

# <folder> <spec> <config> <verdict>: "-" when the config must pass, "deadlock" when TLC must find one, else the
# invariant that must be violated. A mutation's config checks only TypeOK and the rule it must break, so the verdict
# does not depend on which of two broken rules a worker reports first. A known gap (a *-gap-*.cfg) is a fault the
# design does not handle yet: it must break its rule until the design changes, and then its verdict changes with it.
# "deep" after the verdict marks a config that --quick skips.
verdicts='
outbox Outbox outbox -
outbox Outbox outbox-deep - deep
outbox Outbox outbox-mutation-floor-skips NoSkip
outbox Outbox outbox-mutation-forget-stale DeliveredNotResent
outbox Outbox outbox-mutation-delete-on-send NoLoss
outbox Outbox outbox-mutation-overflow-in-flight OverflowSparesInFlight
outbox Outbox outbox-mutation-end-needs-all deadlock
upgrade Upgrade upgrade -
upgrade Upgrade upgrade-three -
upgrade Upgrade upgrade-mutation-restart-first RollbackFileFirst
upgrade Upgrade upgrade-mutation-no-on-interrupt NoUncheckedRelease
upgrade Upgrade upgrade-mutation-interrupt-no-restart FileNamesWhatRuns
upgrade Upgrade upgrade-mutation-no-values-wait EndsOldOrNew
upgrade Upgrade upgrade-mutation-write-before-check NothingChangedBeforeChecks
upgrade Upgrade upgrade-mutation-unguarded-write FileNamesWhatRuns
upgrade Upgrade upgrade-mutation-logs-can-fail NoUncheckedRelease
upgrade Upgrade upgrade-mutation-no-lock WritesOverOwn
upgrade Upgrade upgrade-mutation-no-recovery FileNamesWhatRuns
upgrade Upgrade upgrade-mutation-beat-only WritesOverOwn
upgrade Upgrade upgrade-mutation-lose-on-full FileNamesWhatRuns
upgrade Upgrade upgrade-mutation-forget-aside FileNamesWhatRuns
upgrade Upgrade upgrade-mutation-let-go NoUncheckedRelease
upgrade Upgrade upgrade-mutation-no-sync FileNamesWhatRuns
config-save ConfigSave config-save -
config-save ConfigSave config-save-mutation-no-etag NoSilentOverwrite
config-save ConfigSave config-save-mutation-no-lock NoSilentOverwrite
config-save ConfigSave config-save-mutation-blind-restore NoSilentOverwrite
config-save ConfigSave config-save-mutation-bak-after-file PreviousInBak
config-save ConfigSave config-save-mutation-bak-not-restored RolledBackKeepsBak
config-save ConfigSave config-save-mutation-no-restore FileSaysWhatRuns
config-save ConfigSave config-save-mutation-no-temp FileIsWhole
config-save ConfigSave config-save-mutation-no-permit OneApplyAtATime
config-save ConfigSave config-save-mutation-no-rollback PreviousRunsAgain
cov Cov cov -
cov Cov cov-moves -
cov Cov cov-moves-deep - deep
cov Cov cov-deep - deep
cov Cov cov-mutation-no-probe PolledOrPushed
cov Cov cov-mutation-live-without-heard BlindBounded
cov Cov cov-mutation-resync-keeps-heard BlindBounded
cov Cov cov-mutation-session-keeps-heard BlindBounded
cov Cov cov-mutation-refused-keeps-sub RefusedIsPolled
cov Cov cov-mutation-move-keeps-heard MovedNotLive
cov Cov cov-mutation-no-pushed-check NewestWins
cov Cov cov-mutation-no-push-drop NewestWins
cov Cov cov-mutation-stamp-on-handle PolledKept
cov Cov cov-mutation-stop-before-interrupt StopClears
cov Cov cov-mutation-move-keeps-sub BacksOff
config-save ConfigSave config-save-mutation-no-pending StartsAfterRestart
sc-hub ScHub sc-hub -
sc-hub ScHub sc-hub-mutation-no-heartbeat ClaimIsHeld
sc-hub ScHub sc-hub-mutation-no-disconnect OneHub
sc-hub ScHub sc-hub-mutation-stay-on-failover PrimaryPreferred
sc-hub ScHub sc-hub-mutation-no-flap-backoff Paced
history-checkpoint HistoryCheckpoint history-checkpoint -
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-copy-first WholeAfterPowerCut
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-truncate-first WholeAfterPowerCut
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-keep-old-wal WholeAfterPowerCut
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-forget WholeAfterPowerCut
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-trust-retry WholeAfterPowerCut
history-checkpoint HistoryCheckpoint history-checkpoint-mutation-trust-start WholeAfterPowerCut
invoke-id InvokeId invoke-id -
invoke-id InvokeId invoke-id-stray - deep
invoke-id InvokeId invoke-id-late -
invoke-id InvokeId invoke-id-gap-late-same-question NoMisdelivery
invoke-id InvokeId invoke-id-gap-duplicates-same-question NoMisdelivery
invoke-id InvokeId invoke-id-mutation-no-quarantine NoMisdelivery
invoke-id InvokeId invoke-id-mutation-rest-unanswered NoMisdelivery
invoke-id InvokeId invoke-id-mutation-no-check NoWrongAnswer
invoke-id InvokeId invoke-id-mutation-early-reuse NoMisdelivery
invoke-id InvokeId invoke-id-mutation-id-only NoMisdelivery
invoke-id InvokeId invoke-id-mutation-fresh-id NoMisdelivery
invoke-id InvokeId invoke-id-mutation-answer-twice OneAnswer
invoke-id InvokeId invoke-id-mutation-deadline-at-permit EndsByDeadline
invoke-id InvokeId invoke-id-mutation-keep-pending IdsReturned
foreign-device ForeignDevice foreign-device -
foreign-device ForeignDevice foreign-device-mutation-renew-at-expiry ClaimedIsHeld
foreign-device ForeignDevice foreign-device-mutation-wait-long ClaimedIsHeld
foreign-device ForeignDevice foreign-device-mutation-keep-claim RestartNoticed
router-turns RouterTurns router-turns -
router-turns RouterTurns router-turns-mutation-early-return AtMostMax
router-turns RouterTurns router-turns-mutation-silent-turn-kept OneSilentTurn
router-turns RouterTurns router-turns-mutation-one-queue SilentAside
router-turns RouterTurns router-turns-mutation-lost-on-interrupt TurnsReturned
router-turns RouterTurns router-turns-mutation-unsent-is-silent SilentWasAsked
router-turns RouterTurns router-turns-mutation-shrink-to-none TurnsLeft
'

quick=false
if [ "${1:-}" = --quick ]; then
  quick=true
  shift
fi

status=0
ran=0
while read -r folder spec config expect depth; do
  [ -n "$folder" ] || continue
  if [ "$quick" = true ] && [ "${depth:-}" = deep ]; then
    echo "skip $config (deep; runs on pushes to dev)"
    continue
  fi
  if [ "$#" -gt 0 ]; then
    case " $* " in *" $config "*) ;; *) continue ;; esac
  fi
  ran=$((ran + 1))
  log="$work/$config.log"
  started=$SECONDS
  # TLC exits non-zero when an invariant is violated; the log says which.
  (cd "$folder" && java -XX:+UseParallelGC -Xss4m "-Djava.io.tmpdir=$work" -cp "$jar" tlc2.TLC -workers auto \
    -cleanup -metadir "$work/$config.states" -config "$config.cfg" "$spec.tla") > "$log" 2>&1 || true
  took=$((SECONDS - started))
  if [ "$expect" = - ]; then
    if grep -q "Model checking completed. No error has been found." "$log"; then
      echo "ok   $config passes (${took}s, $(grep -o '[0-9,]* distinct states found' "$log" | tail -1))"
    else
      echo "FAIL $config must pass:"; tail -40 "$log"; status=1
    fi
  elif [ "$expect" = deadlock ] && grep -q "Error: Deadlock reached." "$log"; then
    echo "ok   $config deadlocks (${took}s)"
  elif grep -q "Invariant $expect is violated" "$log"; then
    echo "ok   $config breaks $expect (${took}s)"
  else
    echo "FAIL $config must break $expect:"; grep -E "Invariant .* is violated|No error|Error" "$log" | head -5; status=1
  fi
done <<< "$verdicts"

[ "$ran" -gt 0 ] || { echo "no config named $*" >&2; exit 1; }
exit "$status"
