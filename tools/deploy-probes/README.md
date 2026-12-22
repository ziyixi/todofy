# Deployment probes

Shared, read-only checks called by each application's own production job. They do
not deploy, follow redirects, or print Cloudflare response bodies or credentials.

```sh
# From the app's worker directory; omit DB for an app without D1.
bash ../../tools/deploy-probes/production.sh links ../wrangler.toml DB
# From the repository root; issuer and host come from the committed config.
bash tools/deploy-probes/access.sh / /api/v1/homeView
```

`production.sh` needs Bash, jq, the app's installed Wrangler, `GITHUB_SHA` and
`CLOUDFLARE_API_TOKEN`. It requires one deployed version at 100%, exactly one
matching BUILD_SHA, and no pending D1 migration when a binding is supplied. For a
few seconds after a deploy Cloudflare can still answer with the version it served
before, or fail to read the one it now serves, so a BUILD_SHA mismatch or a failed
read is read again after 5, 10, 15, 30 and 30 s before it fails (on 12-11 two releases read
the old and the new version in turn for more than the first 30 s).

`access.sh` needs Bash, curl, `ACCESS_ISSUER` and `PUBLIC_HOST`. Only the Access
login redirect for that exact host passes. Network failures, answers curl could not
finish (such as a 302 whose body stalls until the timeout) and 5xx retry up to ten
times; anonymous 2xx, wrong redirects and other responses fail immediately. A name the
runner's resolver does not know yet, as on an app's first release, is looked up at a
public resolver the next time.

The workflow integration and adverse-response tests run through the repository Bazel check facade:

```sh
bazel test //.github/scripts:check
```

App jobs retain their own tokens, gates, concurrency groups, and special checks
(Links' public redirects).
