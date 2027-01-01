#!/bin/bash
# tickvana-wrapper.sh
# Small command line front end for the Tickvana REST API, made for AI agents:
# Markdown in, Markdown out, one line per ticket, nothing else on the screen.
#
# Usage:
#   tickvana-wrapper.sh list [all]                  open tickets (all: also the done ones)
#   tickvana-wrapper.sh find TEXT                   tickets with TEXT in title or description (done ones too)
#   tickvana-wrapper.sh show KEY                    one ticket with its comments
#   tickvana-wrapper.sh new TYPE TITLE [PRIORITY]   create; description on stdin
#   tickvana-wrapper.sh edit KEY                    replace the description with stdin
#   tickvana-wrapper.sh replace KEY OLD NEW         replace one text in the description
#   tickvana-wrapper.sh title KEY TITLE             change the title
#   tickvana-wrapper.sh priority KEY PRIORITY       change the priority
#   tickvana-wrapper.sh status KEY STATUS           todo, inprogress, inreview or done
#   tickvana-wrapper.sh comment KEY                 add a comment from stdin
#
#   TYPE       bug, task, story, epic
#   PRIORITY   highest, high, medium, low, lowest
#   Markdown   headings, lists, code blocks, **bold**, `code`, [link](url); nothing else
#
#   example: echo "Seen with **two** cards." | tickvana-wrapper.sh new bug "Slow start" high
#
# Flow of one run:
#   1. setup     log rotation, tools
#   2. command   one of the commands above
#
# Configuration: TICKVANA_URL, TICKVANA_PROJECT and TICKVANA_TOKEN (see CONFIG below).
#
# Log: LOG_FILE (changes and errors). Only errors are also printed, to stderr.
# The script exits 0 on success, 1 on any error.

# ---- CONFIG ------------------------------------------------------------------
# Set these in the environment, or write them here. The token is created under
# your account in Tickvana (API tokens); keep it out of version control.
TICKVANA_URL="${TICKVANA_URL:-http://localhost:3000/tickvana}" # Tickvana web UI (no / at the end)
PROJECT="${TICKVANA_PROJECT:-DEMO}"                            # project key: used by list, find and new
TOKEN="${TICKVANA_TOKEN:-}"                                    # API token


# ---- LOG CONFIG --------------------------------------------------------------
LOG_FILE="$HOME/.local/state/tickvana-wrapper/wrapper.log"
LOG_LEVEL="INFO" # DEBUG, INFO, WARN or ERROR: lower levels are not logged
LOG_MAX_MIB=1    # wrapper.log rotates above this size
LOG_KEEP=3       # keep this many wrapper.log.<n> generations


# ---- GLOBAL ------------------------------------------------------------------
BODY=""      # api_request: answer of the last request
HTTP_CODE="" # api_request: HTTP status of the last request (000 = no connection)
META=""      # load_meta: answer of /api/meta (names and ids of types, statuses, priorities)
# ------------------------------------------------------------------------------



# ==============================================================================
# LOGGING FUNCTIONS
# ==============================================================================
# log LEVEL TEXT: one line with a timestamp into wrapper.log; an ERROR also to stderr.
#   example: log INFO "created DEMO-2"
log() {
    local level=$1              # DEBUG, INFO, WARN or ERROR
    local log_text=$2           # the message
    local shown_levels          # the levels LOG_LEVEL lets through, e.g. "INFO WARN ERROR"
    local caller=${FUNCNAME[1]} # the function that called log ("main" = the RUN SCRIPT part)

    # which levels LOG_LEVEL shows
    if [ "$LOG_LEVEL" = DEBUG ]; then
        shown_levels="DEBUG INFO WARN ERROR"
    elif [ "$LOG_LEVEL" = INFO ]; then
        shown_levels="INFO WARN ERROR"
    elif [ "$LOG_LEVEL" = WARN ]; then
        shown_levels="WARN ERROR"
    elif [ "$LOG_LEVEL" = ERROR ]; then
        shown_levels="ERROR"
    fi

    # the caller of the script has to see errors
    if [ "$level" = ERROR ]; then
        echo "ERROR: $log_text" >&2
    fi

    # level not shown: write nothing
    if ! grep -qwF -- "$level" <<<"$shown_levels"; then
        return
    fi

    # called from a function: indent by 2, then "- " and its name
    if [ "$caller" != main ]; then
        log_text="  - $caller(): $log_text"
    fi

    printf '%s %s: %s\n' "$(date -Iseconds)" "$level" "$log_text" >>"$LOG_FILE"
}

