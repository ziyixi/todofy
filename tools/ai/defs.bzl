"""One AI feature: its declaration compiled for the app, and the check that holds it before a release."""

load("@aspect_rules_js//js:defs.bzl", "js_run_binary", "js_test")
load("//tools/bazel:js.bzl", "ts_source_library")
load("//tools/service-kit:plugin.bzl", "service_plugin")

def ai_feature(name, unexamined = None, visibility = None):
    """Compile `<name>.prompt` and check it: one use of the plugin `ai` (docs/service-plugins.md).

    An app names it in `plugins` and gets the plugin's four targets: `:<name>` (the TypeScript module `<name>.ts`),
    `:<name>_needs` (the Model Router, and how long the feature waits for it), `:<name>_fakes` (tools/ai/testing) and
    `:<name>_check`. `:<name>_json` is the same data for Python and the exams.

    The check's own test is `:<name>_exam_test`: the default model is on its caller's list in
    packages/model-router-client, and `<name>.scorecards.json` holds a passed exam of exactly this prompt, output format,
    model and effort. No model is called: the exams are run by tools/evals, which writes the scorecards.

    Args:
      name: the feature's file name, without .prompt.
      unexamined: why it may be released although its default model has no exam; the check then only prints it.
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
    scorecards = native.glob([name + ".scorecards.json"], allow_empty = True)
    js_test(
        name = name + "_exam_test",
        size = "small",
        args = ["$(rootpath %s.json)" % name, "$(rootpath //packages/model-router-client/src:caller_models)"] +
               (["$(rootpath %s)" % scorecards[0]] if scorecards else []),
        data = [name + ".json", "//packages/model-router-client/src:caller_models"] + scorecards,
        entry_point = "//tools/ai:check_feature",
        env = {"UNEXAMINED": unexamined or ""},
        tags = ["unit"],
    )
    service_plugin(
        name = name,
        checks = [":" + name + "_exam_test"],
        fakes = "//tools/ai/testing",
        needs = ":" + name + ".needs.json",
        proto = "//proto/modelrouter/inference/v1",
        visibility = visibility,
    )
