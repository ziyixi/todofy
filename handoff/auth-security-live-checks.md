# Owner sign-in, passkeys and credential checks

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: edge-auth, dashboard, infra, vault, ci
Check: owner: observe the next real re-login, a passkey-protected action and the vault comparison

## Sign-in and routes

- On a refused owner page load, verify that Access returns to the application. If the re-login page persists,
  compare its reason with Home's fixed diagnostic code per [edge-auth](../packages/edge-auth/SPEC.md).
  Keep any follow-up for a private client in its own repository.
- Review the recorded Access and tunnel changes against the intended in-place updates before considering any
  further apply. Check GitHub sign-in, the hosted connector tool list, an extension upload and the release probe.
  Confirm the recorded gateway client digest matches the image's configuration, inference works through the
  Router and Fleet has no `ops_channel_invalid`.

## Passkeys and credentials

- Check that the status response omits recovery and the registration window is production-scoped. Registration
  of a second key requires proof with an existing key. The last key cannot be removed. Removing another requires
  proof. Check the activity shown on Home and in the next brief.
- Confirm proof is requested on plan activation, recovery, undo and closing or shelving a security or critical
  item. Deferral by 24 hours should not ask for proof.
- Check credential reports from Model Router, Mailsort, Recall, Personal MCP, Mail Hero, Storage and Todofy.
  The website is exempt. Verify Home can compare the owner's vault fingerprints and route any stale-copy
  notice to the credential owner without recording values.
