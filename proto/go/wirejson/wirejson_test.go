package wirejson_test

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/proto/go/wirejson"
	kvpb "github.com/ziyixi/todofy/proto/kvstore/v1"
	testpb "github.com/ziyixi/todofy/proto/prototest/v1"
	storagepb "github.com/ziyixi/todofy/proto/storage/objects/v1"
	"google.golang.org/protobuf/proto"
)

type profileFile struct {
	Cases []profileCase `json:"cases"`
}

type profileCase struct {
	Name         string          `json:"name"`
	Message      string          `json:"message"`
	Strict       bool            `json:"strict"`
	Input        json.RawMessage `json:"input"`
	Wire         json.RawMessage `json:"wire"`
	Unrecognized []string        `json:"unrecognized"`
	Error        bool            `json:"error"`
}

func newTestMessage(t *testing.T, fullName string) proto.Message {
	t.Helper()
	switch fullName {
	case "prototest.v1.TaskIntent":
		return &testpb.TaskIntent{}
	case "prototest.v1.TaskIntentRef":
		return &testpb.TaskIntentRef{}
	case "prototest.v1.TaskIntentResult":
		return &testpb.TaskIntentResult{}
	case "prototest.v1.Book":
		return &testpb.Book{}
	case "prototest.v1.BookCard":
		return &testpb.BookCard{}
	case "prototest.v1.Parcel":
		return &testpb.Parcel{}
	case "prototest.v1.Label":
		return &testpb.Label{}
	case "prototest.v1.Note":
		return &testpb.Note{}
	default:
		t.Fatalf("unknown prototest message %q", fullName)
		return nil
	}
}

func compactJSON(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var buf bytes.Buffer
	writeNormalizedToken(t, dec, &buf)
	return buf.String()
}

func writeNormalizedToken(t *testing.T, dec *json.Decoder, buf *bytes.Buffer) {
	t.Helper()
	tok, err := dec.Token()
	if err != nil {
		t.Fatalf("read expected wire token: %v", err)
	}
	switch v := tok.(type) {
	case json.Delim:
		if v == '{' {
			buf.WriteByte('{')
			first := true
			for dec.More() {
				if !first {
					buf.WriteByte(',')
				}
				first = false
				keyTok, err := dec.Token()
				if err != nil {
					t.Fatalf("read expected object key: %v", err)
				}
				writeUTF8String(t, buf, keyTok.(string))
				buf.WriteByte(':')
				writeNormalizedToken(t, dec, buf)
			}
			if _, err := dec.Token(); err != nil {
				t.Fatalf("read closing brace: %v", err)
			}
			buf.WriteByte('}')
		} else if v == '[' {
			buf.WriteByte('[')
			first := true
			for dec.More() {
				if !first {
					buf.WriteByte(',')
				}
				first = false
				writeNormalizedToken(t, dec, buf)
			}
			if _, err := dec.Token(); err != nil {
				t.Fatalf("read closing bracket: %v", err)
			}
			buf.WriteByte(']')
		}
	case string:
		writeUTF8String(t, buf, v)
	case json.Number:
		buf.WriteString(v.String())
	case bool:
		if v {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case nil:
		buf.WriteString("null")
	default:
		t.Fatalf("unexpected token %T", tok)
	}
}

func writeUTF8String(t *testing.T, buf *bytes.Buffer, s string) {
	t.Helper()
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		t.Fatalf("encode string: %v", err)
	}
	out := bytes.TrimSuffix(tmp.Bytes(), []byte("\n"))
	buf.Write(out)
}

func locateCasesFile(t *testing.T) string {
	t.Helper()
	if env := os.Getenv("WIRE_PROFILE_CASES"); env != "" {
		if !filepath.IsAbs(env) && os.Getenv("TEST_SRCDIR") != "" {
			return filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("TEST_WORKSPACE"), env)
		}
		return env
	}
	return filepath.Join("..", "..", "testdata", "wire-profile-cases.json")
}

