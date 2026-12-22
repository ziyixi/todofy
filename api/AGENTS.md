# api: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`docs/design.md`](docs/design.md). Rules of this app:

- **No app's name, data or rule is in this code.** An app joins by declaring the plugin `programs`
  ([`tools/programs`](../tools/programs/README.md)); its methods come from the catalog the build makes, its checks run in
  its own entrypoint. A special case for one app belongs into that app.
- **A key opens what the owner gave it and nothing by default.** A new app, a new method that deletes, spends, sends or
  operates, and a method without an effect are open to nobody. `PAGE_ONLY` is open to no program, ever.
- **No program changes what programs may do.** This app's own API (`api.ui.v1`) answers only behind the owner's login and
  never joins the catalog.
- **An address outside the login answers to a key alone.** Adding one changes `infra/access.tf`, its test and
  `deploy/check.sh` in the same commit. Every refusal of a key sounds the same, and only a valid key hears which addresses
  exist.
- **Four tools for agents, whatever the apps can do** (`worker/src/mcp.ts`). A new method needs no tool, and no tool does
  what the same key could not do over HTTP.
- **Giving a real program a key, or a wider one, is the owner's decision**, not an agent's: ask before making one that the
  owner did not ask for.
- **A change happens once.** The call is noted before the app hears of it; an answer nobody heard is never taken for a
  failure ([design](docs/design.md) "One call").
- **Nothing a program sent or got goes into a log line, an error, a span or the Ops status**, and no key or
  `Authorization` header anywhere. Home sees two numbers. Tests and mocks use made-up programs and apps.
- **The API is `api.ui.v1`**: change `proto/api/` first and run its lint, API lint and breaking checks. Its comments are
  the specification of every bound; `worker/src/limits.ts` holds the same numbers.
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //api:check`. A change of a table adds a version in `worker/src/store.ts` and changes
  [`docs/design.md`](docs/design.md) "Storage".
