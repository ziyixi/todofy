# 程序入口: design

A page and a program should be able to do the same things. The pages already call typed methods
([HTTP APIs](../../proto/README.md#http-apis)), so nothing is written twice: this app lets a program call the same methods
and adds what a program needs in place of a person at a screen: a key of its own, limits, repeatable calls and a record.

```mermaid
flowchart LR
  program[A program] -- "key" --> call["/call, /openapi, /directory, /mcp"]
  owner[The owner] -- "Cloudflare Access" --> page[Page and api.ui.v1]
  subgraph api[Worker api]
    call --> state[(ApiState)]
    page --> state
  end
  call -- "service binding" --> apps[Each app's own entrypoint]
```

## Two kinds of callers

| | Programs | The owner |
| --- | --- | --- |
| Addresses | `/call/…`, `/openapi/…`, `/directory`, `/mcp` | every other one |
| Known by | `Authorization: Bearer pcloud_<id>_<secret>` | Cloudflare Access, then the same checks as on every owner page |
| Outside | Access lets these paths through (`infra/access.tf`); the Worker checks the key before anything else | nothing |

Only the SHA-256 of a key is kept, and compared in constant time. A key that is missing, malformed, unknown, stopped or
replaced gets the same 401. A malformed one is refused without asking the Durable Object.

The app gets the call over a service binding whose props say whether it may read or also write. No login is passed on or
imitated: the app's entrypoint takes the binding as the credential, as it does for the owner's assistant.

## What a key opens

Each method says in its proto [what it does](../../proto/README.md#what-a-method-does). A grant has three lists:

| The owner gives | Opens |
| --- | --- |
| An app to read | its methods that read |
| An app to change | the same, and those with the effect `CHANGE` |
| Single methods | any one method, and the only way to one that deletes, spends, sends or operates |

A single method is named with its app here, in the record and by the tools for agents: `links`, a slash, then
`links.ui.v1.LinksUiService.CreateLink`. Several apps answer the same service, such as the one for backups, and each is
given for itself.

A method with `PAGE_ONLY` cannot be given. A method added to an app later falls under the first two rows by its effect;
a dangerous one waits until it is given. A grant that names something the catalog no longer has opens nothing.

## One call

`perform` in `worker/src/call.ts` is the only way to an app, whatever way a program came in.

1. The address and verb are looked up in the catalog. An unknown address is 404 to a valid key and 401 to anyone else.
2. `ApiState.admit`, one synchronous step: the program is there and not stopped; its count for this minute; the grant; for
   a change, its `Idempotency-Key`. The call is written down before the app hears of it.
3. The app answers with all of its answer within 60 seconds, or 15 minutes where a model works; only a file may take
   longer to arrive. It gets the program's address, query and body, and none of its headers but the content type and a
   file's SHA-256.
4. `ApiState.settle`: status and duration, and the answer to a change.

A change needs an `Idempotency-Key`. Where a method takes a `request_id` (AIP-155), the app gets one made from the program
and the key, the same each time, so the app's own protection against repeats works behind this one.

| The same key comes again | Answer |
| --- | --- |
| The first call was answered | That answer, with `idempotency-replayed: true`; the app is not asked |
| With another address or body | 400 `IDEMPOTENCY_KEY_REUSED` |
| The first call runs, or nobody heard how it ended, and the method tells a repeat from a new call | It is sent to the app again |
| The same, and the method cannot tell | 409 `ANSWER_UNKNOWN`: the program reads the state first |
| The app had refused it with 429 | It is sent to the app again |

Reads are streamed and never kept. A read that fails is simply asked again.

## Files

A book, a score and a mail are files, which no message holds. Their methods are in the protos all the same, with
[`common.file.v1.File`](../../proto/common/file/v1/file.proto) where the bytes go, so they have an address, an effect and a
grant like any other, and the page's own addresses and checks answer them.

- A call that sends a file says its SHA-256 (`x-part-sha256`) and its length. The bytes go through as they arrive and are
  not looked at here: the app's bucket compares them with the SHA-256. The `Idempotency-Key` stands for the SHA-256 in place
  of the body. The app has 15 minutes, because the bytes come over the program's own line.
- A large file is sent in parts, as the page sends it: the app's `CreateBook` or `CreatePiece` says how long a part is.
- A file that is answered keeps its content type and its name.

## Documents

`/directory` and `/openapi/<app>.json` are written from the catalog when they are asked for, cut to what the key opens. The
catalog holds each method's comment and its messages as JSON Schema, so a document cannot say anything else than the
protos do.

## Tools for agents

`/mcp` (`worker/src/mcp.ts`) serves the catalog to a coding agent over the Model Context Protocol. It has four tools, not
one for each method: an agent reads every tool it is offered before it starts, and the apps together have hundreds of
methods. So it looks for a method, reads that one's input as JSON Schema, and calls it by name.

- A call is laid out by the method's own HTTP binding (`encodeWireRequest`, shared with the assistant's tools) and goes
  through `perform`. Nothing about grants, limits, repeats or the record is decided a second time.
- Reading and changing are two tools, so that an agent's user can allow the first once and be asked about the second.
  `read` refuses what is no read whatever the key opens. `change` is offered only to a key that opens such a method.
- There is no session: each request carries the key and is answered by itself, in the protocol's version of 2026-07-28 and
  in the ones before it.
- A refusal has the words it has over HTTP. An answer over 256 KiB is not handed over, because an agent reads all of it.
- A file that is text is read like an answer. Any other, and one to send, has no place in a tool: the agent gets the
  address, which its own shell fetches or sends to with the same key.

An agent is known by a program's key, like any program. It gets no login of the owner's, and the assistant's connection
([Personal MCP](../../personal-mcp/README.md)) keeps its own tools and its own login.

## Storage

One SQLite-backed Durable Object, `ApiState` ("api-v1"):

| Table | Holds | In the backup |
| --- | --- | --- |
| `programs` | Name, grant, digest of the key, whether it is stopped | yes |
| `calls` | Which program called which method, when, how long, the status or the refusal; never a parameter | no |
| `answers` | The answer to a change under its `Idempotency-Key`, for a day | no |
| `meta` | The schema's version and the backup's times | its own row stays out |

A new version of the schema is a list of statements added in `worker/src/store.ts`.

## Limits

| | |
| --- | --- |
| Programs | 50 |
| Calls of one program | 120 reads and 30 changes in a minute of the clock; of the refusals only the minute's first is written down |
| Body of a call | 3 MiB, the most that Model Router takes; a file 32 MiB |
| Wait for an app | 60 s; 15 min for a file that is sent and a method that spends: a model may think for 14 |
| Kept calls | 30 days, at most 20,000 |
| Kept answers | 1 day, up to 512 KiB each; a larger one is not given again, and the call counts as one without a known answer. So does every new one while the database is over 1 GiB |

One object admits every call, one after another. That is far more than one owner's programs need; a program that floods is
refused there and reaches no app.

## Not here yet

- A login in place of a key for agents that run where no key can be kept.
