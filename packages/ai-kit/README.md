# ai-kit

One AI feature is one `<feature>.prompt` file: its prompt, inputs, output format, default model, effort, deadline,
attempts and exam. This package asks the [Model Router](../../model-router/README.md) with it and says what an answer
or a failure means. It holds no provider key, no price and no second gateway.

## Declare

The file is [Dotprompt](https://google.github.io/dotprompt/): YAML front matter, then a Handlebars template. See
[mailsort's](../../mailsort/worker/ai/classify.prompt). `ai.caller` (the Router caller), `ai.attempts` and `ai.exam`
are ours. `{{>name}}` is the text file `_name.prompt`, sent verbatim, which an app may replace with a saved one.

```starlark
load("//tools/ai:defs.bzl", "ai_feature")

ai_feature(name = "classify", visibility = ["//mailsort:__subpackages__"])
```

The feature is a use of the plugin `ai` ([service plugins](../../docs/service-plugins.md)): the app lists it in the
`plugins` of its `worker_sources`, writes `[plugins.ai]` in `app.toml` and declares the Model Router as a dependency.

- `:classify` is the TypeScript module, `:classify_json` the same data for Python and the exams. Neither is committed.
- `:classify_needs` is what the feature asks of the app, checked against `app.toml` before a release: the Model Router,
  one attempt, and ten seconds more than the model may take. A caller that gave up first would read the Router's
  timeout, which counts against the item, as an outage, which does not.
- `:classify_check` holds the default model to its caller's allowlist and to a passed exam: an entry of
  `classify.scorecards.json` with this exact prompt, output format, model and effort. It calls no model. A default
  model without an exam says why in `unexamined`.
- `:classify_fakes` is [`tools/ai/testing`](../../tools/ai/testing/index.ts), below.

[`tools/ai/compile.mjs`](../../tools/ai/compile.mjs) uses the official Dotprompt parser and refuses, with the line,
what this package would not render: helpers, `else`, other roles, unknown schema keywords. A template engine never
reaches a Worker.

## Ask

```ts
const { output, usage, model } = await ask(env.MODEL_ROUTER, classify, {
  vars: { batch: { emails }, spam: false },
  accept: ({ items }) => coversBatch(items, ids),
});
```

`vars` and `output` are typed by the declaration. `output: {format: text}` gives a string; a list's `maxItems` may name
the integer input that holds it. `timeoutMs` is what is left of the caller's own time, when that is less than declared.
`accept` is for what a format cannot say.
`pictures` are what the model sees with the prompt: up to four, for a Claude or an OpenAI API model, 1.5 MB together. `replace`, `model` and `effort` carry the owner's saved choices. `requestFor`
and `readAnswer` are the two halves, for a batch. `listModels` is what a settings page offers. No call waits longer than
the model may take and ten seconds: a Router that says nothing is an outage. Each request carries the feature's name, so
the model page shows what the feature costs.

A failure is an `AiError` whose `kind` says what to do:

| Kind             | Do                                                  |
| ---------------- | --------------------------------------------------- |
| `configuration`  | hold everything, charge no item                     |
| `content`        | count the item's attempts, up to `attempts.content` |
| `timeout`        | count the item's attempts, up to `attempts.timeout` |
| `infrastructure` | hold everything for `outageWaitMs`, charge no item  |

Python has `ai_kit.render`, `ai_kit.output_schema` and `ai_kit.digest`, and `model_router_client.failure_meaning` for the
table above. `testdata/render.json` and `testdata/failures.json` hold both languages to the same results.

## Test

`aiFaultTests` runs the app's release bundle against a Model Router that is silent, out of quota, too slow, wrong, or
answers a service that has died. The app says how an item arrives and when it is done
([mailsort's](../../mailsort/faults/classify.fault.test.ts)):

```ts
import { aiFaultTests } from '@ziyixi/service-test/ai';

aiFaultTests(classify, { says, setUp, trigger, pass, unharmed, done });
```

It holds the app to this: an item is asked for once, everything that needs no model goes on, and the item gets its result
afterwards. `answer`, `failed`, `quotaUsedUp`, `timedOut`, `badAnswer` and `wrongShape` are there for the app's own tests.
