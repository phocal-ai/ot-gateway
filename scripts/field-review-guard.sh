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
# - gh pr create --base dev ... (never another repository), gh pr list | view
# - .github/scripts/routine-problem.sh '<text>': a report of a broken task or environment
#
# A commit that stages a file under .github/, .claude/ or tools/rules/, or REVIEW.md,
# RULES.md, CLAUDE.md, AGENTS.md or size-budget.json, is refused: the rules that judge a
# change are changed by a person.
#
# Branch names, commit messages, the lines a commit adds and pull request text may not
# contain a name the run saw (a site, building, device or gateway in Grafana; in a session
# review also every name and address of the recording's key): they are in the file
# $FIELD_REVIEW_NAMES (and, for a session, $FIELD_REVIEW_KEY_NAMES, which the agent cannot
# write), one per line, and this hook refuses a branch, commit, push or pull request until
# one of them exists (R8.1, R8.2: the repository is public). A commit's files and added lines
# are checked too, and a commit whose staged diff cannot be read is refused.
#
# Arguments are plain words or single-quoted strings ('\'' for an apostrophe).
# scripts/test-field-review.sh tests it.
set -euo pipefail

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

reads=(
  "^git +(status|diff|log|show)$words *\$"
  "^${sandbox}pnpm +(check|format|lint|lint:fix|typecheck|test|rules)$words *\$"
  "^${sandbox}pnpm +--filter +$pkg +(test|typecheck)$words *\$"
  "^${sandbox}pnpm +--filter +$pkg +exec +vitest$words *\$"
  "^git +add$words *\$"
  "^gh +pr +(list|view)$words *\$"
  "^\\.github/scripts/routine-problem\\.sh$words *\$"
)
publishes=(
  "^git +switch +-c +$branch( +origin/dev)? *\$"
  "^git +commit( +-m +$word)+ *\$"
  "^git +push +-u +origin +$branch *\$"
  "^gh +pr +create$words *\$"
)

# git can write a file with --output, read outside the checkout with --no-index and run a
# program with --ext-diff or --textconv. The check runs on the words as git gets them,
# after quote removal, and on every prefix git accepts as an abbreviation.
if [[ $command =~ ^git ]] && ! [[ $command =~ ^git\ +commit ]]; then
  set -f
  for arg in ${command//\'/}; do
    case $arg in
      --ou* | --no-i* | --ext* | --tex* | -O* | -f | --force* | --no-verify)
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
  [[ $command =~ \ --base\ +dev(\ |$) ]] || deny "gh pr create needs --base dev."
  [[ $command =~ \ (-R|--repo)(\ |=) ]] && deny "gh pr create opens pull requests in this repository only; leave out --repo."
  [[ $command =~ \ (-w|--web|-F|--body-file)(\ |=|$) ]] && deny "Give the text with --title and --body '<text>'; no file, no browser."
fi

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
    lower=$(printf '%s' "$command" | tr '[:upper:]' '[:lower:]')
    # A commit also carries the files it adds or renames and the lines it adds: a test written from a recording must
    # not hold a name either. A diff that cannot be read is not passed.
    if [[ $command =~ ^git\ +commit ]]; then
      files=$(git -C "$cwd" diff --cached --name-status --no-color -M 2>/dev/null) ||
        deny "Could not read what this commit stages (git diff --cached failed)."
      while IFS= read -r -d '' path; do
        case $path in
          .github/* | .claude/* | tools/rules/* | REVIEW.md | RULES.md | CLAUDE.md | AGENTS.md | size-budget.json)
            deny "This commit changes $path. The rules that judge a change, and the scripts of the unattended runs, are changed by a person: unstage it, and say in the report what you would change and why."
            ;;
        esac
      done < <(git -C "$cwd" diff --cached --name-only --no-renames -z 2>/dev/null)
      diff=$(git -C "$cwd" diff --cached --no-color --no-ext-diff --no-textconv -U0 2>/dev/null) ||
        deny "Could not read what this commit stages (git diff --cached failed)."
      staged=$(printf '%s\n' "$diff" | grep -E '^\+' | grep -vE '^\+\+\+ ' || true)
      lower+=$'\n'$(printf '%s\n%s' "$files" "$staged" | tr '[:upper:]' '[:lower:]')
    fi
    for file in "$names" "$key_names"; do
      [ -n "$file" ] && [ -f "$file" ] || continue
      while IFS= read -r name || [ -n "$name" ]; do
        name=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
        [ "${#name}" -ge 3 ] || continue
        case $lower in
          *"$name"*) deny "This names something from a site (one of the names in $file), in the command, the files a commit adds or the lines it adds. Describe it by what the gateway did, and take test data from the shared copy; the repository is public." ;;
        esac
      done <"$file"
    done
    exit 0
  fi
done

deny "Not allowed in the field review. Run code through scripts/field-review-sandbox.sh with one of the commands in .claude/skills/field-review/SKILL.md, read files with the Read, Grep and Glob tools, and commit, push and open the pull request in the forms that section 8 gives."
