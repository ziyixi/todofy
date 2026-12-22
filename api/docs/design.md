# 程序入口: design

A page and a program should be able to do the same things. The pages already call typed methods
([HTTP APIs](../../proto/README.md#http-apis)), so nothing is written twice: this app lets a program call the same methods
and adds what a program needs in place of a person at a screen: a key of its own, limits, repeatable calls and a record.

```mermaid
flowchart LR
  program[A program] -- "key" --> call["/call, /openapi, /directory"]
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
| Addresses | `/call/…`, `/openapi/…`, `/directory` | every other one |
| Known by | `Authorization: Bearer pcloud_<id>_<secret>` | Cloudflare Access, then the same checks as on every owner page |
| Outside | Access lets these three paths through (`infra/access.tf`); the Worker checks the key before anything else | nothing |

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

A method with `PAGE_ONLY` cannot be given. A method added to an app later falls under the first two rows by its effect;
a dangerous one waits until it is given. A grant that names something the catalog no longer has opens nothing.

## One call

`perform` in `worker/src/call.ts` is the only way to an app, whatever way a program came in.

1. The address and verb are looked up in the catalog. An unknown address is 404 to a valid key and 401 to anyone else.
2. `ApiState.admit`, one synchronous step: the program is there and not stopped; its count for this minute; the grant; for
   a change, its `Idempotency-Key`. The call is written down before the app hears of it.
3. The app answers, within 60 seconds. It gets the program's address, query and body, and none of its headers but the
   content type.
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

## Documents

`/directory` and `/openapi/<app>.json` are written from the catalog when they are asked for, cut to what the key opens. The
catalog holds each method's comment and its messages as JSON Schema, so a document cannot say anything else than the
protos do.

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
| Body of a call | 1 MiB |
| Wait for an app | 60 s |
| Kept calls | 30 days, at most 20,000 |
| Kept answers | 1 day, up to 512 KiB each; a larger one is not given again, and the call counts as one without a known answer |

One object admits every call, one after another. That is far more than one owner's programs need; a program that floods is
refused there and reaches no app.

## Not here yet

- Uploads and downloads that are no methods (books, scores, attachments). Their apps join with them.
- The same calls as tools of a coding agent (MCP), over the same `perform` and the same keys.
