# Operations channel

This package holds the platform runtime's signed operations (`ops_commands.py`), the SQLite file they are kept in
(`store.py`) and the read-only Kubernetes client of the [status API](../status_daemon/README.md) (`kubernetes.py`). It
releases nothing: [Flux](../../../flux/README.md) does. On a host from when this daemon released the services, the
SQLite file also holds that time's releases, which nothing reads.

<a id="operations-channel"></a>

The daemon answers `platform.ops.v1` (`proto/platform/ops/v1`) under `/api/ops/v1/`: Home starts
one operation from a closed list and reads its outcome. `ops_commands.py` never reads or changes a Kubernetes object.

- Authority: the prefix's own Access application at the edge, then the operations bearer `PLATFORM_OPS_TOKEN`
  before any request byte is read, then an Ed25519 signature of the request's other fields (sorted, compact wire
  JSON) by a key from `PLATFORM_OPS_PUBLIC_KEYS` (`{"<key_id>": "<unpadded base64url raw public key>"}`, at most
  four). The daemon decodes the body and encodes it again: a body whose field values the codec would rewrite (for
  example `expires_at` with a `.000` fraction) is `INVALID_ARGUMENT`, not a bad signature. Key order and whitespace
  in the body do not matter; the signature covers the canonical bytes. The VPS holds public keys only.
- Freshness: `expires_at` is in the future and at most ten minutes ahead. A nonce is spent once (`ops_nonces`);
  the same nonce with the same signed fields answers the operation it started, and the operation's id is its nonce.
- Execution: one worker runs accepted operations in order, and a request while one is open is refused `busy`. A
  restart never starts an interrupted operation again (`interrupted`). `newsletter_notion_reconcile` and
  `newsletter_notion_retry` call Newsletter's `/internal/ops/notion/reconcile` and `/internal/ops/notion/retry` with
  `NEWSLETTER_OPS_TOKEN`; Newsletter decides what to change ([Notion](../../../../newsletter/docs/notion.md)).
  Receipts (`ops_receipts`) keep fixed outcome codes and Newsletter's counts only. Newsletter answers at the latest
  150 s after a call arrives and the daemon waits 180 s, so a slow Notion gives a receipt with counts, not
  `newsletter_unavailable`. A receipt the ledger could not write is written again before the next operation is
  claimed, without calling Newsletter again.
- Retention: spent nonces one day after they expire and finished receipts for 90 days, pruned on the next request,
  in the daemon's SQLite file.
- The channel is off until `PLATFORM_OPS_TOKEN` is set. Then every operations setting must be valid, and both
  operations tokens distinct from each other and from the send and monitor credentials; otherwise the daemon
  starts with the channel off and reports `ops_channel: invalid` in its node status (Fleet raises `ops_channel_invalid`
  for Home). The daemon's manifest references the three settings as optional Secret keys.
- Enabling: the owner adds `PLATFORM_OPS_TOKEN` and `PLATFORM_OPS_PUBLIC_KEYS` to the existing `platform-settings`
  Secret and `NEWSLETTER_OPS_TOKEN` to `newsletter-settings` by hand, and keeps them in the private bootstrap input
  (`platform_env`, `newsletter_env`): `tools/vps-bootstrap` carries them into the same Secrets on a rebuild and
  refuses values the daemon or Newsletter would refuse. Pods read the keys when they start: restart Newsletter, then
  `platform-runtime`. Check the values first (each token 24 to 512 characters without whitespace, the keys as
  above): with `PLATFORM_OPS_TOKEN` set, an invalid or missing setting keeps only the operations channel off (the
  status API keeps serving) and raises `ops_channel_invalid` on Home. Fix the setting and restart
  `platform-runtime`.
- Shutdown: the worker stops claiming, then it is joined. An operation
  still running is recorded `interrupted` on the next start.

`tests/deployment/test_ops_commands.py` covers signatures, expiry, replay, the whitelist, receipts and restart with
generated keys and a fake Newsletter. It does not prove the Access application,
Home's signer or a live Newsletter call.

`PLATFORM_STATE_DIR` defaults to `/var/lib/personal-cloud`. The SQLite file and its WAL/SHM are mode 0600. The daemon runs
as a Kubernetes workload from the Platform image and only reads the cluster. Credentials come only from environment variables. Token, schema and configuration errors fail startup; an
unavailable dependency does not restart it.
