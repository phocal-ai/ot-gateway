#!/usr/bin/env bash
# The prompt of an unattended agent (health.yml, the routine-agent action): the routine's
# own prompt, then the run's time limit and how to report a broken task or environment,
# which every routine shares.
#
#   routine-prompt.sh .github/prompts/<routine>.md <minutes>
set -euo pipefail

prompt=$1 minutes=$2
[[ $minutes =~ ^[0-9]+$ ]] || {
  echo "routine-prompt: minutes is a number" >&2
  exit 2
}
cat "$prompt"
cat <<TEXT

## Time

You have $minutes minutes for this run. After each tool call you see how many are used. At $minutes minutes the run is stopped and nothing from it is published, so keep enough time to write your report. Use the time the task needs: finishing early earns nothing, and a report that says what is left undone is better than none.

## When the task or this environment looks broken

When something here gets in your way and the task does not cover it (a file the prompt names is missing, a command fails without saying why, a guard denies a command the prompt asks for, the prompt contradicts the repository or itself), run \`.github/scripts/routine-problem.sh '<what is broken, in one or two sentences>'\`, without an apostrophe inside the quotes. A person reads these reports after the run, posted on a public issue, so name the file or command and leave out secret values and file contents. Nobody answers during the run: carry on with the task where you can.
TEXT
