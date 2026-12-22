# Operations channel

This package is the platform runtime's signed operations: the API (`commands.go`), the worker that does them
(`worker.go`) and the SQLite file they are kept in (`ledger.go`). It releases nothing: [Flux](../../flux/README.md)
does. On a host from when this daemon released the services, the SQLite file also holds that time's releases, which
nothing reads.

<a id="operations-channel"></a>

The daemon answers `platform.ops.v1` (`proto/platform/ops/v1`) under `/api/ops/v1/`: Home starts one operation from a
closed list and reads its outcome. The channel never reads or changes a Kubernetes object.

- Authority: the prefix's own Access application at the edge, then the operations bearer `PLATFORM_OPS_TOKEN`
  before any request byte is read, then an Ed25519 signature of the request's other fields (sorted, compact wire
  JSON) by a key from `PLATFORM_OPS_PUBLIC_KEYS` (`{"<key_id>": "<unpadded base64url raw public key>"}`, at most
  four). The daemon decodes the body and encodes it again to get the signed bytes, so key order and whitespace in the
  body do not matter, and a body with a value the codec writes differently (for example `expires_at` with a `.000`
  fraction) fails as a wrong signature (`SIGNATURE_INVALID`). The VPS holds public keys only.
- Freshness: `expires_at` is in the future and at most ten minutes ahead. A nonce is spent once (`ops_nonces`);
  the same nonce with the same signed fields answers the operation it started, and the operation's id is its nonce.
- Execution: one worker runs accepted operations in order, and a request while one is open is refused `busy`. A
  restart never starts an interrupted operation again (`interrupted`). `newsletter_notion_reconcile` and
  `newsletter_notion_retry` call Newsletter's `/internal/ops/notion/reconcile` and `/internal/ops/notion/retry` with
  `NEWSLETTER_OPS_TOKEN`; Newsletter decides what to change ([Notion](../../../newsletter/docs/notion.md)).
  Receipts (`ops_receipts`) keep fixed outcome codes and Newsletter's counts only. Newsletter answers at the latest
  150 s after a call arrives and the daemon waits 180 s (`newsletter_ops` in `platform/app.toml`), so a slow Notion
  gives a receipt with counts, not `newsletter_unavailable`. A receipt the ledger could not write is written again
  before the next operation is claimed, without calling Newsletter again.
- Retention: spent nonces one day after they expire and finished receipts for 90 days, pruned on the next request,
  in the daemon's SQLite file.
- The channel is off until `PLATFORM_OPS_TOKEN` is set. Then every operations setting must be valid, and both
  operations tokens distinct from each other and from the monitor credential; otherwise the daemon starts with the
  channel off and reports `ops_channel: invalid` in its node status (Fleet raises `ops_channel_invalid` for Home). The
  daemon's manifest references the three settings as optional Secret keys.
- Enabling: the owner adds `PLATFORM_OPS_TOKEN` and `PLATFORM_OPS_PUBLIC_KEYS` to the existing `platform-settings`
  Secret and `NEWSLETTER_OPS_TOKEN` to `newsletter-settings` by hand, and keeps them in the private bootstrap input
  (`platform_env`, `newsletter_env`): `tools/vps-bootstrap` carries them into the same Secrets on a rebuild and
  refuses values the daemon or Newsletter would refuse. Pods read the keys when they start: restart Newsletter, then
  `platform-runtime`. Check the values first (each token 24 to 512 characters without whitespace, the keys as
  above): with `PLATFORM_OPS_TOKEN` set, an invalid or missing setting keeps only the operations channel off (the
  status API keeps serving) and raises `ops_channel_invalid` on Home. Fix the setting and restart
  `platform-runtime`.
- Shutdown: the worker claims nothing more, and the daemon waits up to 30 s for the operation under way. One that needs
  longer is recorded `interrupted` on the next start.

`ops_test.go` covers signatures, expiry, replay, the closed list, receipts and restarts with generated keys and a fake
Newsletter; `platform/faults/operations.fault.test.ts` runs the real program while Newsletter hangs or answers with
nonsense, the disk is full and the process is killed. Neither proves the Access application, Home's signer or a live
Newsletter call.

`PLATFORM_STATE_DIR` defaults to `/var/lib/personal-cloud`. The SQLite file and its WAL/SHM are mode 0600. Credentials
come only from environment variables.
