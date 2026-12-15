package main

// The intent: strict canonical decoding and its audience (contract "Intent"; fixtures/intent-cases.json).

// intentKeys are the intent's keys, exactly.
var intentKeys = []string{
	"bundle_bytes", "bundle_sha256", "epoch", "repository_id", "schema_version", "sequence", "source_sha",
}

// ParseIntent decodes the intent's exact bytes strictly: one JSON object with exactly intentKeys, each value of its
// type and range, and bytes equal to CanonicalIntent of the result. Any other input is INTENT_INVALID with detail
// "intent".
func ParseIntent(raw []byte) (Intent, error) {
	// TODO(WP1): size cap, decode via map[string]json.RawMessage with UseNumber, exact key set, per-key checks
	// (digitsPattern, sourcePattern, sha256Pattern, 1..MaxSafeInteger, bundle_bytes ≤ MaxBundleBytes), then
	// bytes.Equal(raw, CanonicalIntent(intent)).
	return Intent{}, errNotImplemented
}

// CanonicalIntent is the intent's canonical bytes: compact JSON in key order, no trailing newline.
func CanonicalIntent(intent Intent) []byte {
	// TODO(WP1): json.Marshal (the struct's fields are in key order).
	return nil
}

// Audience is the token audience for the intent's bytes exactly as received.
func Audience(raw []byte) string {
	// TODO(WP1): AudiencePrefix + lowercase hex SHA-256 of raw.
	return ""
}

// IntentPoint is the intent's place in the order.
func IntentPoint(intent Intent) Point {
	return Point{
		BundleSHA256: intent.BundleSHA256,
		Epoch:        intent.Epoch,
		Sequence:     intent.Sequence,
		SourceSHA:    intent.SourceSHA,
	}
}