# rotate_log: once wrapper.log is bigger than LOG_MAX_MIB it becomes wrapper.log.1,
# .1 becomes .2 and so on. At most LOG_KEEP old files are kept.
rotate_log() {
    local log_size_bytes # current size of wrapper.log
    local number         # counter for renaming .2 -> .3, .1 -> .2

    if [ ! -f "$LOG_FILE" ]; then
        return # no log yet
    fi

    log_size_bytes=$(stat -c %s "$LOG_FILE")
    if [ "$log_size_bytes" -le $(( LOG_MAX_MIB * 1024 * 1024 )) ]; then
        return # still small enough
    fi

    # rename one number up, then wrapper.log -> .1
    for (( number = LOG_KEEP - 1; number >= 1; number-- )); do
        if [ -f "$LOG_FILE.$number" ]; then
            mv "$LOG_FILE.$number" "$LOG_FILE.$(( number + 1 ))"
        fi
    done

    mv "$LOG_FILE" "$LOG_FILE.1"
}


# ==============================================================================
# HTTP FUNCTIONS
# ==============================================================================
# api_request METHOD PATH [JSON]: one request to the API. Sets BODY and HTTP_CODE.
# Ends the script on connection errors and HTTP errors (4xx/5xx): no command can go on then.
# Call it directly, never inside $( ): BODY and the exit would be lost.
#   example: api_request GET "/issues/DEMO-1"
api_request() {
    local method=$1     # GET, POST, PATCH
    local path=$2       # part behind /api, e.g. "/meta"
    local json=$3       # optional JSON to send
    local curl_output    # answer, plus the HTTP code as last line
    local curl_exit_code # 0 = success
    local options=(--silent --fail-with-body --max-time 20 --write-out $'\n%{http_code}' --request "$method" -H "Authorization: Bearer $TOKEN") # curl options for every request

    if [ -n "$json" ]; then
        options+=(-H 'Content-Type: application/json' --data-binary @-)
        curl_output=$(echo "$json" | curl "${options[@]}" "$TICKVANA_URL/api$path")
        curl_exit_code=$?
    else
        curl_output=$(curl "${options[@]}" "$TICKVANA_URL/api$path")
        curl_exit_code=$?
    fi

    # --write-out appends the HTTP code as an extra last line
    HTTP_CODE=$(echo "$curl_output" | tail -n1) # the last line
    BODY=$(echo "$curl_output" | sed '$d')      # all lines except the last

    if [ "$curl_exit_code" -ne 0 ]; then
        # an error answer looks like: {"error": {"code": "validation", "message": "..."}}
        # without a connection the HTTP code is 000 and there is no message
        log ERROR "$method $path failed (HTTP $HTTP_CODE) $(echo "$BODY" | jq -r '.error.message')"
        exit 1
    fi
}

# load_meta: fetches the names and ids of issue types, statuses and priorities into META.
load_meta() {
    # the answer looks like: {"issueTypes": [{"id": "..", "name": "Bug"}], "statuses": [..], "priorities": [..]}
    api_request GET "/meta"
    META=$BODY
}


