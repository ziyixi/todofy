package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strconv"
)

// The intent: strict canonical decoding and its audience (contract "Intent"; fixtures/intent-cases.json).

// intentKeys are the intent's keys, exactly.
var intentKeys = []string{
	"bundle_bytes", "bundle_sha256", "epoch", "repository_id", "schema_version", "sequence", "source_sha",
}

// DetailIntent is the detail of every INTENT_INVALID that the intent's own bytes cause.
const DetailIntent = "intent"

// positivePattern is a JSON integer of 1 or more as plain decimal digits: no sign, leading zero, fraction or exponent.
// Sixteen digits hold MaxSafeInteger; the parse checks the bound itself.
var positivePattern = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)

// ParseIntent decodes the intent's exact bytes strictly: one JSON object with exactly intentKeys, each value of its
// type and range, and bytes equal to CanonicalIntent of the result. Any other input is INTENT_INVALID with detail
// "intent".
func ParseIntent(raw []byte) (Intent, error) {
	invalid := refuse(CodeIntentInvalid, DetailIntent)
	if len(raw) == 0 || len(raw) > MaxIntentBytes {
		return Intent{}, invalid
	}
	fields, err := decodeObject(raw)
	if err != nil || len(fields) != len(intentKeys) {
		return Intent{}, invalid
	}
	var intent Intent
	numbers := map[string]*int64{
		"bundle_bytes": &intent.BundleBytes, "epoch": &intent.Epoch, "schema_version": &intent.SchemaVersion,
		"sequence": &intent.Sequence,
	}
	texts := map[string]*string{
		"bundle_sha256": &intent.BundleSHA256, "repository_id": &intent.RepositoryID, "source_sha": &intent.SourceSHA,
	}
	for _, key := range intentKeys {
		value, ok := fields[key]
		if !ok {
			return Intent{}, invalid
		}
		if number, isNumber := numbers[key]; isNumber {
			ok = decodePositive(value, number)
		} else {
			ok = decodeJSONString(value, texts[key])
		}
		if !ok {
			return Intent{}, invalid
		}
	}
	if !intentInRange(intent) || !bytes.Equal(raw, CanonicalIntent(intent)) {
		return Intent{}, invalid
	}
	return intent, nil
}

// decodePositive reads a JSON integer from 1 to MaxSafeInteger written as plain digits.
func decodePositive(raw json.RawMessage, target *int64) bool {
	if !positivePattern.Match(raw) {
		return false
	}
	value, err := strconv.ParseInt(string(raw), 10, 64)
	if err != nil || value > MaxSafeInteger {
		return false
	}
	*target = value
	return true
}

// decodeJSONString reads a JSON string (never null, a number or anything else).
func decodeJSONString(raw json.RawMessage, target *string) bool {
	return len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, target) == nil
}

// intentInRange checks each decoded value's own rule.
func intentInRange(intent Intent) bool {
	return intent.SchemaVersion == 1 &&
		intent.BundleBytes <= MaxBundleBytes &&
		digitsPattern.MatchString(intent.RepositoryID) &&
		sourcePattern.MatchString(intent.SourceSHA) &&
		sha256Pattern.MatchString(intent.BundleSHA256)
}

// CanonicalIntent is the intent's canonical bytes: compact JSON in key order, no trailing newline.
func CanonicalIntent(intent Intent) []byte {
	raw, err := json.Marshal(intent) // The struct's fields are in key order.
	if err != nil {
		return nil
	}
	return raw
}

// Audience is the token audience for the intent's bytes exactly as received.
func Audience(raw []byte) string {
	digest := sha256.Sum256(raw)
	return AudiencePrefix + hex.EncodeToString(digest[:])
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
