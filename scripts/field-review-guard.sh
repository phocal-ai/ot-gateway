#!/usr/bin/env bash
# PreToolUse hook (Bash) for the weekly field review (scripts/field-review.sh run,
# .claude/skills/field-review/SKILL.md). The agent reads log lines that devices on a site
# can partly write, so its shell is kept to what the skill needs:
#
# - code from the checkout only through scripts/field-review-sandbox.sh, with:
#     pnpm check | format | lint | lint:fix | typecheck | test | rules,
#     pnpm --filter @ot-gateway/<pkg> test | typecheck, pnpm --filter @ot-gateway/<pkg> exec vitest ...
# - read-only git: git status | diff | log | show (no --output, --no-index, --ext-diff,
#   --textconv, -O, no path outside the checkout)
# - git switch -c field-review/<topic> [origin/dev], git add <paths>, git commit -m '<text>' ...
# - git push -u origin field-review/<topic>: that one branch, nothing else (no refspec, no force)
# - gh pr create --base dev [--head field-review/<topic>] --title '<text>' --body '<text>',
#   gh pr list [--state, --limit, --base dev, --head field-review/<topic>], gh pr view [<n>] [--comments]
# - .github/scripts/routine-problem.sh '<text>': a report of a broken task or environment
#
# - git restore --staged <paths>: take a file out of a commit again
#
# A commit that stages a file under .github/, .claude/ or tools/rules/, or REVIEW.md,
# RULES.md, CLAUDE.md, AGENTS.md or size-budget.json, is refused: the rules that judge a
# change are changed by a person. tools/rules/test-sleeps.json may only lower its counts.
# The problem-report script runs only while the worktree's copy is this checkout's own.
#
# Branch names, commit messages, the lines a commit adds and pull request text may not
# contain a name the run saw (a site, building, device or gateway in Grafana; in a session
# review also every name and address of the recording's key): they are in the file
# $FIELD_REVIEW_NAMES (and, for a session, $FIELD_REVIEW_KEY_NAMES, which the agent cannot
# write), one per line, and this hook refuses a branch, commit, push or pull request until
# one of them exists (R8.1, R8.2: the repository is public). A commit's files and added lines
# are checked too, and a commit whose staged diff cannot be read is refused. A push and a pull
# request are checked for everything they publish: every commit since origin/dev, its files,
# message and added lines. None of it may hold the value of a token in this environment.
#
# Arguments are plain words or single-quoted strings ('\'' for an apostrophe).
# scripts/test-field-review.sh tests it.
set -euo pipefail

# A hook that runs out of time does not block the call, and neither does one that ends with another status than 2. So
# the check runs in a process group of its own, ends before the hook's 10 s, and blocks (exit 2) however it fails.
if [ "${1:-}" != --bounded ]; then
  # perl, as macOS has no timeout(1).
  perl -e '
    my $seconds = shift;
    my $pid = fork // exit 2;
    if (!$pid) { setpgrp(0, 0); exec @ARGV; exit 2 }
    $SIG{ALRM} = sub { kill "KILL", -$pid; print STDERR "field-review-guard: the check took too long: refused\n"; exit 2 };
    alarm $seconds;
    waitpid($pid, 0);
    exit($? == 0 ? 0 : 2);
  ' 8 bash "$0" --bounded || exit 2
  exit 0
fi

# The most text one commit, push or pull request is checked for, and one list of names.
max_bytes=2000000

deny() {
  jq -n --arg reason "$1" \
    '{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $reason } }'
  exit 0
}

# Exit 2 blocks the call, so unreadable input fails closed.
input=$(cat)
command=$(jq -r '.tool_input.command // ""' <<<"$input") || {
  echo "field-review-guard: could not read the hook input" >&2
  exit 2
}
cwd=$(jq -r '.cwd // ""' <<<"$input" 2>/dev/null || true)
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd=$PWD

[ "${#command}" -le 9000 ] || deny "Keep the command under 9,000 characters."

# A word is any mix of safe characters, single-quoted strings and \' (no $, `, ", ;, &,
# |, <, >, (, ), globs, ~ or #). ^ inside a word is for version ranges.
word="([A-Za-z0-9_.,:/=@%+^-]|'[^']*'|\\\\')+"
words="( +$word)*"
sandbox='scripts/field-review-sandbox\.sh +'
pkg='@ot-gateway/[a-z][a-z0-9-]*'
branch='field-review/[a-z0-9][a-z0-9-]*'
text="('[^']*'|\\\\')+"

