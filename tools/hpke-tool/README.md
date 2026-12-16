# HPKE Credential Handoff Tool (`tools/hpke-tool`)

Zero-dependency RFC 9180 HPKE envelope tool using Go's standard library `crypto/hpke`
(`MLKEM768-X25519` + `HKDF-SHA256` + `AES-256-GCM`). Both CI credential export
(`infra/scripts/platform_export.py`) and local owner decryption use this binary; a private application's image carries
it too, which is why its target is public.

## Commands

The owner's recipient private key never needs a file: `keygen --priv -` writes it to stdout for a pipe into the vault,
and `public` and `decrypt` read it back on stdin. Build once and call the binary by its absolute path (`bazel run`
starts in the runfiles directory, where relative paths point elsewhere):

```bash
bazel build //tools/hpke-tool
HPKE="$PWD/$(bazel cquery --output=files //tools/hpke-tool 2>/dev/null)"
"$HPKE" fingerprint --pub recipient.pub.pem
```

| Command                                | stdout                       | stderr                         |
| -------------------------------------- | ---------------------------- | ------------------------------ |
| `keygen --priv -`                      | the new private key PEM      | `fingerprint=<hex>` (one line) |
| `public --priv <file or ->`            | the matching public key PEM  | `fingerprint=<hex>` (one line) |
| `fingerprint --pub <file or ->`        | `<hex>`                      | nothing                        |
| `encrypt --pub <file> --in … --out …`  | the envelope with `--out -`  | nothing                        |
| `decrypt --priv <file> --in … --out …` | the plaintext with `--out -` | nothing                        |
| `keygen --pub <file> --priv <file>`    | `fingerprint=<hex>`          | nothing                        |

- `<hex>` is the lowercase SHA-256 of the raw public key bytes, the value Infra apply's `export_recipient_sha256`
  takes ([infra README](../../infra/README.md#apply-p4)). `public` prints the same fingerprint `keygen` did, so a
  stored key can be checked against the production environment variable `VPS_BOOTSTRAP_CERT`.
- `keygen --priv -` refuses, before it generates anything, when stdout is a terminal or another character device
  (`/dev/null` too): pipe it into the vault. It takes no `--pub`; derive the public key with `public --priv -`.
- `public` tolerates whitespace around the PEM and prints nothing of the private key, not even in an error
  (`invalid private key`).
- `--in` and `--out` default to `-` (stdin, stdout). `decrypt` reads the private key from a path; `--priv /dev/stdin`
  reads it from a pipe.
- The file mode `keygen --pub <file> --priv <file>` (0600 private key, created exclusively) is for tests and
  throwaway keys.
- An error goes to stderr with exit status 1. Inputs are capped at 16 MiB.

The commands that store, read or rotate the owner's vaulted key belong to the private runbook, not this repository.
