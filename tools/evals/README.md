# Exams for the model calls

One command says whether another model, effort or prompt makes a feature better or worse, before it ships:

```sh
python3 tools/evals/run.py list                      # the exams there are
python3 tools/evals/run.py <feature>                 # how many questions, and what a sitting would cost; asks nobody
python3 tools/evals/run.py <feature> --by claude     # sit it on the Claude subscription of this machine
```

The questions are real and their answers were settled by two independent readers and a third where those disagreed.
They live in the private repository (`private/evals/sets/`, whose README lists them), because many are the owner's mail.
Here is only what runs them: no question, no answer. Nothing here runs in CI or on a schedule, and no model judges
another: [scoring.py](scoring.py) compares an answer with the key by plain rules, so the same answers always score the
same.

## Try a change

```sh
python3 tools/evals/run.py <feature> --split dev --by claude --replace <part> new.txt   # see what it gets wrong
python3 tools/evals/run.py <feature> --by claude --replace <part> new.txt --dir /tmp/new
python3 tools/evals/run.py <feature> --by claude --dir /tmp/old
python3 tools/evals/run.py compare /tmp/old /tmp/new
```

- `--model` and `--effort` try another model. Without them the exam asks as production does.
- `--replace` tries another text for one part of the prompt: a partial of the feature's `.prompt` file, or a part the
  set's `exam.py` names. Only the first kind refuses a name it does not have.
- `--split dev` questions are for changing a prompt: their mistakes are printed. `hold` questions (the default) only
  judge: their mistakes stay in the sitting's `result.json`, and a prompt changed after reading them has used them up.
- `compare` counts the questions only one of the two got right and says whether that could be luck. The `±` beside a
  score is luck too: two scores closer than that are the same score.
- `PASSED` means above the pass line in the set's `exam.toml`, in a whole `hold` or `all` sitting (no `--limit`). The
  exit code of a finished sitting is 0 only then, or for `--split dev`.
- `--scorecard FILE` records the result in a JSON list, one entry a feature, model and effort.

## Who answers

| `--by` | Cost | Needs |
| --- | --- | --- |
| `claude` | the subscription, no API money | Claude Code signed in on this machine; an API key in the environment is not used |
| `api` | the price printed first; `--yes` agrees to it, and the sitting stops at one and a half times that | `cloudflared access login https://models.ziyixi.science`, good for a week; the Router holds the key, the monthly caps and the record of every call |
| `hand` | none here | someone who writes `replies/<id>.txt` for each `requests/<id>.json`, such as a Claude session's subagents running on the model under exam; then `run.py score DIR` |

A sitting is a directory outside both repositories (`~/.cache/todofy-evals/`, or `--dir`). A reply that is there is not
asked again, so a sitting that stopped goes on with the same command. A request the model refused, cut off or answered
out of its format by `api` is not asked again either: its questions count as unanswered, as in production.

## A set

`exam.toml` names the scorer, the pass line and the usual size of an answer. `items.jsonl` has the questions,
`key.jsonl` the answers, with `"unsure": true` where the readers could not agree: such a question is asked and not
scored. [scoring.py](scoring.py) says what each scorer's key looks like:

| Scorer | For | The headline |
| --- | --- | --- |
| `choice` | one label a question | the share of accepted labels, and `recall.<label>` |
| `picks` | a shortlist from a numbered list | `found` (of what had to be listed) and `clean` (of what was listed) |
| `facts` | a short text | the texts with every fact, the right action and nothing wrong |
| `records` | facts extracted from a document | `found`, `clean`, and `refused` by the application's own validator |

`exam.py` is the adapter: it builds the requests production would send and reads the replies as production would, with
the application's own code, so an exam never tests a copy. [adapter.py](adapter.py) has what adapters share, such as
`Declared` for a feature in a `.prompt` file ([ai-kit](../../packages/ai-kit/README.md)), `app_code` for TypeScript and
`program` for Go, and [exams.py](exams.py) (`ask`) says what an adapter is asked.

A new feature gets a set in the same way: 50 questions or more, a pass line a little under what production's model
reaches, and a third of the questions or more held back.

Exams need Python 3.14, Node 26, `pnpm install` and `node proto/tools/ensure.mjs`; `private/evals/README.md` has the
commands of the sets that need more.