func TestWireProfileCases(t *testing.T) {
	raw, err := os.ReadFile(locateCasesFile(t))
	if err != nil {
		t.Fatalf("read cases file: %v", err)
	}
	var suite profileFile
	if err := json.Unmarshal(raw, &suite); err != nil {
		t.Fatalf("parse cases file: %v", err)
	}
	if len(suite.Cases) < 34 {
		t.Fatalf("expected at least 34 wire profile cases, got %d", len(suite.Cases))
	}
	seen := make(map[string]bool, len(suite.Cases))
	for _, tc := range suite.Cases {
		if seen[tc.Name] {
			t.Fatalf("duplicate test case name %q", tc.Name)
		}
		seen[tc.Name] = true
		t.Run(tc.Name, func(t *testing.T) {
			msg := newTestMessage(t, tc.Message)
			res, err := wirejson.Unmarshal(tc.Input, msg, wirejson.ReadOptions{Strict: tc.Strict})
			if tc.Error {
				if err == nil {
					t.Fatalf("expected WireJson error for %s, got nil", tc.Name)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected Unmarshal error: %v", err)
			}
			if !slices.Equal(res.Unrecognized, tc.Unrecognized) {
				t.Fatalf("unrecognized mismatch: got %v, want %v", res.Unrecognized, tc.Unrecognized)
			}
			got, err := wirejson.Marshal(msg, wirejson.WriteOptions{
				Lenient:   !tc.Strict,
				KeyOrders: res.KeyOrders,
			})
			if err != nil {
				t.Fatalf("unexpected Marshal error: %v", err)
			}
			want := compactJSON(t, tc.Wire)
			if string(got) != want {
				t.Fatalf("wire bytes mismatch:\ngot:  %s\nwant: %s", string(got), want)
			}
		})
	}
}

func TestKeepOrderFailsClosedWithoutExplicitOrders(t *testing.T) {
	tracking := "AB1234"
	parcel := &testpb.Parcel{
		Status:     testpb.Parcel_STATUS_SENT,
		Code:       "box_1",
		TrackingId: &tracking,
		Attempts:   1,
		Weights:    map[string]float64{"base": 1.0},
		Notes:      map[string]string{"zeta": "last", "alpha": "first", "10": "ten", "2": "two"},
	}

	if _, err := wirejson.Marshal(parcel, wirejson.WriteOptions{}); err == nil {
		t.Fatal("expected Marshal to fail closed when KeyOrders is nil for non-empty keep_order map")
	}

	partialOrders := wirejson.NewKeyOrders()
	partialOrders.Set("notes", []string{"zeta", "alpha"})
	if _, err := wirejson.Marshal(parcel, wirejson.WriteOptions{KeyOrders: partialOrders}); err == nil {
		t.Fatal("expected Marshal to fail closed when KeyOrders is missing keys")
	}

	dupOrders := wirejson.NewKeyOrders()
	dupOrders.Set("notes", []string{"zeta", "zeta", "10", "2"})
	if _, err := wirejson.Marshal(parcel, wirejson.WriteOptions{KeyOrders: dupOrders}); err == nil {
		t.Fatal("expected Marshal to fail closed on duplicate keys in KeyOrders")
	}

	orders := wirejson.NewKeyOrders()
	orders.Set("weights", []string{"base"})
	orders.Set("notes", []string{"zeta", "10", "alpha", "2"})
	got, err := wirejson.Marshal(parcel, wirejson.WriteOptions{KeyOrders: orders})
	if err != nil {
		t.Fatalf("expected Marshal with explicit KeyOrders to succeed, got %v", err)
	}
	wantSub := `"notes":{"2":"two","10":"ten","zeta":"last","alpha":"first"}`
	if !strings.Contains(string(got), wantSub) {
		t.Fatalf("expected array-index-first + explicit order %s, got %s", wantSub, string(got))
	}

	// Empty keep_order map needs no KeyOrders handle (weights still non-empty so pass weights order only).
	parcel.Notes = nil
	onlyWeights := wirejson.NewKeyOrders()
	onlyWeights.Set("weights", []string{"base"})
	if _, err := wirejson.Marshal(parcel, wirejson.WriteOptions{KeyOrders: onlyWeights}); err != nil {
		t.Fatalf("empty keep_order map should marshal without its own KeyOrders entry, got %v", err)
	}
}

func TestRejectsDuplicateJSONKeys(t *testing.T) {
	raw := []byte(`{"title":"a","title":"b"}`)
	if _, err := wirejson.Unmarshal(raw, &testpb.Note{}, wirejson.ReadOptions{Strict: true}); err == nil {
		t.Fatal("expected duplicate JSON key to be rejected in strict mode")
	}
	if _, err := wirejson.Unmarshal(raw, &testpb.Note{}, wirejson.ReadOptions{Strict: false}); err == nil {
		t.Fatal("expected duplicate JSON key to be rejected in lenient mode")
	}
}

func TestKVStoreAndStorageObjectsRoundtrip(t *testing.T) {
	kvItem := &kvpb.KvItem{
		Key:         "daily/2026-12-14",
		ValueBase64: "e30=",
		Sha256:      strings.Repeat("a", 64),
		SizeBytes:   2,
		IsBlob:      false,
		UpdatedMs:   1765670400000,
	}
	raw, err := wirejson.Marshal(kvItem, wirejson.WriteOptions{})
	if err != nil {
		t.Fatalf("marshal kvstore item: %v", err)
	}
	var kvOut kvpb.KvItem
	if _, err := wirejson.Unmarshal(raw, &kvOut, wirejson.ReadOptions{Strict: true}); err != nil {
		t.Fatalf("unmarshal kvstore item: %v", err)
	}
	if !proto.Equal(kvItem, &kvOut) {
		t.Fatalf("kvstore roundtrip mismatch: got %v want %v", &kvOut, kvItem)
	}

	manifest := &storagepb.BatchCreateManifest{
		Objects: []*storagepb.BatchCreateObject{
			{Key: "a/1", SizeBytes: 3, ContentHash: strings.Repeat("a", 64)},
		},
		ContentHash: strings.Repeat("b", 64),
	}
	mRaw, err := wirejson.Marshal(manifest, wirejson.WriteOptions{})
	if err != nil {
		t.Fatalf("marshal storage manifest: %v", err)
	}
	var mOut storagepb.BatchCreateManifest
	if _, err := wirejson.Unmarshal(mRaw, &mOut, wirejson.ReadOptions{Strict: true}); err != nil {
		t.Fatalf("unmarshal storage manifest: %v", err)
	}
	if !proto.Equal(manifest, &mOut) {
		t.Fatalf("storage manifest roundtrip mismatch")
	}
}
