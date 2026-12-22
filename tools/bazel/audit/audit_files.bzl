"""Every package's audit groups: its sources for the whole-repository audits and its documentation.

BUILD files load source_audit_files and the exclusion lists from this file. sources.bzl keeps the exclusion lists and
the source_manifest rule. Its older source_audit_files macro is unused; it stays as it is because the Website's
release rules load sources.bzl, and Target Determinator reselects a rule's targets when any .bzl it loads changes.
test_audit_sources.py refuses a BUILD file that loads the macro from sources.bzl.
"""

load(
    ":sources.bzl",
    _SOURCE_AUDIT_EXCLUDES = "SOURCE_AUDIT_EXCLUDES",
    _SOURCE_SUBPACKAGE_AUDIT_EXCLUDES = "SOURCE_SUBPACKAGE_AUDIT_EXCLUDES",
)

SOURCE_AUDIT_EXCLUDES = _SOURCE_AUDIT_EXCLUDES
SOURCE_SUBPACKAGE_AUDIT_EXCLUDES = _SOURCE_SUBPACKAGE_AUDIT_EXCLUDES

# Markdown is not a repository audit input: each package's doc_audit_files takes it instead, and
# //:repository_doc_files gathers those for //.github/scripts:docs_test. A documentation change then reselects the
# documentation checks, not the whole-repository audits. SOURCE_AUDIT_EXCLUDES stays free of it, because the
# Website's formatting sources reuse that list.
DOC_SUFFIX = ".md"

# Python is an audit input like any other source, and also has a group of its own: //:repository_python_files gathers
# those for the type check (//.github/scripts:python_types_test), which only a Python change then reselects.
PYTHON_SUFFIX = ".py"

AUDIT_TARGET = ":source_audit_files"
DOC_AUDIT_TARGET = ":doc_audit_files"
PYTHON_AUDIT_TARGET = ":python_audit_files"

def source_audit_files(patterns = ["*"], deps = [], exclude = SOURCE_AUDIT_EXCLUDES):
    """Collect the repository's public source and example-file audit inputs.

    Emits `source_audit_files` without Markdown and its companions `doc_audit_files` (the package's Markdown) and
    `python_audit_files` (its Python files), each with the same group of every dependency. Every dependency is another
    package's `source_audit_files`, so a missing companion is a loud analysis error rather than a silent gap in the
    documentation or type checks.
    """
    files = native.glob(patterns, allow_empty = True, exclude = exclude) + native.glob(
        [".env.example", ".env.*.example", ".dev.vars.example"],
        allow_empty = True,
    )
    docs = [path for path in files if path.endswith(DOC_SUFFIX)]
    for dep in deps:
        if not dep.endswith(AUDIT_TARGET):
            fail("source_audit_files deps name other packages' " + AUDIT_TARGET + " only: " + dep)
    native.filegroup(
        name = "source_audit_files",
        srcs = [path for path in files if not path.endswith(DOC_SUFFIX)] + deps,
        visibility = ["//visibility:public"],
    )
    native.filegroup(
        name = "doc_audit_files",
        srcs = docs + [dep[:-len(AUDIT_TARGET)] + DOC_AUDIT_TARGET for dep in deps],
        visibility = ["//visibility:public"],
    )
    native.filegroup(
        name = "python_audit_files",
        srcs = [path for path in files if path.endswith(PYTHON_SUFFIX)] +
               [dep[:-len(AUDIT_TARGET)] + PYTHON_AUDIT_TARGET for dep in deps],
        visibility = ["//:__subpackages__"],
    )
