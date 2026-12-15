package main

import (
	"bytes"
	"testing"
)

// intentCase is one row of fixtures/intent-cases.json.
type intentCase struct {
	Name     string `json:"name"`
	Intent   string `json:"intent"`
	Want     string `json:"want"`
	Audience string `json:"audience"`
}

// intentCases reads fixtures/intent-cases.json.
func intentCases(t testing.TB) []intentCase {
	t.Helper()
	var file struct {
		Cases []intentCase `json:"cases"`
	}
	fixtureJSON(t, "intent-cases.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no intent cases")
	}
	return file.Cases
}

// Every case of fixtures/intent-cases.json: ParseIntent's answer and, for accepted intents, the audience, the
// canonical bytes and the order point.
func TestIntentCases(t *testing.T) {
	for _, tc := range intentCases(t) {
		t.Run(tc.Name, func(t *testing.T) {
			intent, err := ParseIntent([]byte(tc.Intent))
			got := errorCode(err)
			if got.Code != tc.Want {
				t.Fatalf("answer %+v, want %q", got, tc.Want)
			}
			if err != nil {
				if got.Detail != DetailIntent || intent != (Intent{}) {
					t.Fatalf("refusal %+v with %+v", got, intent)
				}
				return
			}
			if !bytes.Equal(CanonicalIntent(intent), []byte(tc.Intent)) {
				t.Fatal("accepted bytes are not canonical")
			}
			if audience := Audience([]byte(tc.Intent)); audience != tc.Audience {
				t.Fatalf("audience %s, want %s", audience, tc.Audience)
			}
			point := IntentPoint(intent)
			if point.Epoch != intent.Epoch || point.Sequence != intent.Sequence || point.SourceSHA != intent.SourceSHA {
				t.Fatalf("point %+v", point)
			}
		})
	}
}

// The fixture intent decodes to its fields, and bytes beyond the cap are refused before decoding.
func TestIntentFixtureFields(t *testing.T) {
	raw := fixtureBytes(t, "intent.json")
	intent, err := ParseIntent(raw)
	if err != nil {
		t.Fatal(err)
	}
	if intent.Epoch != 1 || intent.Sequence != 4242 || intent.RepositoryID != "123456789" ||
		intent.BundleBytes != 1048576 || intent.SchemaVersion != 1 {
		t.Fatalf("intent %+v", intent)
	}
	if !sha256Pattern.MatchString(Audience(raw)[len(AudiencePrefix):]) {
		t.Fatal("audience is not the prefix and a lowercase SHA-256")
	}
	oversize := append(bytes.Repeat([]byte(" "), MaxIntentBytes), raw...)
	if _, err := ParseIntent(oversize); errorCode(err).Code != CodeIntentInvalid {
		t.Fatalf("oversize: %v", err)
	}
}
