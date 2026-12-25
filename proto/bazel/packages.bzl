"""Every proto package of the repository, once. Its Bazel targets (`//proto/<package>:proto`, `:ts`, `:python`, `:go`),
the generated code's targets, the image the breaking and lint checks read and the audit's file lists follow from here.

A new package is its .proto files, a BUILD.bazel with `api_package()` (package.bzl) and one entry below.
"""

def _api(files, imports = [], wire = False, python = False, go = False):
    """A package under proto/.

    Args:
      files: its .proto files, without the extension.
      imports: the packages of this repository its files import; Google's are always there.
      wire: also generate `<file>_wire.ts`, its wire JSON as types: for a Worker binding, or JSON handled as plain objects.
        A package whose types another one embeds joins WIRE_PACKAGES in ../tools/gen_wire_ts.py too.
      python: generate its Python.
      go: generate its Go.
    """
    return struct(files = files, go = go, imports = imports, python = python, wire = wire)

API_PACKAGES = {
    "api/catalog/v1": _api(files = ["catalog"], imports = ["common/effect/v1"]),
    "api/ui/v1": _api(files = ["api_ui_service", "errors", "program"], imports = ["common/effect/v1"]),
    "assistant/records/v1": _api(files = ["records_service"], imports = ["common/wire/v1"], wire = True),
    "assistant/tools/v1": _api(files = ["tools"], imports = ["common/wire/v1"]),
    "books/convert/v1": _api(files = ["books_convert_service"], python = True),
    "books/ui/v1": _api(
        files = ["books_files_service", "books_ui_service", "errors", "library", "reading"],
        imports = ["common/effect/v1", "common/file/v1"],
    ),
    "common/backup/v1": _api(
        files = ["backup", "backup_service", "errors"],
        imports = ["common/effect/v1", "common/wire/v1"],
        wire = True,
    ),
    "common/effect/v1": _api(files = ["effect"]),
    "common/errors/v1": _api(files = ["errors"], python = True),
    "common/file/v1": _api(files = ["file"]),
    "common/jobs/v1": _api(
        files = ["jobs"],
        imports = ["common/operations/v1", "common/wire/v1"],
        wire = True,
        python = True,
        go = True,
    ),
    "common/operations/v1": _api(
        files = ["operations"],
        imports = ["common/wire/v1"],
        wire = True,
        python = True,
        go = True,
    ),
    "common/settings/v1": _api(files = ["settings"], imports = ["common/wire/v1"], wire = True),
    "common/wire/v1": _api(files = ["wire"], go = True),
    "dashboard/mcp/v1": _api(files = ["home_service"], imports = ["common/wire/v1", "dashboard/ui/v1"], wire = True),
    "dashboard/ops/v1": _api(files = ["ops_agent"], imports = ["common/wire/v1", "ops/catalog/v1"], wire = True),
    "dashboard/ui/v1": _api(
        files = [
            "assistant_view",
            "attention",
            "canary",
            "cloudflare_view",
            "dashboard_ui_service",
            "errors",
            "flows_view",
            "guard",
            "home_view",
            "job_overview",
            "ops_view",
            "registry",
            "release_history",
            "releases_view",
            "requests",
            "system_overview",
            "usage",
        ],
        imports = [
            "assistant/records/v1",
            "common/backup/v1",
            "common/effect/v1",
            "common/jobs/v1",
            "common/wire/v1",
            "ops/v1",
            "traces/query/v2",
            "website/sync/v1",
        ],
        wire = True,
    ),
    "fleet/telemetry/v1": _api(
        files = ["host_report"],
        imports = ["common/jobs/v1", "common/wire/v1", "platform/runtime/v1"],
        wire = True,
        python = True,
        go = True,
    ),
    "fleet/ui/v1": _api(files = ["fleet_ui_service", "history", "node"], imports = ["common/wire/v1", "fleet/telemetry/v1"], wire = True),
    "flows/ui/v1": _api(files = ["errors", "flow", "flows_ui_service", "run"], imports = ["common/effect/v1"]),
    "graph/query/v1": _api(files = ["graph_query_service"], imports = ["common/wire/v1"], wire = True),
    "graph/review/v1": _api(files = ["graph_review_service"], imports = ["common/wire/v1"], wire = True),
    "kvstore/v1": _api(files = ["kvstore"], imports = ["common/wire/v1"], wire = True, python = True, go = True),
    "links/ui/v1": _api(files = ["errors", "link", "links_ui_service"], imports = ["common/effect/v1"]),
    "mailhero/intake/v1": _api(files = ["intake"], wire = True),
    "mailhero/ui/v2": _api(
        files = [
            "delivery",
            "endpoint",
            "errors",
            "mail_hero_files_service",
            "mail_hero_ui_service",
            "message",
            "settings",
        ],
        imports = ["common/effect/v1", "common/file/v1"],
    ),
    "mailhero/webhook/v1": _api(files = ["mail_received"], imports = ["common/wire/v1"], python = True),
    "mailsort/tiers/v1": _api(files = ["tiers"], imports = ["common/wire/v1"], wire = True),
    "mailsort/ui/v2": _api(
        files = [
            "errors",
            "label",
            "mailsort_ui_service",
            "overview",
            "prompt",
            "replay",
            "review",
            "status",
        ],
        imports = ["common/effect/v1", "modelrouter/inference/v1"],
    ),
    "memory/ui/v1": _api(files = ["dream", "errors", "memory", "memory_ui_service"], imports = ["common/effect/v1"]),
    "modelrouter/inference/v1": _api(
        files = ["console", "inference"],
        imports = ["common/effect/v1"],
        wire = True,
        python = True,
    ),
    "money/feed/v1": _api(files = ["ledger_feed"], imports = ["common/wire/v1"], wire = True),
    "money/ui/v1": _api(files = ["errors", "ledger", "money_ui_service"], imports = ["common/effect/v1", "money/feed/v1"]),
    "newsletter/ui/v1": _api(
        files = [
            "archive_copy",
            "archive_status",
            "edition",
            "model_call",
            "newsletter_ui_service",
            "overview",
            "run",
            "source_catalog",
        ],
        wire = True,
        python = True,
    ),
    "notes/v1": _api(files = ["notes_service"], imports = ["common/wire/v1"], wire = True),
    "ops/catalog/v1": _api(files = ["op_catalog"], imports = ["common/wire/v1"], wire = True, python = True),
    "ops/v1": _api(
        files = ["ops"],
        imports = ["common/jobs/v1", "common/wire/v1"],
        wire = True,
        python = True,
    ),
    "piano/ui/v1": _api(
        files = ["errors", "notes", "piano_files_service", "piano_ui_service", "score"],
        imports = ["common/effect/v1", "common/file/v1"],
    ),
    "platform/runtime/v1": _api(
        files = ["errors", "runtime", "runtime_service"],
        imports = ["common/wire/v1"],
        wire = True,
        python = True,
        go = True,
    ),
    "prototest/v1": _api(
        files = ["intent", "prototest", "rules"],
        imports = ["common/wire/v1"],
        python = True,
        go = True,
    ),
    "recall/archive/v1": _api(files = ["archive"], imports = ["common/wire/v1"]),
    "recall/ingest/v1": _api(files = ["diagnostic", "ingest"], imports = ["common/wire/v1"], wire = True),
    "recall/ui/v1": _api(
        files = ["activity", "errors", "page", "recall_ui_service", "status"],
        imports = ["common/effect/v1", "recall/ingest/v1"],
    ),
    "storage/objects/v1": _api(files = ["objects"], imports = ["common/wire/v1"], python = True, go = True),
    "storage/ui/v1": _api(
        files = ["client", "errors", "history", "overview", "storage_ui_service"],
        imports = [
            "common/backup/v1",
            "common/effect/v1",
            "common/wire/v1",
        ],
    ),
    "tasks/inbox/v1": _api(files = ["task_inbox"], imports = ["common/wire/v1"], wire = True),
    "tasks/ui/v1": _api(
        files = ["focus", "goals", "gtd", "mail", "plan", "task", "tasks_ui_service"],
        imports = ["common/effect/v1"],
    ),
    "todofy/mail/v1": _api(files = ["mail_service"], imports = ["common/effect/v1"], python = True),
    "todofy/report/v1": _api(files = ["report"], imports = ["common/wire/v1"], wire = True, python = True),
    "todofy/ui/v1": _api(
        files = ["errors", "history", "mail_event", "reports", "status", "todofy_ui_service"],
        imports = ["common/effect/v1", "modelrouter/inference/v1", "todofy/report/v1"],
        wire = True,
        python = True,
    ),
    "traces/query/v2": _api(files = ["traces_query_service"], imports = ["common/wire/v1"], wire = True),
    "watch/ui/v1": _api(
        files = ["activity", "change", "errors", "snapshot", "watch", "watch_ui_service"],
        imports = ["common/backup/v1", "common/effect/v1"],
    ),
    "website/sync/v1": _api(files = ["sync"], imports = ["common/wire/v1"], wire = True),
}

PROTO_SOURCES = [package + "/" + file + ".proto" for package, api in API_PACKAGES.items() for file in api.files]

PROTO_LIBRARIES = ["//proto/" + package + ":proto" for package in API_PACKAGES]

def api_target(package, suffix):
    """The generated library of a package: `links/ui/v1` and `ts` make `links_ui_v1_ts`."""
    return package.replace("/", "_") + "_" + suffix
