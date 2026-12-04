# Pin the private routine release scope for the cluster identity

Branch: claude/release-scope-pin-1796376526
Status: blocked
Updated: 2026-12-04

## Done

- The `private` gitlink points at the private change that declares the routine release scope of the Actions
  cluster identity and rehearses it while cluster-admin remains. Nothing loses access with this pin.

## Remaining

- The private change merges on its `main`; then the gitlink moves to that merge, so the `pin` job passes.
- The pin pull request opens only in its agreed slot among today's pins; it releases the private application.
- After release: `k3s-plan`, then `k3s-apply` of the release scope directory from `Private operations`; the
  next releases show `PRIVATE_DIAGNOSTIC=K3S,SCOPE,REHEARSAL`.

## Merge order

After the other pins queued for today. Its merge runs a private release; merge on a weekday outside the private
release admission windows and the private application's busy hours.

## Evidence

- Pending: branch run of the private checks on the private change.

## After release

- Rollback: a pin back to the previous private revision; the release scope objects are additive while cluster-admin
  remains.
