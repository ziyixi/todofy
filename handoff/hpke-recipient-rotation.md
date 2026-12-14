# HPKE MLKEM768-X25519 recipient key rotation

Branch: none
Status: follow-up
Updated: 2026-12-14
Area: infra
Check: owner: rotate VPS_BOOTSTRAP_CERT to HPKE public key, store private key in vault, and verify one no-change Infra apply export

## Remaining

1. On the owner machine, generate an HPKE `MLKEM768-X25519` key pair with
   `bazel run //tools/hpke-tool -- keygen --pub /tmp/recipient.pub.pem --priv /tmp/recipient.priv.pem` (note the printed
   SHA-256 `fingerprint=...`).
2. Store the public key PEM in GitHub repository variable `VPS_BOOTSTRAP_CERT`, and store the private key PEM in-place
   in the recovery vault (`platform/handoff_recipient_key`), then securely delete the temporary key files.
3. Dispatch one no-change `Infra apply` (`expect: none`, `export_handoff: true`, `export_recipient_sha256: <fingerprint>`)
   and verify one downloaded `.hpke` artifact decrypts locally with
   `bazel run //tools/hpke-tool -- decrypt --priv <key> --in platform-bootstrap.hpke`.

Archive this file once 1–3 are completed.
