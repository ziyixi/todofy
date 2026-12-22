# 程序入口

Whatever the owner can do on the pages of their apps, a program can do with an HTTPS request. Each program has a key of
its own and can do only what the owner gave it. One Worker (`worker/`), one page for the owner (`web/`), no data and no
rules of any app: [design](docs/design.md).

| To | Read |
| --- | --- |
| Call an app from a program | below |
| Give a coding agent the same calls as tools | [below](#from-a-coding-agent) |
| Open an app to programs | [`tools/programs`](../tools/programs/README.md) |
| Change this app | [AGENTS.md](AGENTS.md), [design](docs/design.md) |
| Bring the programs back | [backup](docs/backup.md) |

## Call an app

1. On `https://api.ziyixi.science`, 新程序: a name, the apps it may read or change, and one by one the methods that
   delete, spend, send or operate. The key is shown once. It does not expire; 停用 ends it at once, 换钥匙 replaces it.
2. The address is the page's own, after `/call/<app>`:

   ```sh
   curl https://api.ziyixi.science/call/watch/api/v1/watches -H "Authorization: Bearer $KEY"

   curl 'https://api.ziyixi.science/call/links/_/api/v1/links?link_id=example' -X POST \
     -H "Authorization: Bearer $KEY" -H "Idempotency-Key: $(uuidgen)" -H 'content-type: application/json' \
     --data '{"target":"https://example.org/"}'
   ```

3. What there is to call, always as this key may use it: `/directory` lists the methods, `/openapi/<app>.json` describes
   an app's as OpenAPI 3.1, for a client generator or an agent.

| A program has to know | |
| --- | --- |
| A change needs `Idempotency-Key` | 8 to 128 printable characters, new for each change. After no answer, send the same call with the same key: it gets the first call's answer (`idempotency-replayed: true`) and nothing happens twice |
| A file is the whole body | A method that takes one says so in the OpenAPI document. Send its SHA-256 in `x-part-sha256`, in lower-case hexadecimal digits: `curl … -X PUT -H "x-part-sha256: $(sha256sum part \| cut -d' ' -f1)" --data-binary @part` |
| Errors | `google.rpc.Status`; branch on `details[].reason`: this app's in [`errors.proto`](../proto/api/ui/v1/errors.proto), else the called app's own |
| `ANSWER_UNKNOWN` | The change may have been made and must not be sent twice: read the state first |
| How often | 120 reads and 30 changes a minute for each program; 429 says in `Retry-After` when to go on |
| What is kept | Each call's method, time, duration and status for 30 days, on the owner's page. Never what was sent or answered, except the answer to a change for one day, to give it again |

## From a coding agent

`https://api.ziyixi.science/mcp` is an MCP server over the same methods, with the same keys, limits and record. Make a
program for the agent, usually one that only reads, and keep its key in the environment:

```sh
claude mcp add --transport http personal-cloud https://api.ziyixi.science/mcp --header "Authorization: Bearer $KEY"
codex mcp add personal-cloud --url https://api.ziyixi.science/mcp --bearer-token-env-var PERSONAL_CLOUD_KEY
```

| Tool | |
| --- | --- |
| `find_methods` | The apps the key opens; with an app or words, its methods |
| `describe_method` | What one method does, takes and answers |
| `read` | Calls a method that reads, and refuses every other |
| `change` | Calls one that changes something. A key that only reads does not see this tool |

The owner's assistant has a connection of its own with other tools ([Personal MCP](../personal-mcp/README.md)); this one is
for agents that write and run code.

## Checks

`bazel test //api:check`: types, lint, the Worker's unit tests and its runtime tests against made-up apps, the page's
tests and its look at two widths, and the running Worker while an app, Storage or its own machine fails (`faults/`).
