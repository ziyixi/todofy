package main

import "time"

// The trust policy (contract "Trust policy"; fixtures/policy-*.json).

// Allowed events per kind.
var (
	productionEvents = []string{"push", "workflow_dispatch"}
	drillEvents      = []string{"push", "schedule", "workflow_dispatch"}
)

// ParsePolicy decodes a policy file strictly (every key, no other) and validates it; anything else is
// POLICY_INVALID.
func ParsePolicy(raw []byte) (Policy, error) {
	// TODO(WP1): decodeOne strict with an exact key count check, then Validate.
	return Policy{}, errNotImplemented
}

// Validate checks the fixed values and the kind's shape: production pins vps-host.yml and ci.yml on refs/heads/main,
// environment production and exactly productionEvents; drill pins vps-drill.yml at its own refs/heads/ branch for
// both refs, no environment and a non-empty sorted subset of drillEvents.
func (p Policy) Validate() error {
	// TODO(WP1)
	return errNotImplemented
}

// CheckClaims is check 5: each claim equals the policy's value in the contract's order (iss, aud, repository_id,
// repository, job_workflow_ref, workflow_ref, ref, ref_type, environment, event_name, runner_environment), then sha
// and job_workflow_sha equal the intent's source_sha (source_sha), then iat is at most MaxIATAheadSeconds after now
// (iat). Every failure is INTENT_INVALID with that name as detail.
func CheckClaims(policy Policy, claims Claims, intent Intent, audience string, now time.Time) error {
	// TODO(WP1)
	return errNotImplemented
}

// CheckBundlePolicy is bundle rule 5's policy part: raw is a valid policy (else BUNDLE_INVALID, policy_invalid) of the
// installed policy's kind (policy_kind) and the intent's epoch (policy_epoch).
func CheckBundlePolicy(raw []byte, intent Intent, installed Policy) (Policy, error) {
	// TODO(WP1)
	return Policy{}, errNotImplemented
}

// ReadInstalledPolicy reads the installed policy, root's file; unreadable or invalid is HOST_STATE_INVALID.
func ReadInstalledPolicy(paths Paths, ids IDs) (Policy, error) {
	// TODO(WP1): readRootFile(paths.AgentPolicy, ids, MaxSmallFile) then ParsePolicy, mapping every error to
	// HOST_STATE_INVALID (detail "policy").
	return Policy{}, errNotImplemented
}
