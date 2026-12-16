#!/usr/bin/env bash
# The GitHub CLI as the scheduled Health agent sees it (.github/workflows/health.yml,
# prompt in .github/prompts/health.md). The agent may run this script and not `gh`.
#
#   issue list    [--state open|closed|all] [--limit N] [--json FIELDS]
#   issue view    N
#   issue create  --title TITLE --body BODY
#   issue comment N --body BODY
#   issue close   N [--comment BODY]
#   label create  health [--color RRGGBB] [--description TEXT]
#   gateway key   ENVIRONMENT SITE BUILDING [DEVICE]
#
# Scope, so the job's reach follows from code rather than from the prompt:
# - Every issue it lists, views, comments on or closes carries the `health` label.
# - It shows only text written by github-actions[bot], the account the workflow
#   files issues as: issue titles and bodies by anyone else are replaced by a note,
#   and other comments are left out.
# - New issues always get the label, their body starts with a `<!-- health:<key> -->`
#   marker, and a run creates at most 5 (counted under $RUNNER_TEMP).
# - Text it writes must not contain the value of a credential or of the Grafana URL
#   from the job's environment. Values are compared, never printed.
# - Nor a site's, building's or device's name (R8.2: the repository is public). The
#   workflow lists the names from Grafana under $RUNNER_TEMP before the agent starts, and
#   `gateway key` turns names into a key (an HMAC under HEALTH_KEY_SECRET, or the Grafana
#   URL without that secret, so the same names give the same key on every run) and
#   remembers them too. Text that holds a known name as a word is refused, and a new
#   issue's marker is a budget key or a key this run made, never free text.
#
# Anything else exits 2 with a short message. scripts/test-health-gh.sh tests it.
set -euo pipefail

readonly label="health"
readonly max_creates=5
# How `gh --json` names the Actions bot (GITHUB_TOKEN writes): an issue author is
# `app/github-actions` with `is_bot: true`, a comment author is `github-actions`.
readonly jq_bot='
  def issue_by_bot: .author.login == "app/github-actions" and (.author.is_bot | . == null or . == true);
  def comment_by_bot: .author.login == "github-actions";'
readonly private_vars="CLAUDE_CODE_OAUTH_TOKEN GRAFANA_MCP_READ_TOKEN GRAFANA_MCP_URL GH_TOKEN HEALTH_KEY_SECRET"
# Words this script and the health prompt need themselves: a gateway or device named one of
# them is not checked, or no marker, key or report could be written.
readonly own_words=" gateway device health none quiet stale slow read_failed publish_failed budget series dpm logs traces overage "
readonly list_fields=" number title body state url createdAt updatedAt closedAt labels "
readonly hidden="(not shown: not written by github-actions[bot])"

refuse() {
  echo "health-gh: $*" >&2
  exit 2
}

usage() {
  refuse "allowed: issue list [--state S] [--limit N] [--json FIELDS] | issue view N |" \
    "issue create --title T --body B | issue comment N --body B | issue close N [--comment B] |" \
    "label create health [--color RRGGBB] [--description D] |" \
    "gateway key ENVIRONMENT SITE BUILDING [DEVICE]"
}

require_number() {
  local pattern='^[1-9][0-9]{0,9}$'
  [[ ${1:-} =~ $pattern ]] || refuse "expected an issue number, got '${1:-}'"
}

# Reads the value of the flag in $1 (`--name value` or `--name=value`) into
# $flag_value and the number of arguments it took into $flag_used.
read_flag() {
  case $1 in
    --*=*)
      flag_value=${1#*=}
      flag_used=1
      ;;
    *)
      [ $# -ge 2 ] || refuse "$1 needs a value"
      flag_value=$2
      flag_used=2
      ;;
  esac
}

