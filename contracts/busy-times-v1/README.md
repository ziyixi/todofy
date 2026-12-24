# Busy times v1

`busy-times-v1` is a list of the times at which a release unit is in use, so that its release can keep clear of them.
The unit's own Worker writes it as one JSON object to its private bucket; the shared Worker release reads it right
before a rollout ([`tools/cloud-release/busy_times.py`](../../tools/cloud-release/busy_times.py)). Which unit has one,
the object's place and how many minutes around each time count are in [`config/deploy.toml`](../../config/deploy.toml)
(`[[busy]]`); what a release does then is in [CI/CD](../../docs/ci-cd.md#busy-times).

The only producer is Personal MCP ([`personal-mcp/worker/src/busy-times.ts`](../../personal-mcp/worker/src/busy-times.ts)):
the times at which the assistant's alarms ring, and those its scheduled tasks are due at.

| Field | Meaning |
| --- | --- |
| `format` | `busy-times-v1`; a reader refuses any other |
| `written_at` | When the object was written, in UTC. The producer writes it again at least every two days, changed or not, so an older one says that it stopped |
| `times` | At most 500 entries of either form below, in no meaningful order. An empty list means never busy |
| `times[].time`, `time_zone`, `days` | A clock time (`HH:MM`) in an IANA time zone, `daily` or on the listed weekdays (`Sun` to `Sat`) |
| `times[].at` | One instant, in UTC |

The list says when, never what: no task, channel or person. A clock time that a change to or from summer time skips or
repeats stands for both instants it can mean. A producer may leave out an `at` once its busy time is surely over.
Unknown fields are ignored; an unknown form of entry makes the whole list invalid, because a time it leaves out would
otherwise be lost without a word.

[`fixtures/busy-times.json`](fixtures/busy-times.json) is the object Personal MCP writes for a synthetic registry (its
test builds it), and the release's test reads the same file.