reads=(
  "^git +(status|diff|log|show)$words *\$"
  "^${sandbox}pnpm +(check|format|lint|lint:fix|typecheck|test|rules)$words *\$"
  "^${sandbox}pnpm +--filter +$pkg +(test|typecheck)$words *\$"
  "^${sandbox}pnpm +--filter +$pkg +exec +vitest$words *\$"
  "^git +add$words *\$"
  "^gh +pr +list( +--state +(open|closed|merged|all)| +--limit +[0-9]+| +--base +dev| +--head +$branch)* *\$"
  "^gh +pr +view( +[0-9]+)?( +--comments)? *\$"
  "^git +restore +--staged$words *\$"
)
problem="^\\.github/scripts/routine-problem\\.sh$words *\$"

publishes=(
  "^git +switch +-c +$branch( +origin/dev)? *\$"
  "^git +commit( +-m +$word)+ *\$"
  "^git +push +-u +origin +$branch *\$"
  "^gh +pr +create( +--base +dev| +--head +$branch| +--title +$text| +--body +$text)+ *\$"
)

# git can write a file with --output, read outside the checkout with --no-index and run a
# program with --ext-diff or --textconv. The check runs on the words as git gets them,
# after quote removal, and on every prefix git accepts as an abbreviation.
if [[ $command =~ ^git ]] && ! [[ $command =~ ^git\ +commit ]]; then
  set -f
  for arg in ${command//\'/}; do
    case $arg in
      --ou* | --no-i* | --ext* | --tex* | -O* | -f | --force* | --no-verify | --pathspec-from*)
        deny "git $arg is not allowed here."
        ;;
      /* | .. | ../* | */.. | */../* | *=/*)
        deny "git $arg is not allowed: it names a path outside the checkout."
        ;;
    esac
  done
  set +f
fi

if [[ $command =~ ^gh\ +pr\ +create ]]; then
  # The options outside the quoted text: --base dev, --title and --body once each, --head at most once.
  options=" $(tr '\n' ' ' <<<"$command" | sed -E "s/(\\\\'|'[^']*')/ /g") "
  for option in --base --title --body --head; do
    count=$({ grep -oE -- " $option " <<<"$options" || true; } | wc -l)
    [ "$count" -eq 1 ] || { [ "$option" = --head ] && [ "$count" -eq 0 ]; } ||
      deny "gh pr create takes --base dev, --title '<text>' and --body '<text>' once each, and at most one --head field-review/<topic>."
  done
fi

# This one runs outside the sandbox, so only as the copy this guard's checkout holds: code
# run in the sandbox can write the worktree.
if [[ $command =~ $problem ]]; then
  cmp -s "$cwd/.github/scripts/routine-problem.sh" "$(dirname "$0")/../.github/scripts/routine-problem.sh" ||
    deny "The worktree's .github/scripts/routine-problem.sh is not the one this review started with; it does not run. Put what is broken in the report."
  exit 0
fi

# only_lowers_sleeps <before> <after>: tools/rules/test-sleeps.json ({ total, files }) at <after> (empty: the index) only
# lowers the counts it has at <before>.
only_lowers_sleeps() {
  local old new
  old=$(git -C "$cwd" show "$1:tools/rules/test-sleeps.json" 2>/dev/null) || return 1
  new=$(git -C "$cwd" show "$2:tools/rules/test-sleeps.json" 2>/dev/null) || return 1
  jq -en --argjson old "$old" --argjson new "$new" \
    '($new | type == "object") and ($new.total | type == "number") and $new.total <= $old.total and ($new.files | type == "object")
      and all($new.files | to_entries[]; (.value | type == "number") and .value >= 0 and .value <= ($old.files[.key] // 0))' >/dev/null 2>&1
}

# check_paths <before> <after> <diff arguments>: refuses a change to the rules that judge a change.
check_paths() {
  local before=$1 after=$2 path
  shift 2
  git -C "$cwd" diff --name-only --no-renames "$@" >/dev/null 2>&1 || deny "Could not read what this publishes (git diff failed)."
  while IFS= read -r -d '' path; do
    case $path in
      tools/rules/test-sleeps.json)
        only_lowers_sleeps "$before" "$after" ||
          deny "This raises a count in $path. A sleep a test must have is a person's decision: take it out (git restore --staged $path) and say why in the report."
        ;;
      .github/* | .claude/* | tools/rules/* | REVIEW.md | RULES.md | CLAUDE.md | AGENTS.md | size-budget.json)
        deny "This changes $path. The rules that judge a change, and the scripts of the unattended runs, are changed by a person: take it out of the commit (git restore --staged $path), and say in the report what you would change and why."
        ;;
    esac
  done < <(git -C "$cwd" diff --name-only --no-renames -z "$@" 2>/dev/null)
}

for pattern in "${reads[@]}"; do
  [[ $command =~ $pattern ]] && exit 0
done

for pattern in "${publishes[@]}"; do
  if [[ $command =~ $pattern ]]; then
    names=${FIELD_REVIEW_NAMES:-}
    # A session review's key names come from the recording, in a file the agent cannot write.
    key_names=${FIELD_REVIEW_KEY_NAMES:-}
    if [ -n "$key_names" ]; then
      [ -s "$key_names" ] || deny "The names of the recording's key are missing ($key_names): nothing is published."
    else
      [ -n "$names" ] && [ -s "$names" ] ||
        deny "List the site, building, device and gateway names this week's data showed in ${names:-the names file}, one per line (SKILL.md, section 1), before a commit, push or pull request."
    fi
    # What it publishes: the command itself, and
    # - for a commit, the files it adds or renames and the lines it adds (a test written from a recording must not hold a
    #   name either);
    # - for a push or a pull request, every commit since origin/dev: its message, its files and the lines it adds. The
    #   checks of a commit do not cover one that was made another way.
    # What cannot be read is not passed.
    published=$command
    if [[ $command =~ ^git\ +commit ]]; then
      check_paths HEAD "" --cached
      files=$(git -C "$cwd" diff --cached --name-status --no-color -M 2>/dev/null) &&
        diff=$(git -C "$cwd" diff --cached --no-color --no-ext-diff --no-textconv --text -U0 2>/dev/null | head -c "$((max_bytes + 1))") ||
        deny "Could not read what this commit stages (git diff --cached failed, or it is too large to check)."
      published+=$'\n'"$files"$'\n'"$(grep -E '^\+' <<<"$diff" || true)"
    elif [[ $command =~ ^(git\ +push|gh\ +pr) ]]; then
      head=HEAD
      if [[ $(tr '\n' ' ' <<<"$command" | sed -E "s/(\\\\'|'[^']*')/ /g") =~ \ ($branch)(\ |$) ]]; then head="refs/heads/${BASH_REMATCH[1]}"; fi
      base=$(git -C "$cwd" merge-base refs/remotes/origin/dev "$head" 2>/dev/null) ||
        deny "Could not read what this publishes: $head has no commit in common with origin/dev, or is no branch here."
      check_paths "$base" "$head" "$base" "$head"
      # -m: a merge's own changes too. --text: no .gitattributes hides a file as binary. A message has no + in front,
      # so everything but removed lines and git's own marks counts.
      log=$(git -C "$cwd" log -m -p -U0 --no-color --no-ext-diff --no-textconv --text --format=%B "$base..$head" 2>/dev/null | head -c "$((max_bytes + 1))") ||
        deny "Could not read the commits this publishes (git log failed, or they are too large to check)."
      published+=$'\n'"$(grep -vE '^(-|@@ |index [0-9a-f]+\.\.|(new|deleted) file mode |(old|new) mode )' <<<"$log" || true)"
    fi
    # A token's value is public the moment it is pushed. Values are compared, never shown.
    for variable in GRAFANA_MCP_READ_TOKEN GRAFANA_MCP_URL GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN ANTHROPIC_API_KEY CLAUDE_CODE_OAUTH_TOKEN \
      TURBO_TOKEN OTEL_EXPORTER_OTLP_HEADERS; do
      value=${!variable:-}
      [ "${#value}" -ge 8 ] || continue
      case $published in
        *"$value"*) deny "This holds the value of $variable. Nothing that holds a token is published." ;;
      esac
    done
    [ "${#published}" -le "$max_bytes" ] || deny "This is too large to check for names. Commit less at once."
    lower=$(tr '[:upper:]' '[:lower:]' <<<"$published")
    for file in "$names" "$key_names"; do
      [ -n "$file" ] && [ -f "$file" ] || continue
      [ "$(wc -c <"$file")" -le "$max_bytes" ] || deny "The list of names in $file is too long to check: nothing is published."
      # One pass for all of them, whatever their number.
      listed=$(tr '[:upper:]' '[:lower:]' <"$file" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | awk 'length($0) >= 3')
      [ -n "$listed" ] || continue
      found=0
      grep -qF -f <(printf '%s\n' "$listed") <<<"$lower" || found=$?
      case $found in
        0) deny "This names something from a site (one of the names in $file), in the command, or in the files, messages or added lines of a commit. Describe it by what the gateway did, and take test data from the shared copy; the repository is public." ;;
        1) ;;
        *) deny "The check for names failed: nothing is published." ;;
      esac
    done
    exit 0
  fi
done

deny "Not allowed in the field review. Run code through scripts/field-review-sandbox.sh with one of the commands in .claude/skills/field-review/SKILL.md, read files with the Read, Grep and Glob tools, and commit, push and open the pull request in the forms that section 8 gives."
