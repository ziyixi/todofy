# 钱的流向

`money.ziyixi.science`: where the owner's money comes from and where it goes. It shows only what the owner's finance app
does not:

1. a flow chart from income to spending categories and to the accounts the savings went to;
2. why a period cost more or less than the same one a year before, by category, with one-off large items apart and the
   rest split into how often and how much each time;
3. how net worth changed, split into the owner's own savings and the rest (mostly the market).

Income is more than the salary rows: stock that vested, a 401(k) deposit and Treasury interest have no row of their own
in the finance app. [Income rules](docs/design.md#income-rules) says how each is found from balances and holdings, and
why a price move is never income.

The month link keeps an explicit comparison across reloads. Back closes a detail window on the same page.
[Navigation](docs/design.md#page) describes which summaries the browser can reopen without keeping private data.

The app fetches nothing. Once a day the assistant, which can read the finance app, hands the last days over through the
Personal MCP service; the app adds them up itself and keeps them only when they agree with the source's own totals.
Older history comes once from the owner's export file, on the page.

| Read | For |
| --- | --- |
| [docs/design.md](docs/design.md) | The hand-over, storage, limits, signals, income rules and page |
| [docs/backup.md](docs/backup.md) | Daily backup, second copy, drill and restore |
| [AGENTS.md](AGENTS.md) | Rules for a change here |
| [proto/money/feed/v1](../proto/money/feed/v1/ledger_feed.proto) | The hand-over's contract |
| [proto/money/ui/v1](../proto/money/ui/v1/money_ui_service.proto) | The owner API |
| [app.toml](app.toml) | Its place in the catalog: Home tile, Access, platform capabilities |

## Layout

| Path | Holds |
| --- | --- |
| `worker/src/` | The Worker: `index.ts` (login, pages, status: all from the service kit), `service.ts` (the hand-over's entrypoint), `state.ts` (the Durable Object), `feed.ts` and `ledger.ts` (the checks), `api.ts` (the owner API), `backup.ts` (backup and restore) |
| `faults/` | The running Worker while Storage, Home, Access or R2 fails ([service kit](../docs/service-kit.md)) |
| `worker/test/` | Node tests of the rules, and `runtime/`: the built Worker and its object in workerd |
| `web/src/model/` | What the page computes: the ledger's rows, savings, the flow, the comparison, net worth, the export file |
| `web/src/charts/` | The drawings only this app has: the month strip, columns around zero, the bridge, the two halves, one dot a payment |
| `web/src/` | The page: `App.tsx`, a file a panel, `Details.tsx` (the windows behind every mark, made of `parts.tsx`), `Import.tsx`; `test/sample.ts` is the invented ledger |
| `programs/` | The API that the owner's programs may call ([tools/programs](../tools/programs/README.md)) |
| `deploy/` | The deploy variables' guard |

## Checks

`bazel test //money:check`: type checks, lint, unit and workerd tests, the page in a real browser, and the bundle size.
Fixtures are invented.
