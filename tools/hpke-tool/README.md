# HPKE Credential Handoff Tool (`tools/hpke-tool`)

Zero-dependency RFC 9180 HPKE envelope tool using Go's standard library `crypto/hpke`
(`MLKEM768-X25519` + `HKDF-SHA256` + `AES-256-GCM`). Both CI credential export
(`infra/scripts/platform_export.py`) and local owner decryption use this binary.

## Owner commands

```bash
# Generate a new MLKEM768-X25519 recipient key pair (0600 private key, prints SHA-256 fingerprint):
bazel run //tools/hpke-tool -- keygen --pub /path/to/recipient.pub.pem --priv /path/to/recipient.priv.pem

# Print the SHA-256 fingerprint of a recipient public key (for Infra apply's export_recipient_sha256):
bazel run //tools/hpke-tool -- fingerprint --pub /path/to/recipient.pub.pem

# Decrypt a downloaded *.hpke artifact locally:
bazel run //tools/hpke-tool -- decrypt --priv /path/to/recipient.priv.pem --in platform-bootstrap.hpke
```
