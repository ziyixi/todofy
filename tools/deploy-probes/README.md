# Deployment probes

Shared, read-only checks that a [release](../cloud-release/README.md#what-a-release-runs) runs. They do not deploy,
follow redirects, or print Cloudflare response bodies or credentials.

```sh
# Issuer and host come from the committed config.
bash tools/deploy-probes/access.sh / /api/v1/homeView
# Paths that no login stands before.
bash tools/deploy-probes/refuses.sh POST /v1/traces
```

`access.sh` needs Bash, curl, `ACCESS_ISSUER` and `PUBLIC_HOST`. Only the Access
login redirect for that exact host passes. Network failures, answers curl could not
finish (such as a 302 whose body stalls until the timeout) and 5xx retry up to ten
times; anonymous 2xx, wrong redirects and other responses fail immediately.

`refuses.sh [--key <token>] [--json] <method> <path>...` needs Bash, curl and `PUBLIC_HOST`. Each path must answer 401
itself: without a key, or with `--key` for a well-formed key that nobody has. `--json` also asks for a JSON body and no
redirect. No answer and 5xx are asked again, at most nine times over all the paths; anything else fails immediately.

`lookup.sh` is the request both make, for a script to source. A name the runner's resolver does not know yet, as on an
app's first release, is looked up at a public resolver the next time.

An application's own check of its public address (Links' public redirects, for example) is its `deploy/check.sh` or
`deploy/check.mjs`; one that only needs refusals calls `refuses.sh`, another shell check sources `lookup.sh`. The
adverse-response tests of all of them run through the repository Bazel check facade:

```sh
bazel test //.github/scripts:check
```