# Text that is about to become public must not contain a credential or the Grafana
# URL (nor its host name).
require_public() {
  local text=$1 name value host
  for name in $private_vars; do
    value=${!name:-}
    [ -n "$value" ] || continue
    [[ $text != *"$value"* ]] || refuse "the text contains the value of \$$name; leave it out"
    if [ "$name" = GRAFANA_MCP_URL ]; then
      host=${value#*://}
      host=${host%%/*}
      host=${host##*@}
      host=${host%%:*}
      [ -z "$host" ] || [[ $text != *"$host"* ]] || refuse "the text contains the Grafana host name; leave it out"
    fi
  done
  require_no_names "$text"
}

# The site, building and device names this run knows (lower case, one per line): the
# workflow lists them from Grafana before the agent starts, and `gateway key` adds the
# ones it is given. Text for the public must hold none of them as a word of its own
# (`main` does not refuse "remaining"); the keys this script makes are taken out first,
# so a device called `dev` does not refuse its own key. Names under 3 characters, plain
# numbers and the words of the markers themselves (own_words) are not checked. The refusal does not say which name: its text
# is public too. routine-problem.sh and the workflow's report step use the same check
# (health-gh.sh names-check).
names_file() { echo "${HEALTH_NAMES:-${RUNNER_TEMP:?RUNNER_TEMP is not set}/health-gh-names}"; }

holds_name() {
  local text names name escaped
  names=$(names_file)
  [ -f "$names" ] || return 1
  text=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/(gw|dev)-[0-9a-f]{10}//g')
  while IFS= read -r name || [ -n "$name" ]; do
    [ "${#name}" -ge 3 ] && ! [[ $name =~ ^[0-9]+$ ]] && [[ $own_words != *" $name "* ]] || continue
    # Every character that means something in a regular expression, escaped.
    escaped=$(printf '%s' "$name" | sed -E 's/[][\\.^$*+?(){}|/]/\\&/g')
    if [[ $text =~ (^|[^a-z0-9])$escaped([^a-z0-9]|$) ]]; then return 0; fi
  done <"$names"
  return 1
}

require_no_names() {
  ! holds_name "$1" ||
    refuse "the text names a site, building or device; write its key from 'gateway key' instead (the repository is public)"
}

remember_name() {
  local name names
  names=$(names_file)
  name=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  [ -n "$name" ] || return 0
  grep -qxF -- "$name" "$names" 2>/dev/null || printf '%s\n' "$name" >>"$names"
}

# hmac TEXT: the first 10 hex digits of its HMAC-SHA256 under HEALTH_KEY_SECRET, or under
# the Grafana URL (without a trailing slash, so both spellings give one key) when the
# repository has no such secret.
hmac() {
  local secret=${HEALTH_KEY_SECRET:-}
  [ -n "$secret" ] || secret=${GRAFANA_MCP_URL%/}
  printf '%s' "$1" | openssl dgst -sha256 -hmac "$secret" -r | cut -c1-10
}

# gateway key ENVIRONMENT SITE BUILDING [DEVICE]: prints ENVIRONMENT/gw-<hex>[/dev-<hex>] and
# remembers the names for the check above. The environment is public: it is a kind of
# place (prod, field-test), not a place; a gateway without one is `none`. Four separate
# arguments, so a site can never be read as the environment.
gateway_key() {
  [ $# -eq 3 ] || [ $# -eq 4 ] || refuse "usage: gateway key ENVIRONMENT SITE BUILDING [DEVICE] (no environment label: none)"
  [ -n "${HEALTH_KEY_SECRET:-}" ] || [ -n "${GRAFANA_MCP_URL:-}" ] ||
    refuse "neither HEALTH_KEY_SECRET nor GRAFANA_MCP_URL is set; the keys are made with one of them"
  local environment=$1 site=$2 building=$3 device=${4:-} name key
  [[ $environment =~ ^[a-z0-9_.-]{1,40}$ ]] || refuse "the environment is lower-case letters, digits, '_', '.' and '-', or none"
  [ -n "$site" ] && [ -n "$building" ] || refuse "gateway key needs a site and a building"
  [ $# -eq 3 ] || [ -n "$device" ] || refuse "the device is empty; leave it out for the gateway's key"
  # Without RUNNER_TEMP (a person looking a key up), nothing is remembered.
  if [ -n "${RUNNER_TEMP:-}" ] || [ -n "${HEALTH_NAMES:-}" ]; then
    for name in "$site" "$building" "$device"; do remember_name "$name"; done
  fi
  # A NUL-free separator no label value holds keeps a/b + c apart from a + b/c.
  key="$environment/gw-$(hmac "$site"$'\x1f'"$building")"
  [ -z "$device" ] || key+="/dev-$(hmac "$site"$'\x1f'"$building"$'\x1f'"$device")"
  [ -z "${RUNNER_TEMP:-}" ] || printf '%s\n' "$key" >>"$RUNNER_TEMP/health-gh-keys"
  echo "$key"
}

# A new issue's marker is one of the budget keys, or a gateway key that `gateway key`
# printed in this run with one of the finding kinds: nothing else, so no marker carries a name.
require_known_key() {
  local marker=$1 key
  local budget='^<!-- health:budget:(series|dpm|logs|traces|overage) -->$'
  local gateway='^<!-- health:gateway:([a-z0-9_.-]+/gw-[0-9a-f]{10}):quiet -->$'
  local device='^<!-- health:gateway:([a-z0-9_.-]+/gw-[0-9a-f]{10}/dev-[0-9a-f]{10}):(stale|read_failed|publish_failed|slow) -->$'
  if [[ $marker =~ $budget ]]; then return 0; fi
  [[ $marker =~ $gateway ]] || [[ $marker =~ $device ]] ||
    refuse "the marker is <!-- health:budget:<series|dpm|logs|traces|overage> -->, <!-- health:gateway:<gateway key>:quiet --> or <!-- health:gateway:<device key>:<stale|read_failed|publish_failed|slow> -->"
  key=${BASH_REMATCH[1]}
  grep -qxF -- "$key" "${RUNNER_TEMP:?RUNNER_TEMP is not set}/health-gh-keys" 2>/dev/null ||
    refuse "the marker's key is not one 'gateway key' printed in this run; get it from there"
}

# names-check FILE: exit 1 when the file's text holds a known name (the workflow's report step).
names_check() {
  [ $# -eq 1 ] && [ -f "$1" ] || refuse "usage: names-check FILE"
  ! holds_name "$(cat "$1")"
}

has_label() {
  jq -e --arg label "$label" 'any(.labels[]?; .name == $label)' >/dev/null
}

require_health_issue() {
  local labels
  labels=$(gh issue view "$1" --json labels)
  has_label <<<"$labels" || refuse "issue #$1 does not carry the '$label' label"
}

# Takes the next of the $max_creates slots for this run. A slot is a file created
# with noclobber, so two calls at once cannot take the same one.
reserve_create() {
  local dir="${RUNNER_TEMP:?RUNNER_TEMP is not set}/health-gh-creates" slot
  mkdir -p "$dir"
  for slot in $(seq 1 "$max_creates"); do
    if (set -o noclobber && : >"$dir/$slot") 2>/dev/null; then
      return 0
    fi
  done
  refuse "this run already created $max_creates issues; list the rest in the report instead"
}

issue_list() {
  local state=open limit=30 fields="number,title" field
  local -a requested
  while [ $# -gt 0 ]; do
    case $1 in
      --label | --label=*)
        read_flag "$@"
        [ "$flag_value" = "$label" ] || refuse "issue list only lists '$label' issues"
        shift "$flag_used"
        ;;
      --state | --state=*)
        read_flag "$@"
        case $flag_value in
          open | closed | all) state=$flag_value ;;
          *) refuse "--state is open, closed or all" ;;
        esac
        shift "$flag_used"
        ;;
      --limit | --limit=*)
        read_flag "$@"
        [[ $flag_value =~ ^[1-9][0-9]{0,2}$ ]] || refuse "--limit is a number from 1 to 999"
        limit=$flag_value
        shift "$flag_used"
        ;;
      --json | --json=*)
        read_flag "$@"
        fields=$flag_value
        shift "$flag_used"
        ;;
      *) refuse "issue list does not take '$1'" ;;
    esac
  done
  local fields_pattern='^[a-zA-Z]+(,[a-zA-Z]+)*$'
  [[ $fields =~ $fields_pattern ]] || refuse "--json takes comma-separated field names:$list_fields"
  IFS=, read -r -a requested <<<"$fields"
  for field in "${requested[@]}"; do
    [[ $list_fields == *" $field "* ]] || refuse "--json fields are:$list_fields"
  done
  gh issue list --label "$label" --state "$state" --limit "$limit" --json "$fields,author" |
    jq "$jq_bot"' map(select(issue_by_bot) | del(.author))'
}

issue_view() {
  [ $# -eq 1 ] || refuse "usage: issue view N (comments are always included)"
  require_number "$1"
  local issue
  issue=$(gh issue view "$1" --json number,title,state,author,body,labels,comments)
  has_label <<<"$issue" || refuse "issue #$1 does not carry the '$label' label"
  jq --arg hidden "$hidden" "$jq_bot"'
    {
      number,
      state,
      title: (if issue_by_bot then .title else $hidden end),
      body: (if issue_by_bot then .body else $hidden end),
      comments: [.comments[]? | select(comment_by_bot) | { createdAt, body }]
    }' <<<"$issue"
}

issue_create() {
  local title="" body=""
  while [ $# -gt 0 ]; do
    case $1 in
      --title | --title=*)
        read_flag "$@"
        title=$flag_value
        shift "$flag_used"
        ;;
      --body | --body=*)
        read_flag "$@"
        body=$flag_value
        shift "$flag_used"
        ;;
      --label | --label=*)
        read_flag "$@"
        [ "$flag_value" = "$label" ] || refuse "issue create only adds the '$label' label"
        shift "$flag_used"
        ;;
      *) refuse "issue create takes only --title and --body, not '$1'" ;;
    esac
  done
  [ -n "$title" ] || refuse "issue create needs --title"
  [ -n "$body" ] || refuse "issue create needs --body"
  case ${body%%$'\n'*} in
    "<!-- health:"*) ;;
    *) refuse "the body's first line must be the <!-- health:<key> --> marker" ;;
  esac
  require_known_key "${body%%$'\n'*}"
  require_public "$title"
  require_public "$body"
  reserve_create
  gh issue create --title "$title" --body "$body" --label "$label"
}

issue_comment() {
  require_number "${1:-}"
  local number=$1 body=""
  shift
  while [ $# -gt 0 ]; do
    case $1 in
      --body | --body=*)
        read_flag "$@"
        body=$flag_value
        shift "$flag_used"
        ;;
      *) refuse "issue comment takes only --body, not '$1'" ;;
    esac
  done
  [ -n "$body" ] || refuse "issue comment needs --body"
  require_public "$body"
  require_health_issue "$number"
  gh issue comment "$number" --body "$body"
}

issue_close() {
  require_number "${1:-}"
  local number=$1 comment="" has_comment=0
  shift
  while [ $# -gt 0 ]; do
    case $1 in
      --comment | --comment=*)
        read_flag "$@"
        comment=$flag_value
        has_comment=1
        shift "$flag_used"
        ;;
      *) refuse "issue close takes only --comment, not '$1'" ;;
    esac
  done
  [ "$has_comment" = 0 ] || [ -n "$comment" ] || refuse "--comment needs text"
  [ "$has_comment" = 0 ] || require_public "$comment"
  require_health_issue "$number"
  if [ "$has_comment" = 1 ]; then
    gh issue close "$number" --comment "$comment"
  else
    gh issue close "$number"
  fi
}

label_create() {
  [ "${1:-}" = "$label" ] || refuse "label create only creates the '$label' label"
  shift
  local -a args=()
  while [ $# -gt 0 ]; do
    case $1 in
      --color | --color=*)
        read_flag "$@"
        [[ $flag_value =~ ^[0-9A-Fa-f]{6}$ ]] || refuse "--color is six hex digits, such as D93F0B"
        args+=(--color "$flag_value")
        shift "$flag_used"
        ;;
      --description | --description=*)
        read_flag "$@"
        require_public "$flag_value"
        args+=(--description "$flag_value")
        shift "$flag_used"
        ;;
      --force | -f) refuse "label create never overwrites a label (no --force)" ;;
      *) refuse "label create takes only --color and --description, not '$1'" ;;
    esac
  done
  gh label create "$label" ${args[@]+"${args[@]}"}
}

if [ "${1:-}" = names-check ]; then
  shift
  names_check "$@"
  exit
fi
[ $# -ge 2 ] || usage
command="$1 $2"
shift 2
case $command in
  "issue list") issue_list "$@" ;;
  "issue view") issue_view "$@" ;;
  "issue create") issue_create "$@" ;;
  "issue comment") issue_comment "$@" ;;
  "issue close") issue_close "$@" ;;
  "label create") label_create "$@" ;;
  "gateway key") gateway_key "$@" ;;
  *) usage ;;
esac
