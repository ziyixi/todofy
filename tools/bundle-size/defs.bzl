"""A Worker's bundle against the size guard every Worker shares (bundle-size.mjs)."""

load("@aspect_rules_js//js:defs.bzl", "js_test")

def bundle_size_test(name, bundle, app):
    """Fails when `bundle`, the directory `wrangler deploy --dry-run` wrote, is over the guard; prints its size.

    Args:
      name: the test's name.
      bundle: the Worker's `worker_bundle`.
      app: what the log calls it.
    """
    js_test(
        name = name,
        args = ["$(rootpath " + bundle + ")", app],
        data = [bundle],
        entry_point = "//tools/bundle-size:library",
        preserve_symlinks_main = False,
    )
