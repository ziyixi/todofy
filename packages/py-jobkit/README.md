# py-jobkit

`jobkit.py`: the standard-library helpers the VPS's batch jobs share (CronJobs, one-shot Jobs and the tools that read
their output). It is one module with no third-party imports, written to Python 3.10 syntax, so a job that runs from a
ConfigMap can mount it next to its own script and run on its image's Python; the platform image ships it at
`/opt/personal-cloud/app/jobkit.py`, beside `personal_cloud`.

## What it holds

- **Failure codes:** `FAILURE_CODES` (code → one line of meaning) holds jobkit's own codes; a job adds its own with
  `declare_codes` when its module loads. `JobError(code)` refuses a code nobody declared, and a code declared twice
  must mean the same thing. A code is the only failure text a job logs.
- **Events:** `emit` writes one JSON line. `run(main, job=...)` wraps a job's main: `started`, then `done` with its
  counts or `failed` with a code, each with the job's name and `duration_ms`. SIGTERM (Kubernetes at
  `activeDeadlineSeconds`) is `deadline`; any unexpected exception is `internal`, never its text. Exit 1 on failure.
- **Secrets:** `secret(name)` reads the variable `name`, or the file `<NAME>_FILE` names; never the command line.
- **HTTP:** `request` sends `User-Agent: personal-cloud-job/1` (Cloudflare answers Python's default agent with error
  1010 before a Worker sees the request), a timeout on every attempt, a bounded body, and at most `attempts` tries of
  a retryable answer (0, 429, 5xx gateway codes), waiting Retry-After or 4, 8, 16 s. Status 0 is no answer: a network
  failure, a timeout or a body the connection cut short. It never follows a redirect (the 3xx is the answer), so a key
  never goes anywhere else.
- **Storage:** `StorageObjects(origin, key)` is one Storage namespace through its machine routes
  ([storage-objects-v1](../../contracts/storage-objects-v1/README.md)): `put` collects objects into create-only
  batches (32 objects, 24 MiB, the batch header under 8,192 bytes; `alone=True` sends one by itself), `flush`, `keys`
  (list pages, bounded), and `read` with a byte limit. It counts objects, bytes, batches, reads and read bytes.

## Users

The platform backup (`platform/src/personal_cloud/backup`): its `BackupError` is `JobError`, its codes are declared
in `export.py`, `UploadStore` is a `StorageObjects` that sends each manifest alone, and `personal-cloud restore`
reads through `StorageObjects`. The clean-host drill (`tools/vps-bootstrap/drill`) reads the same way.

## Checks

`bazel test //packages/py-jobkit:check`: ruff, and unit tests that run every path against a fake transport and one
loopback HTTP server, plus a check that the module imports only the standard library and parses as Python 3.10.
