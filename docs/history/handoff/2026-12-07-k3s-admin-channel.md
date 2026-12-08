# Give cluster-wide changes their own administration workflow

Branch: claude/k3s-admin-channel-1796683517
Status: merged
Archived: 2026-12-07

## Why

Once the private `k3s-cutover` removes the release identity's cluster-admin, a new application still needs
cluster-wide objects (its namespace and its part of the private release scope). The owner chose a dedicated
administration workflow over host-only steps: only its own job maps to the cluster's administration user.

## Done

- `.github/workflows/private-admin.yml`: dispatch-only, main only, environment `production`, `contents: read`,
  `checks: read` and `id-token: write`; its own job (no reusable call) checks out the pinned private source and runs
  `k3s-check`, `k3s-plan` or `k3s-apply` of the private release scope's directory, with the cluster settings and the
  private key alone. The public log shows the plan result, fixed diagnostics and the exit status.
- `tools/bazel/ci/private_diagnostics.py`: the `administration` scope (`PRIVATE_DIAGNOSTIC=K3S,SCOPE,ADMINISTRATION`),
  and the check's comparison of the issued token with the cluster's policy (`K3S,CLAIMS,MATCH` or `MISMATCH`,
  `K3S,CLAIMS,ADMINISTRATOR`, and `K3S,CLAIMS,<RULE>_MISMATCH` for each rule that did not match; never a value), so
  the real token's claims are confirmed before the owner's one-time handoff.
- `docs/ci-cd.md` lists the workflow.
- Tests: the workflow's triggers, permissions, secrets and that no other workflow names it; its step runs only its
  three operations, keeps the private output in the runner file and reports the scope.

## After merge

This PR pins the private change that maps this workflow to the administration user. The owner then runs the trust
handoff once; this workflow's `k3s-check` must then show `K3S,CLAIMS,MATCH`, `K3S,CLAIMS,ADMINISTRATOR` and
`K3S,SCOPE,ADMINISTRATION`. The private follow-up, `k3s-cutover`, is tracked in the private repository.