# ==============================================================================
# HELPER FUNCTIONS
# ==============================================================================
# meta_id LIST NAME: prints the id of NAME in one list of META; case and spaces do not matter.
# Returns 1 if there is no such name.
#   example: type_id=$(meta_id issueTypes bug)
meta_id() {
    local list=$1 # issueTypes, statuses or priorities
    local name=$2 # e.g. "bug" or "inprogress"
    local id      # the id found

    # "In Progress" and "inprogress" both become "inprogress"
    id=$(echo "$META" | jq -r --arg list "$list" --arg name "$name" '
        def plain: ascii_downcase | gsub(" "; "");
        .[$list][] | select((.name | plain) == ($name | plain)) | .id')

    if [ -z "$id" ]; then
        return 1
    fi
    echo "$id"
}

# read_stdin: prints what is piped or redirected into the script, nothing otherwise.
read_stdin() {
    # only a pipe or a file: an agent's shell may leave stdin open without ever closing it, cat would wait forever
    if [ -p /dev/stdin ] || [ -f /dev/stdin ]; then
        cat
    fi
}


# ==============================================================================
# MARKDOWN FUNCTIONS
# ==============================================================================
# Tickvana stores text as a tree of nodes, not as Markdown:
#   {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "a", "marks": [{"type": "bold"}]}]}]}

# markdown_to_doc TEXT: prints the node tree for a Markdown text.
markdown_to_doc() {
    local markdown=$1 # the Markdown text

    echo "$markdown" | jq -R -s '
        # text nodes of one line: `code`, **bold** and [link](url), everything else plain
        def inline($marks):
            . as $text
            | [match("`([^`]+)`|\\*\\*(.+?)\\*\\*|\\[([^\\]]+)\\]\\(([^) ]+)\\)"; "g")] as $found
            | def node($value; $node_marks):
                  if $value == "" then empty
                  elif ($node_marks | length) == 0 then {type: "text", text: $value}
                  else {type: "text", text: $value, marks: $node_marks} end;
              reduce $found[] as $match ({position: 0, nodes: []};
                  .nodes += [node($text[.position:$match.offset]; $marks)]
                  | .nodes +=
                      (if $match.captures[0].string != null then [node($match.captures[0].string; [{type: "code"}])]
                       elif $match.captures[1].string != null then [$match.captures[1].string | inline($marks + [{type: "bold"}])] | flatten
                       else [node($match.captures[2].string; $marks + [{type: "link", attrs: {href: $match.captures[3].string}}])] end)
                  | .position = $match.offset + $match.length)
              | .nodes + [node($text[.position:]; $marks)];

        def paragraph: {type: "paragraph", content: inline([])};

        def is_item: test("^([-*]|[0-9]+\\.) ");
        def starts_block: . == "" or startswith("```") or test("^#{1,6} ") or is_item;

        # number of lines at the start of the array that match the condition
        def run_length(condition): (map(condition) | index(false)) // length;

        # lines -> block nodes
        def blocks:
            if length == 0 then []
            elif (.[0] | test("^\\s*$")) then .[1:] | blocks
            elif (.[0] | startswith("```")) then
                (.[0][3:]) as $language
                | .[1:] as $rest
                | (($rest | map(startswith("```")) | index(true)) // ($rest | length)) as $end
                | [{type: "codeBlock"}
                   + (if $language == "" then {} else {attrs: {language: $language}} end)
                   + (if $end == 0 then {} else {content: [{type: "text", text: ($rest[:$end] | join("\n"))}]} end)]
                  + ($rest[$end + 1:] | blocks)
            elif (.[0] | test("^#{1,6} ")) then
                (.[0] | capture("^(?<marks>#+) +(?<text>.*)$")) as $heading
                | [{type: "heading", attrs: {level: ($heading.marks | length)}, content: ($heading.text | inline([]))}]
                  + (.[1:] | blocks)
            elif (.[0] | is_item) then
                (.[0] | test("^[0-9]")) as $ordered
                # the list goes on as long as lines are items of the same kind or indented
                | run_length(test("^ {2,}") or (is_item and (test("^[0-9]") == $ordered))) as $end
                # every line without indent starts a new item; indented lines belong to the item above
                | (reduce .[:$end][] as $line ([];
                      if ($line | is_item) then . + [[$line | sub("^([-*]|[0-9]+\\.) +"; "")]]
                      else .[-1] += [$line | sub("^ {2,3}"; "")] end)) as $items
                | [{type: (if $ordered then "orderedList" else "bulletList" end),
                    content: [$items[] | {type: "listItem", content: blocks}]}]
                  + (.[$end:] | blocks)
            else
                ((.[1:] | run_length(starts_block | not)) + 1) as $end
                | [.[:$end] | map(sub("^ +"; "")) | join(" ") | paragraph] + (.[$end:] | blocks)
            end;

        {type: "doc", content: (rtrimstr("\n") | split("\n") | blocks)}'
}

# doc_to_markdown: reads a node tree from stdin, prints it as Markdown.
doc_to_markdown() {
    jq -r '
        def marked:
            . as $node
            | reduce ($node.marks // [])[] as $mark ($node.text;
                  if $mark.type == "code" then "`\(.)`"
                  # spaces have to stay outside the ** marks
                  elif $mark.type == "bold" then capture("^(?<before> *)(?<inner>.*?)(?<after> *)$") | "\(.before)**\(.inner)**\(.after)"
                  elif $mark.type == "italic" then "*\(.)*"
                  elif $mark.type == "link" then "[\(.)](\($mark.attrs.href))"
                  else . end);

        def inline: [.content[]? | if .type == "text" then marked elif .type == "hardBreak" then "\n" else inline end] | join("");

        def block:
            if .type == "paragraph" then inline
            elif .type == "heading" then ("#" * .attrs.level) + " " + inline
            elif .type == "codeBlock" then "```\(.attrs.language // "")\n\(inline)\n```"
            elif .type == "bulletList" then [.content[] | "- " + ([.content[] | block] | join("\n") | gsub("\n"; "\n  "))] | join("\n")
            elif .type == "orderedList" then [.content | to_entries[] | "\(.key + 1). " + ([.value.content[] | block] | join("\n") | gsub("\n"; "\n   "))] | join("\n")
            else [.content[]? | block] | join("\n") end;

        [.content[]? | block] | join("\n\n")'
}

# doc_is_plain: true if the node tree (stdin) has only what markdown_to_doc can write again.
doc_is_plain() {
    jq -e '
        ([.. | objects | .type? | strings]
         - ["doc", "paragraph", "text", "heading", "bulletList", "orderedList", "listItem", "codeBlock", "bold", "code", "link"])
        == []' >/dev/null
}


# ==============================================================================
# SETUP FUNCTIONS
# ==============================================================================
# setup: prepares a run before the command starts.
setup() {
    local required_tools="curl jq" # programs the script cannot run without
    local tool                     # one of them

    mkdir -p "$(dirname "$LOG_FILE")"
    rotate_log

    # check that every required tool is installed, stop if one is missing
    for tool in $required_tools; do
        if ! command -v "$tool" >/dev/null 2>&1; then
            log ERROR "$tool is missing, cannot run"
            exit 1
        fi
    done

    if [ -z "$TOKEN" ]; then
        log ERROR "TICKVANA_TOKEN is not set"
        exit 1
    fi
}


# ==============================================================================
# READ FUNCTIONS
# ==============================================================================
# list_issues [all] [TEXT]: one line per ticket of PROJECT.
#   all    "all" = also the done ones
#   TEXT   only tickets with TEXT in title or description (case does not matter)
list_issues() {
    local show_done=$1  # "all" or ""
    local search_text=$2 # text to look for, or ""
    local offset=0      # tickets already fetched
    local page_size=200 # the most the API gives at once
    local page_count    # tickets in this page

    load_meta

    while true; do
        # the answer is an array: [{"key": "DEMO-1", "fields": {"summary": "..", "type": id, "status": id, "priority": id, "description": {..}}}]
        api_request GET "/projects/$PROJECT/issues?limit=$page_size&offset=$offset"

        # prints e.g.: DEMO-1 bug medium todo | Web UI loads slowly
        echo "$BODY" | jq -r --argjson meta "$META" --arg show_done "$show_done" --arg search_text "$search_text" '
            def name($list; $id): first($meta[$list][] | select(.id == $id) | .name) // "-" | ascii_downcase | gsub(" "; "");
            def done($id): any($meta.statuses[]; .id == $id and .category == "done");
            .[]
            | select($show_done == "all" or (done(.fields.status) | not))
            | select($search_text == "" or
                     ([.fields.summary, (.fields.description | .. | objects | .text? // empty)] | join(" ") | ascii_downcase | contains($search_text | ascii_downcase)))
            | "\(.key) \(name("issueTypes"; .fields.type)) \(name("priorities"; .fields.priority)) \(name("statuses"; .fields.status)) | \(.fields.summary)"'

        page_count=$(echo "$BODY" | jq 'length')
        if [ "$page_count" -lt "$page_size" ]; then
            return
        fi
        offset=$(( offset + page_size ))
    done
}

# show_issue KEY: the ticket with description and comments.
show_issue() {
    local key=$1      # e.g. "DEMO-1"
    local description # the description as node tree
    local comment_count # number of comments
    local number      # counter over the comments

    load_meta

    api_request GET "/issues/$key"
    # first line e.g.: DEMO-1 bug medium todo | Web UI loads slowly
    echo "$BODY" | jq -r --argjson meta "$META" '
        def name($list; $id): first($meta[$list][] | select(.id == $id) | .name) // "-" | ascii_downcase | gsub(" "; "");
        "\(.key) \(name("issueTypes"; .fields.type)) \(name("priorities"; .fields.priority)) \(name("statuses"; .fields.status)) | \(.fields.summary)"'

    description=$(echo "$BODY" | jq '.fields.description')
    if [ "$description" != null ]; then
        echo
        echo "$description" | doc_to_markdown
    fi

    # the answer is an array: [{"id": "..", "createdAt": "2027-01-01T10:00:00.000Z", "body": {..}}]
    api_request GET "/issues/$key/comments"
    comment_count=$(echo "$BODY" | jq 'length')
    for (( number = 0; number < comment_count; number++ )); do
        echo
        # e.g.: --- comment 2027-01-01
        echo "$BODY" | jq -r --argjson number "$number" '"--- comment \(.[$number].createdAt[:10])"'
        echo "$BODY" | jq --argjson number "$number" '.[$number].body' | doc_to_markdown
    done
}


# ==============================================================================
# WRITE FUNCTIONS
# ==============================================================================
# create_issue TYPE TITLE [PRIORITY]: new ticket in PROJECT, description from stdin.
create_issue() {
    local type_name=$1     # e.g. "bug"
    local title=$2         # headline of the ticket
    local priority_name=$3 # e.g. "high", or "" for Tickvana's default
    local type_id          # id of the type
    local priority_id=""   # id of the priority
    local description      # Markdown from stdin
    local doc=null         # the description as node tree
    local json             # what is sent

    load_meta
    if ! type_id=$(meta_id issueTypes "$type_name"); then
        log ERROR "unknown type '$type_name' (bug, task, story, epic)"
        exit 1
    fi
    if [ -n "$priority_name" ]; then
        if ! priority_id=$(meta_id priorities "$priority_name"); then
            log ERROR "unknown priority '$priority_name' (highest, high, medium, low, lowest)"
            exit 1
        fi
    fi

    description=$(read_stdin)
    if [ -n "$description" ]; then
        doc=$(markdown_to_doc "$description")
    fi

    # description and priority are only sent when they are set
    json=$(jq -n --arg project "$PROJECT" --arg type "$type_id" --arg title "$title" --arg priority "$priority_id" --argjson doc "$doc" '
        {projectKey: $project, type: $type, fields: {summary: $title}}
        | if $doc != null then .fields.description = $doc else . end
        | if $priority != "" then .fields.priority = $priority else . end')

    api_request POST "/issues" "$json"
    log INFO "created $(echo "$BODY" | jq -r '.key')"
    echo "$BODY" | jq -r '"\(.key) created"'
}

# update_field KEY FIELD JSON_VALUE: changes one field of a ticket.
#   example: update_field "DEMO-1" summary '"New title"'
update_field() {
    local key=$1   # e.g. "DEMO-1"
    local field=$2 # summary, description or priority
    local value=$3 # the new value as JSON
    local json     # what is sent

    json=$(jq -n --arg field "$field" --argjson value "$value" '{fields: {($field): $value}}')

    api_request PATCH "/issues/$key" "$json"
    log INFO "changed $field of $key"
    echo "$key changed"
}

# edit_description KEY: the whole description becomes the Markdown from stdin.
edit_description() {
    local key=$1      # e.g. "DEMO-1"
    local description # Markdown from stdin

    description=$(read_stdin)
    # an empty pipe would delete the description without anybody noticing
    if [ -z "$description" ]; then
        log ERROR "nothing on stdin, $key not changed"
        exit 1
    fi

    update_field "$key" description "$(markdown_to_doc "$description")"
}

# replace_in_description KEY OLD NEW: replaces one text in the description (Markdown as "show" prints it).
replace_in_description() {
    local key=$1      # e.g. "DEMO-1"
    local old_text=$2 # must be in the description exactly once
    local new_text=$3 # what comes instead
    local doc         # the description as node tree
    local markdown    # the description as Markdown
    local hits        # how often OLD is in it

    api_request GET "/issues/$key"
    doc=$(echo "$BODY" | jq '.fields.description // {}')

    # tables, pictures and such from the web editor would be lost on the way back
    if ! echo "$doc" | doc_is_plain; then
        log ERROR "$key has formatting this script cannot write back, change it in the web UI"
        exit 1
    fi

    markdown=$(echo "$doc" | doc_to_markdown)
    # number of places: split at OLD and count the parts
    hits=$(jq -n --arg text "$markdown" --arg old "$old_text" '($text | split($old) | length) - 1')
    if [ "$hits" -ne 1 ]; then
        log ERROR "OLD text found $hits times in $key, it must be there exactly once"
        exit 1
    fi

    markdown=$(jq -n -r --arg text "$markdown" --arg old "$old_text" --arg new "$new_text" '$text | split($old) | join($new)')
    update_field "$key" description "$(markdown_to_doc "$markdown")"
}

# change_priority KEY PRIORITY: e.g. change_priority "DEMO-1" high
change_priority() {
    local key=$1           # e.g. "DEMO-1"
    local priority_name=$2 # e.g. "high"
    local priority_id      # id of the priority

    load_meta
    if ! priority_id=$(meta_id priorities "$priority_name"); then
        log ERROR "unknown priority '$priority_name' (highest, high, medium, low, lowest)"
        exit 1
    fi

    update_field "$key" priority "\"$priority_id\""
}

# change_status KEY STATUS: moves the ticket with the transition that leads to STATUS.
change_status() {
    local key=$1         # e.g. "DEMO-1"
    local status_name=$2 # todo, inprogress, inreview or done
    local status_id      # id of the status
    local transition_id  # the transition that leads there

    load_meta
    if ! status_id=$(meta_id statuses "$status_name"); then
        log ERROR "unknown status '$status_name' (todo, inprogress, inreview, done)"
        exit 1
    fi

    # the answer looks like: [{"id": "..", "name": "Done", "toStatusId": ".."}]
    api_request GET "/issues/$key/transitions"
    transition_id=$(echo "$BODY" | jq -r --arg status "$status_id" 'first(.[] | select(.toStatusId == $status) | .id) // empty')
    if [ -z "$transition_id" ]; then
        log ERROR "$key cannot go to '$status_name' from its current status (possible: $(echo "$BODY" | jq -r '[.[].name] | join(", ")'))"
        exit 1
    fi

    api_request POST "/issues/$key/transitions" "$(jq -n --arg id "$transition_id" '{transitionId: $id}')"
    log INFO "$key is now $status_name"
    echo "$key $status_name"
}

# add_comment KEY: adds the Markdown from stdin as a comment.
add_comment() {
    local key=$1 # e.g. "DEMO-1"
    local text   # Markdown from stdin
    local json   # what is sent

    text=$(read_stdin)
    if [ -z "$text" ]; then
        log ERROR "nothing on stdin, no comment added to $key"
        exit 1
    fi

    json=$(markdown_to_doc "$text" | jq '{body: .}')
    api_request POST "/issues/$key/comments" "$json"
    log INFO "commented $key"
    echo "$key commented"
}


# ==============================================================================
# RUN SCRIPT
# ==============================================================================
# prepare the run: rotate the log, check the required tools
setup

# the command and what belongs to it
case "$1" in
    list)     list_issues "$2" "" ;;
    find)     list_issues all "$2" ;;
    show)     show_issue "$2" ;;
    new)      create_issue "$2" "$3" "$4" ;;
    edit)     edit_description "$2" ;;
    replace)  replace_in_description "$2" "$3" "$4" ;;
    title)    update_field "$2" summary "$(jq -n --arg title "$3" '$title')" ;;
    priority) change_priority "$2" "$3" ;;
    status)   change_status "$2" "$3" ;;
    comment)  add_comment "$2" ;;
    # anything else: print the usage part of the header comment
    *)        sed -n '/^# Usage:/,/^# Flow of one run:/p' "$0" | sed '$d' ;;
esac
exit 0
