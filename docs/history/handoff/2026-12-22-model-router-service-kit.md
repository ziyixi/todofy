# The Model Router on the service framework, with fault tests of every model path

Branch: claude/project-thread-smqolc
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The Router's build files are the framework's macros ([service-kit](../../service-kit.md)). Its release wrapper moved to
  `model-router/deploy/`, where the other apps have theirs; the tests in workerd moved to `worker/test/runtime/`. The
  release keeps its own action, because it also carries the connection check and the settings.
- `model-router/faults/` runs the release bundle against its real D1 and R2 while something fails: each of the four model
  paths is silent, refuses, resets, answers nonsense or stops in the middle; a key is refused or limited; the Codex
  gateway's machine is off; D1 cannot register or cannot record; R2 cannot keep a text or a backup; Home is silent; the
  Router is killed during a call and right after it stored a batch.
- They found one fault: when the connection to the Codex gateway broke in the middle of an answer, the caller was told
  `MODEL_INTERNAL` instead of `MODEL_EXECUTOR_INTERRUPTED`, and the Newsletter took that for a wrong answer of the model.
- The test kit gained two things: a test can come in over another Worker's service binding with its `props`, and an
  outbound call goes through a Worker, so a reset, a cut answer and a call given up reach the service as they happen.

- A caller may say what a call is for (`GenerateRequest.feature`), and the detail of an application on the model page
  adds up its calls, failures and cost by it. A caller may send the field only once this release is live: an older Router
  refuses a field it does not know.

## Unchanged

- Budgets, provider keys, the callers' limits and every provider route, OpenAI and its batches included.

## Next

- After the release: `/health` answers, one call of each caller that runs that hour is in the request list, and the daily
  backup of the next day is complete.
