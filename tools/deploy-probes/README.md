# Deployment probes

A shared, read-only check the [release](../cloud-release/README.md#what-a-release-runs) runs for each application. It
does not deploy, follow redirects, or print Cloudflare response bodies or credentials.

```sh
# Issuer and host come from the committed config.
bash tools/deploy-probes/access.sh / /api/v1/homeView
```

`access.sh` needs Bash, curl, `ACCESS_ISSUER` and `PUBLIC_HOST`. Only the Access
login redirect for that exact host passes. Network failures, answers curl could not
finish (such as a 302 whose body stalls until the timeout) and 5xx retry up to ten
times; anonymous 2xx, wrong redirects and other responses fail immediately. A name the
runner's resolver does not know yet, as on an app's first release, is looked up at a
public resolver the next time.

An application's own check of its public address (Links' public redirects, for example) is its `deploy/check.sh` or
`deploy/check.mjs`. The adverse-response tests of both run through the repository Bazel check facade:

```sh
bazel test //.github/scripts:check
```
