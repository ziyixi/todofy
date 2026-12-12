# Mac Tasks app: no Keychain prompt after updates

Branch: claude/project-thread-pidcuk
Status: merged
Archived: 2026-12-11

After the first Sparkle update (1.0.2517 to 1.0.2534) macOS asked for the login password before the app could read its
credential: the app is signed with its own certificate, so the Keychain tied the item to the old build's code hash.

## Done

- `CredentialStore` (TasksKit `Connection.swift`) reads and writes the item through `/usr/bin/security`, which creates
  it and stays on its access list across app updates. The value is base64 of the credential JSON, written over a pipe.
- An item an earlier build wrote with the Security framework is read once, moved, and deleted.
- `CredentialStoreTests`: decoding, and a round trip through the real tool when `TASKS_KEYCHAIN_TEST=1`.

## Remaining

- The owner chose no prompt (2026-12-11). The release that carries this asks once more while it moves the old item;
  the update after it should need no password.
