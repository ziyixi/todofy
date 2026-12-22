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

- `:classify` is the TypeScript module, `:classify_json` the same data for Python and the exams. Neither is committed.
- `:classify_needs` is what the feature asks of its service, for the service framework to hold against `app.toml`: the
  Model Router, one attempt, and ten seconds more than the model may take. A caller that gave up first would read the
  Router's timeout, which counts against the item, as an outage, which does not.
- `:classify_check` holds the default model to its caller's allowlist and to a passed exam: an entry of
  `classify.scorecards.json` with this exact prompt, output format, model and effort. It calls no model. A feature
  without an exam says why in `unexamined`.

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

`vars` and `output` are typed by the declaration. `accept` is for what a format cannot say. `replace`, `model` and
`effort` carry the owner's saved choices. `requestFor` and `readAnswer` are the two halves, for a batch.

A failure is an `AiError` whose `kind` says what to do:

| Kind | Do |
| --- | --- |
| `configuration` | hold everything, charge no item |
| `content` | count the item's attempts, up to `attempts.content` |
| `timeout` | count the item's attempts, up to `attempts.timeout` |
| `infrastructure` | hold everything for `outageWaitMs`, charge no item |

Python has `ai_kit.render`, `ai_kit.digest` and `ai_kit.failure_meaning`. `testdata/render.json` and
`testdata/failures.json` hold both languages to the same results.
