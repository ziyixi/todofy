#!/bin/sh
# shellcheck disable=SC2016 # each case's single-quoted edit is a Perl substitution, so its $1 stays literal
# Proves that the lint and breaking rules catch what they are meant to (README.md, Rules): each case
# copies the module to a temporary directory, applies one edit to one .proto file (task_inbox.proto unless
# the case names another; the edit DELETE removes that file or directory instead), optionally replaces the copy's
# retired.json, and expects a verdict. "breaking" is what //proto:breaking runs against its base:
# tools/retired.py (the copy keeps its retired elements deleted; the base without them), then buf breaking (FILE)
# plus tools/profile_breaking.py (REQUIRED and presence, which the wire profile treats as wire, the value rules and
# closed enums of common/wire/v1, and the HTTP APIs' bindings, signatures, resources, OUTPUT_ONLY inputs and
# formats). Exit status 0 only when every verdict is the expected one. Bazel runs the cases in shards (shard_count in
# scripts/BUILD.bazel): a shard runs every TEST_TOTAL_SHARDS-th case from TEST_SHARD_INDEX, and the shards together
# run each case once.
set -eu
cd "$(dirname "$0")/.."
BUF=${PROTO_BUF:?run bazel test //proto:rules_selftest}
SHARDS=${TEST_TOTAL_SHARDS:-1} SHARD=${TEST_SHARD_INDEX:-0}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/proto-selftest.XXXXXX")
trap 'rm -rf "$WORK"' EXIT
INBOX=tasks/inbox/v1/task_inbox.proto
WATCH=watch/ui/v1/watch_ui_service.proto
OPS=ops/v1/ops.proto
REPORT=todofy/report/v1/report.proto
MAIL=mailhero/webhook/v1/mail_received.proto
failures=0 cases=0 ran=0
"$BUF" build --exclude-source-info -o "$WORK/base.json#format=json"

# case <name> <lint|breaking> <pass|fail> <perl substitution applied to the proto, or DELETE> [<file>] [<retired.json>]
case_() {
  cases=$((cases + 1))
  [ $(((cases - 1) % SHARDS)) -eq "$SHARD" ] || return 0
  ran=$((ran + 1))
  name=$1 kind=$2 want=$3 edit=$4 FILE=${5:-$INBOX}
  rm -rf "$WORK/m" && mkdir -p "$WORK/m" && cp buf.yaml buf.lock "$WORK/m/"
  if [ "$#" -ge 6 ]; then printf '%s\n' "$6" >"$WORK/m/retired.json"; else cp retired.json "$WORK/m/"; fi
  # Every package directory of the module (buf.yaml `excludes` are tooling, not module files).
  for dir in */; do
    case ${dir%/} in node_modules | python | scripts | test | testdata | tools | ts) ;; *) cp -R "${dir%/}" "$WORK/m/" ;; esac
  done
  if [ "$edit" = DELETE ]; then
    rm -r "${WORK:?}/m/$FILE"
  else
    perl -0pi -e "$edit" "$WORK/m/$FILE"
    if cmp -s "$FILE" "$WORK/m/$FILE"; then echo "SETUP ERROR  $name: the edit changed nothing"; failures=$((failures + 1)); return; fi
  fi
  if [ "$kind" = lint ]; then
    (cd "$WORK/m" && "$BUF" lint --error-format json >"$WORK/out" 2>&1) && got=pass || got=fail
  else
    got=pass
    (cd "$WORK/m" && "$BUF" build --exclude-source-info -o "$WORK/head.json#format=json") >"$WORK/out" 2>&1 || got=fail
    "${PROTO_PYTHON:?}" tools/retired.py "$WORK/m/retired.json" "$WORK/base.json" "$WORK/head.json" "$WORK/against.json" >>"$WORK/out" 2>&1 || got=fail
    (cd "$WORK/m" && "$BUF" breaking --error-format json --against "$WORK/against.json#format=json" >>"$WORK/out" 2>&1) || got=fail
    "${PROTO_PYTHON:?}" tools/profile_breaking.py "$WORK/against.json" "$WORK/head.json" --config buf.yaml >>"$WORK/out" 2>&1 || got=fail
  fi
  if [ "$got" = "$want" ]; then
    rules=$( (grep -o '"type":"[A-Z_]*"' "$WORK/out" | cut -d'"' -f4; grep -o '^\(PROFILE\|RETIRED\)_[A-Z_]*' "$WORK/out") | sort -u | tr '\n' ' ')
    printf 'ok    %-9s %-4s %s %s\n' "$kind" "$got" "$name" "$rules"
  else
    printf 'FAIL  %-9s got %s, want %s: %s\n' "$kind" "$got" "$want" "$name"; sed 's/^/      /' "$WORK/out"
    failures=$((failures + 1))
  fi
}

