"""One AI feature: its declaration compiled for the app, and the check that holds it before a release."""

load("@aspect_rules_js//js:defs.bzl", "js_run_binary", "js_test")
load("//tools/bazel:js.bzl", "ts_source_library")

def ai_feature(name, unexamined = None, visibility = None):
    """Compile `<name>.prompt` and check it.

    Declares `:<name>` (the TypeScript module `<name>.ts`), `:<name>_json` (the same data for Python and the exams),
    `:<name>_needs` (what the feature asks of its service: the Model Router, and how long it waits) and the test
    `:<name>_check`: the default model is on its caller's list in packages/model-router-client, and
    `<name>.scorecards.json` holds a passed exam of exactly this prompt, output format, model and effort. No model is
    called: the exams are run by tools/evals, which writes the scorecards.

    Args:
      name: the feature's file name, without .prompt.
      unexamined: why a feature without an exam may be released; the check then only prints it.
      visibility: who may read the compiled feature.
    """
    js_run_binary(
        name = name + "_compile",
        srcs = [name + ".prompt"] + native.glob(["_*.prompt"], allow_empty = True),
        outs = [name + ".json", name + ".ts", name + ".needs.json"],
        args = [
            native.package_name() + "/" + name + ".prompt",
            "--json",
            native.package_name() + "/" + name + ".json",
            "--ts",
            native.package_name() + "/" + name + ".ts",
            "--needs",
            native.package_name() + "/" + name + ".needs.json",
        ],
        tool = "//tools/ai:compile",
    )
    ts_source_library(name = name, srcs = [name + ".ts"], visibility = visibility)
    native.filegroup(name = name + "_json", srcs = [name + ".json"], visibility = visibility)
    native.filegroup(name = name + "_needs", srcs = [name + ".needs.json"], visibility = visibility)
    scorecards = native.glob([name + ".scorecards.json"], allow_empty = True)
    if not scorecards and not unexamined:
        fail("%s has no %s.scorecards.json: run its exam (tools/evals) or say why it has none (unexamined)" % (name, name))
    js_test(
        name = name + "_check",
        size = "small",
        args = ["$(rootpath %s.json)" % name, "$(rootpath //packages/model-router-client/src:caller_models)"] +
               (["$(rootpath %s)" % scorecards[0]] if scorecards else []),
        data = [name + ".json", "//packages/model-router-client/src:caller_models"] + scorecards,
        entry_point = "//tools/ai:check_feature",
        env = {"UNEXAMINED": unexamined or ""},
        tags = ["unit"],
        visibility = visibility,
    )
