# Owner sign-in, passkeys and credential checks

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: edge-auth, dashboard, infra, vault, ci
Check: owner: observe the next real re-login, a passkey-protected action and the vault comparison

## Sign-in and routes

- On a refused owner page load, verify that Access returns to the application. If the re-login page persists,
  compare its reason with Home's fixed diagnostic code per [edge-auth](../packages/edge-auth/SPEC.md).
  Keep any follow-up for a private client in its own repository.
- Check GitHub sign-in and an extension upload.

## Passkeys and credentials

- Registration of a second key requires proof with an existing key. The last key cannot be removed. Removing another
  requires proof. Check the activity shown on Home and in the next brief.
- Confirm proof is requested on plan activation, recovery, undo and closing or shelving a security or critical
  item. Deferral by 24 hours should not ask for proof.
- Check credential reports from Model Router, Mailsort, Recall, Personal MCP, Mail Hero, Storage and Todofy.
  The website relay is exempt until its entry is renamed ([follow-up](website-relay-vault-name.md)). Verify Home can
  compare the owner's vault fingerprints and route any stale-copy notice to the credential owner without recording
  values.
