"""Source groups of each Website package: copied sources for its tools and its audit groups.

website_sources moved here from bazel.bzl so that its audit groups could change without reselecting the Website
release: bazel.bzl also defines the browser and deployment-verifier rules that the release depends on, and Target
Determinator reselects a rule's targets when its .bzl file changes. The copy left in bazel.bzl is unused;
test_audit_sources.py refuses a BUILD file that loads it.
"""

load("//tools/bazel:js.bzl", "copied_source_files")
load("//tools/bazel/audit:audit_files.bzl", "SOURCE_SUBPACKAGE_AUDIT_EXCLUDES", "source_audit_files")

def website_sources(children = [], application_excludes = None):
    """Keep source and audit coverage explicit across Website package boundaries."""
    source_excludes = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES + ["BUILD.bazel"]
    copied_source_files(
        name = "files",
        srcs = native.glob(["**"], allow_empty = True, exclude = source_excludes) + [child + ":files" for child in children],
    )
    copied_source_files(
        name = "audit_sources",
        srcs = native.glob(["**"], allow_empty = True, exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES) + [child + ":audit_sources" for child in children],
    )
    source_audit_files(
        patterns = ["**"],
        deps = [child + ":source_audit_files" for child in children],
        exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES,
    )
    copied_source_files(
        name = "lint_sources",
        srcs = native.glob(["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.mjs"], allow_empty = True, exclude = SOURCE_SUBPACKAGE_AUDIT_EXCLUDES) + [child + ":lint_sources" for child in children],
    )
    if application_excludes != None:
        copied_source_files(
            name = "application_files",
            srcs = native.glob(["**"], allow_empty = True, exclude = source_excludes + application_excludes) + [child + ":application_files" for child in children],
        )