case_ "renumber a field (replayed 3 -> 11)" breaking fail 's/bool replayed = 3/bool replayed = 11/'
case_ "remove a field (InboxSubtask.description)" breaking fail 's/  \/\/ At most 16,000 UTF-16 code units.\n  string description = 2 \[\(google.api.field_behavior\) = OPTIONAL\];\n//'
case_ "remove a field but reserve its number and name" breaking fail 's/  \/\/ At most 16,000 UTF-16 code units.\n  string description = 2 \[\(google.api.field_behavior\) = OPTIONAL\];\n/  reserved 2;\n  reserved "description";\n/'
case_ "rename a field (CreateInboxTaskResponse.task_id -> id)" breaking fail 's/(The task.s ID.\n  string) task_id/$1 id/'
case_ "rename an enum value (DAILY_LIMIT -> DAILY_QUOTA)" breaking fail 's/ERROR_CODE_DAILY_LIMIT = 2/ERROR_CODE_DAILY_QUOTA = 2/'
case_ "change a field type (replayed bool -> int32)" breaking fail 's/bool replayed = 3/int32 replayed = 3/'
case_ "add an enum value (ERROR_CODE_QUOTA_EXHAUSTED = 4)" breaking pass 's/(  ERROR_CODE_UNAVAILABLE = 3;\n)/$1  \/\/ A quota ran out.\n  ERROR_CODE_QUOTA_EXHAUSTED = 4;\n/'
case_ "add an optional field (CreateInboxTaskResponse.hint_code = 4)" breaking pass 's/(bool replayed = 3 \[\(google.api.field_behavior\) = REQUIRED\];\n)/$1  \/\/ An optional hint code.\n  optional string hint_code = 4;\n/'
# The wire profile's own rules (tools/profile_breaking.py): buf alone passes the first four.
case_ "drop REQUIRED from GuardState.until (null would be omitted)" breaking fail 's/(optional string until = 3 \[\n    )\(google.api.field_behavior\) = REQUIRED,\n    /$1/' "$OPS"
case_ "drop REQUIRED from GuardState.level" breaking fail 's/(GuardLevel level = 1 \[\n    )\(google.api.field_behavior\) = REQUIRED,\n    /$1/' "$OPS"
case_ "add REQUIRED to InboxSubtask.description (older requests omit it)" breaking fail 's/(At most 16,000 UTF-16 code units.\n  string description = 2 \[\(google.api.field_behavior\) = )OPTIONAL/$1REQUIRED/'
case_ "add a REQUIRED field to an existing message" breaking fail 's/(bool replayed = 3 \[\(google.api.field_behavior\) = REQUIRED\];\n)/$1  \/\/ A required hint code.\n  string hint_code = 4 [(google.api.field_behavior) = REQUIRED];\n/'
case_ "drop optional from GuardState.set_at (empty instead of null)" breaking fail 's/optional string set_at = 4 \[/string set_at = 4 [/' "$OPS"
# The HTTP APIs (tools/profile_breaking.py): buf alone passes every one of these, though old clients break.
case_ "move GetWatch to another path (/api/v1 -> /api/v2)" breaking fail 's{get: "/api/v1/\{name=watches/\*\}"\}}{get: "/api/v2/{name=watches/*}"\}}' "$WATCH"
case_ "rename a custom verb (:pause -> :hold)" breaking fail 's/\}:pause"/}:hold"/' "$WATCH"
case_ "change a verb (UpdateWatch PATCH -> PUT)" breaking fail 's/patch: "\/api\/v1\/\{watch.name=watches\/\*\}"/put: "\/api\/v1\/{watch.name=watches\/*}"/' "$WATCH"
case_ "change a body (CreateWatch watch -> *)" breaking fail 's/body: "watch"/body: "*"/' "$WATCH"
case_ "drop the HTTP binding of an rpc (GetServiceStatus)" breaking fail 's/    option \(google.api.http\) = \{get: "\/api\/v1\/\{name=serviceStatus\}"\};\n//' "$WATCH"
case_ "add an additional binding (GetWatch at /api/v1/w/*)" breaking pass 's{get: "/api/v1/\{name=watches/\*\}"\}}{\n      get: "/api/v1/{name=watches/*}"\n      additional_bindings: {get: "/api/v1/w/{name=watches/*}"}\n    \}}' "$WATCH"
case_ "move the old path to an additional binding (GetWatch /api/v2, /api/v1 kept)" breaking pass 's{get: "/api/v1/\{name=watches/\*\}"\}}{\n      get: "/api/v2/{name=watches/*}"\n      additional_bindings: {get: "/api/v1/{name=watches/*}"}\n    \}}' "$WATCH"
case_ "change a method_signature (GetWatch name -> name,etag)" breaking fail 's/(rpc GetWatch\(GetWatchRequest\) returns \(Watch\) \{\n[^\n]*\n    option \(google.api.method_signature\) = )"name"/$1"name,etag"/' "$WATCH"
case_ "change a resource pattern (watches/{watch} -> monitors/{watch})" breaking fail 's/pattern: "watches\/\{watch\}"/pattern: "monitors\/{watch}"/' watch/ui/v1/watch.proto
case_ "change a resource type (Watch -> Monitor)" breaking fail 's/type: "watch.ziyixi.science\/Watch"/type: "watch.ziyixi.science\/Monitor"/' watch/ui/v1/watch.proto
case_ "make an input field OUTPUT_ONLY (CheckWatchRequest.request_id)" breaking fail 's/(string request_id = 2 \[\n    \(google.api.field_info\).format = UUID4,\n    \(google.api.field_behavior\) = )OPTIONAL(\n  \];\n\}\n\n\/\/ Input of PreviewWatch)/$1OUTPUT_ONLY$2/' "$WATCH"
case_ "add a format to an existing field (ListWatchesRequest.page_token UUID4)" breaking fail 's/string page_token = 2 \[\(google.api.field_behavior\) = OPTIONAL\];/string page_token = 2 [\n    (google.api.field_info).format = UUID4,\n    (google.api.field_behavior) = OPTIONAL\n  ];/' "$WATCH"
# The wire options of common/wire/v1 (tools/profile_breaking.py): buf passes both, though the bytes or the calls change.
case_ "drop keep_order from OpsStatus.counters (every producer's counters would be reordered)" breaking fail 's/(key_format: "Code"\n      max_items: 32\n)      keep_order: true\n/$1/' "$OPS"
case_ "take canaryDelivery's request as one object (drop positional)" breaking fail 's/(rpc CanaryDelivery\(CanaryDeliveryRequest\) returns \(.ops.v1.CanaryDelivery\) \{\n)    option \(common.wire.v1.method\).positional = true;\n  \}/$1  }/' "$OPS"
# The value rules and closed enums of common/wire/v1 (tools/profile_breaking.py): both codecs check them on every read.
# An output's rule may not change either way (older and newer readers check older and newer writers):
case_ "widen Code to 64 characters (older dashboards refuse a newer app's longer code)" breaking fail 's/\[a-z\]\[a-z0-9_\]\{0,47\}/[a-z][a-z0-9_]{0,63}/' "$OPS"
case_ "narrow Code to 30 characters (a newer dashboard refuses an older app's code)" breaking fail 's/\[a-z\]\[a-z0-9_\]\{0,47\}/[a-z][a-z0-9_]{0,29}/' "$OPS"
case_ "lower OpsStatus.counters max_items 32 -> 16" breaking fail 's/max_items: 32/max_items: 16/' "$OPS"
case_ "change OpsStatus.version's closed allowed value (every older reader refuses it)" breaking fail 's/\(common.wire.v1.field\).allowed = "ops-v1"/(common.wire.v1.field).allowed = "ops-v2"/' "$OPS"
case_ "add a code to CanaryResult.waiting_code's open list (next)" breaking pass 's/(      "retry_wait"\n)(    \]\n    open: true)/      "retry_wait",\n      "next"\n$2/' "$OPS"
case_ "close CanaryResult.waiting_code (drop open)" breaking fail 's/(      "retry_wait"\n    \]\n)    open: true\n/$1/' "$OPS"
case_ "drop CanaryResult.waiting_code's open list (every code it listed is a Code)" breaking pass 's/(    format: "Code"\n)    allowed: \[\n[^\]]*\]\n    open: true\n(    cases: \{\n      when: "processing")/$1$2/' "$OPS"
case_ "close StartCanaryResult.reason (drop open)" breaking fail 's/(    format: "Code"\n)    open: true\n(    cases: \{\n      when: "paused")/$1$2/' "$OPS"
case_ "drop non_null from CanaryDelivery.state (a newer producer may write null)" breaking fail 's/(  State state = 1 \[\n    \(google.api.field_behavior\) = REQUIRED),\n    \(common.wire.v1.field\).non_null = true\n/$1\n/' "$OPS"
case_ "add a code to an open list (StartCanaryResult paused: consumer_paused)" breaking pass 's/          "endpoint_blocked"\n/          "endpoint_blocked",\n          "consumer_paused"\n/' "$OPS"
# An input's rule may loosen (the apps deploy before the dashboard), never tighten:
case_ "raise CreateInboxTaskRequest.subtasks max_items 30 -> 40 (an input accepts more)" breaking pass 's/\(common.wire.v1.field\).max_items = 30/(common.wire.v1.field).max_items = 40/'
case_ "lower CreateInboxTaskRequest.subtasks max_items 30 -> 10 (an input refuses older requests)" breaking fail 's/\(common.wire.v1.field\).max_items = 30/(common.wire.v1.field).max_items = 10/'
case_ "drop StartCanaryInput.run_id's format (an input accepts more)" breaking pass 's/(string run_id = 1 \[\n    \(google.api.field_behavior\) = REQUIRED),\n    \(common.wire.v1.field\).format = "RunId"\n/$1\n/' "$OPS"
case_ "give StartCanaryInput.run_id an allowed list (an input refuses older run IDs)" breaking fail 's/\(common.wire.v1.field\).format = "RunId"/(common.wire.v1.field) = {\n      format: "RunId"\n      allowed: "canary-1"\n    }/' "$OPS"
# A closed enum's values are fixed for the major version; buf (FILE) allows the new value.
case_ "add HEALTH_PARTIAL to the closed Health" breaking fail 's/(  HEALTH_DOWN = 3;\n)/$1  \/\/ Partly down.\n  HEALTH_PARTIAL = 4;\n/' "$OPS"
case_ "open the closed Health (drop closed)" breaking fail 's/(enum Health \{\n)  option \(common.wire.v1.closed\) = true;\n\n/$1/' "$OPS"
# Todofy's reports (todofy/report/v1, no service: every message is an output both ways): a case's empty list, a text
# format and the closed status are wire like any rule of an output.
case_ "let an empty window's recommendation carry tasks (drop its case's empty)" breaking fail 's/        rules: \{empty: true\}\n//' "$REPORT"
case_ "widen a task's title to 300 characters (the newsletter's own limit is higher)" breaking fail 's/max_length: 200/max_length: 300/' "$REPORT"
case_ "add REPORT_STATUS_PARTIAL to the closed ReportStatus" breaking fail 's/(  REPORT_STATUS_STALE = 4;\n)/$1  \/\/ Part of a report.\n  REPORT_STATUS_PARTIAL = 5;\n/' "$REPORT"
# mail.received.v1 (no service: every message is an output both ways): the relations between fields and a list written
# when empty are wire like any rule; a consumer's new optional field is not.
case_ "stop writing an empty warnings list (frozen bytes and payload hashes change)" breaking fail 's/repeated string warnings = 12 \[\(common.wire.v1.field\).write_empty = true\];/repeated string warnings = 12;/' "$MAIL"
case_ "drop original_text_bytes' present_when (a consumer would take a truncated text without its size)" breaking fail 's/    minimum: 0\n    present_when: "text_truncated"\n/    minimum: 0\n/' "$MAIL"
case_ "drop Mail's any_match (a blank subject and text would pass)" breaking fail 's/  option \(common.wire.v1.message\) = \{\n    any_match: \{\n      fields: \[\n        "subject",\n        "text"\n      \]\n      format: "Visible"\n    \}\n  \};\n\n//' "$MAIL"
case_ "add STORAGE_STATUS_EXPIRED to the closed StorageStatus (Todofy refuses it)" breaking fail 's/(  STORAGE_STATUS_OMITTED = 2;\n)/$1  \/\/ Expired.\n  STORAGE_STATUS_EXPIRED = 3;\n/' "$MAIL"
case_ "add an optional field to Mail (consumers skip what they do not know)" breaking pass 's/(  repeated Attachment attachments = 15 \[)/  \/\/ A newer flag.\n  optional bool newer_flag = 16;\n$1/' "$MAIL"
case_ "change a binding of the test fixtures (prototest is ignored, as by buf)" breaking pass 's/\{get: "\/v1\/\{parent=shelves\/\*\}\/books"\}/{get: "\/v2\/{parent=shelves\/*}\/books"}/' prototest/v1/prototest.proto
# Retiring an element (tools/retired.py, retired.json): a deletion breaks unless the copy's retired.json lists it, and
# the listed element must stay deleted (an enum value or a field with its number and name reserved; a message with every
# rpc and field that uses it). Nothing else is excused.
RETIRE_WATCH_UI='{"packages": [{"path": "watch/ui/v1/", "package": "watch.ui.v1"}]}'
RETIRE_INBOX_UNAVAILABLE='{"enum_values": [{"enum": "tasks.inbox.v1.ErrorCode", "name": "ERROR_CODE_UNAVAILABLE", "number": 3}]}'
RETIRE_WATCH_GUARD='{"allowed_values": [{"field": "dashboard.ui.v1.OverrideGuardRequest.app", "value": "watch"}]}'
GUARD=dashboard/ui/v1/dashboard_ui_service.proto
case_ "delete a whole package (watch/ui/v1)" breaking fail DELETE watch/ui/v1
case_ "delete a whole package that retired.json lists" breaking pass DELETE watch/ui/v1 "$RETIRE_WATCH_UI"
case_ "list a package as retired but keep it" breaking fail 's/(\/\/ Input of GetWatch\.)/$1 Kept./' "$WATCH" "$RETIRE_WATCH_UI"
case_ "delete a package that retired.json does not list (links/ui/v1)" breaking fail DELETE links/ui/v1 '{"packages": [{"path": "gone/ui/v1/", "package": "gone.ui.v1"}]}'
case_ "remove a listed enum value (ERROR_CODE_UNAVAILABLE) and reserve its number and name" breaking pass 's/(enum ErrorCode \{\n)/$1  reserved 3;\n  reserved "ERROR_CODE_UNAVAILABLE";\n/; s/  \/\/ Tasks[^\n]*\n  ERROR_CODE_UNAVAILABLE = 3;\n//' "$INBOX" "$RETIRE_INBOX_UNAVAILABLE"
case_ "remove a listed enum value without reserving it" breaking fail 's/  \/\/ Tasks[^\n]*\n  ERROR_CODE_UNAVAILABLE = 3;\n//' "$INBOX" "$RETIRE_INBOX_UNAVAILABLE"
case_ "reuse a listed enum value's number (ERROR_CODE_UNAVAILABLE = 3 -> ERROR_CODE_NEXT = 3)" breaking fail 's/ERROR_CODE_UNAVAILABLE = 3;/ERROR_CODE_NEXT = 3;/' "$INBOX" "$RETIRE_INBOX_UNAVAILABLE"
case_ "remove an unlisted enum value (ERROR_CODE_DAILY_LIMIT) and reserve it" breaking fail 's/(enum ErrorCode \{\n)/$1  reserved 2;\n  reserved "ERROR_CODE_DAILY_LIMIT";\n/; s/  \/\/ The source created[^\n]*\n  ERROR_CODE_DAILY_LIMIT = 2;\n//'
case_ "remove a listed allowed value of an input (OverrideGuardRequest.app watch)" breaking pass 's/^      "watch",\n//m' "$GUARD" "$RETIRE_WATCH_GUARD"
case_ "remove an unlisted allowed value of an input (OverrideGuardRequest.app watch)" breaking fail 's/^      "watch",\n//m' "$GUARD"
RETIRE_WATCH_ACK='{"methods": [{"service": "watch.ui.v1.WatchUiService", "name": "AcknowledgeChange"}], "messages": [{"message": "watch.ui.v1.AcknowledgeChangeRequest"}]}'
DROP_ACK='s/\n  \/\/ Marks a confirmed change as read.*?rpc AcknowledgeChange\(.*?\n  \}\n//s; s/\n\/\/ Input of AcknowledgeChange\.\n.*?\n\}\n//s'
case_ "delete a listed rpc with its request (AcknowledgeChange)" breaking pass "$DROP_ACK" "$WATCH" "$RETIRE_WATCH_ACK"
case_ "delete an unlisted rpc with its request (AcknowledgeChange)" breaking fail "$DROP_ACK" "$WATCH"
case_ "list an rpc and its request as retired but keep them" breaking fail 's/(\/\/ Input of AcknowledgeChange\.)/$1 Kept./' "$WATCH" "$RETIRE_WATCH_ACK"
# A whole file (files): the watch app's service file goes with its rpcs and messages, its package's other files stay.
RETIRE_WATCH_SERVICE="{\"files\": [{\"path\": \"$WATCH\"}]}"
case_ "delete a whole file (watch_ui_service.proto)" breaking fail DELETE "$WATCH"
case_ "delete a whole file that retired.json lists" breaking pass DELETE "$WATCH" "$RETIRE_WATCH_SERVICE"
case_ "list a file as retired but keep it" breaking fail 's/(\/\/ Input of GetWatch\.)/$1 Kept./' "$WATCH" "$RETIRE_WATCH_SERVICE"
case_ "list a file that a kept file imports (change.proto)" breaking fail 's/(\/\/ A change of a watch)/$1, kept/' watch/ui/v1/change.proto '{"files": [{"path": "watch/ui/v1/change.proto"}]}'
# A field (fields): it leaves its message with its number and name reserved, like an enum value.
RETIRE_SUBTASK_DESCRIPTION='{"fields": [{"field": "tasks.inbox.v1.InboxSubtask.description", "number": 2}]}'
DROP_DESCRIPTION='s/  \/\/ At most 16,000 UTF-16 code units.\n  string description = 2 \[\(google.api.field_behavior\) = OPTIONAL\];\n/'
case_ "remove a listed field (InboxSubtask.description) and reserve its number and name" breaking pass "${DROP_DESCRIPTION}  reserved 2;\n  reserved \"description\";\n/" "$INBOX" "$RETIRE_SUBTASK_DESCRIPTION"
case_ "remove a listed field without reserving it" breaking fail "${DROP_DESCRIPTION}/" "$INBOX" "$RETIRE_SUBTASK_DESCRIPTION"
case_ "list a field as retired but keep it" breaking fail 's/(At most 16,000 UTF-16 code units)/$1, kept/' "$INBOX" "$RETIRE_SUBTASK_DESCRIPTION"
case_ "zero value without _UNSPECIFIED (ERROR_CODE_UNSPECIFIED -> ERROR_CODE_NONE)" lint fail 's/ERROR_CODE_UNSPECIFIED = 0/ERROR_CODE_NONE = 0/'
case_ "enum value without its prefix (ERROR_CODE_DAILY_LIMIT -> DAILY_LIMIT)" lint fail 's/ERROR_CODE_DAILY_LIMIT = 2/DAILY_LIMIT = 2/'
case_ "lowerCamelCase field (request_id -> requestId)" lint fail 's/string request_id = 1 \[/string requestId = 1 [/'
case_ "undocumented field" lint fail 's/  \/\/ The task.s ID.\n//'

echo "$failures unexpected verdict(s) in $ran of $cases case(s) (shard $SHARD of $SHARDS)"
if [ "$ran" -eq 0 ]; then echo "SETUP ERROR  shard $SHARD of $SHARDS ran no case"; exit 1; fi
[ "$failures" -eq 0 ]
