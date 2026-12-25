package engine

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func testSHA(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func mustNoErr(t *testing.T, msg string, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("%s: %v", msg, err)
	}
}

func assertKvReason(t *testing.T, err error, code, reason string) {
	t.Helper()
	var kvErr *KvError
	if !errors.As(err, &kvErr) {
		t.Fatalf("expected *KvError(%s/%s), got %v", code, reason, err)
	}
	if code != "" && kvErr.Code != code {
		t.Fatalf("got code %q want %q", kvErr.Code, code)
	}
	if reason != "" && kvErr.Reason != reason {
		t.Fatalf("got reason %q want %q", kvErr.Reason, reason)
	}
}

func TestInlineBlobSpillLRULazyFetchAndCorruptRejection(t *testing.T) {
	now := int64(1_797_000_000_000)
	eng, err := Open(filepath.Join(t.TempDir(), "data"), Options{
		MaxLocalBlobBytes: 120_000,
		ClockMs:           func() int64 { now += 1000; return now },
	})
	mustNoErr(t, "open", err)
	defer eng.Close()

	blobA := bytes.Repeat([]byte("A"), InlineLimitBytes+35_000)
	blobB := bytes.Repeat([]byte("B"), InlineLimitBytes+35_000)
	shaA, shaB := testSHA(blobA), testSHA(blobB)

	written, seq1, err := eng.BatchPut("ns_a", []PutSpec{
		{Key: "small", Value: []byte("hello"), FTSText: "hello world"},
		{Key: "big-a", Value: blobA},
	})
	mustNoErr(t, "batch_put", err)
	if written != 2 || seq1 <= 0 {
		t.Fatalf("written=%d seq=%d", written, seq1)
	}
	items, missing, err := eng.BatchGet("ns_a", []string{"small", "big-a", "nope"})
	mustNoErr(t, "batch_get", err)
	if len(missing) != 1 || missing[0] != "nope" || len(items) != 2 {
		t.Fatalf("items=%+v missing=%v", items, missing)
	}
	if string(items[0].Value) != "hello" || items[0].IsBlob() || !items[1].IsBlob() || items[1].SHA256 != shaA {
		t.Fatalf("unexpected items: %+v", items)
	}

	_, _, err = eng.BatchPut("ns_a", []PutSpec{{Key: "big-b", Value: blobB}})
	mustNoErr(t, "put big-b", err)
	st, err := eng.StatBlobs([]string{shaA}, "")
	mustNoErr(t, "stat before upload", err)
	if !st[0].PresentLocal {
		t.Fatalf("expected blob_a retained before upload")
	}

	mustNoErr(t, "mark uploaded", eng.MarkBlobsUploaded([]string{shaA, shaB}))
	st, err = eng.StatBlobs([]string{shaA, shaB}, "")
	mustNoErr(t, "stat after lru", err)
	if st[0].PresentLocal || !st[0].Known || !st[1].PresentLocal {
		t.Fatalf("unexpected lru stats: %+v", st)
	}

	fetched, err := eng.GetBlob(shaA, "", func(sha string) ([]byte, error) {
		if sha == shaA {
			return blobA, nil
		}
		return nil, nil
	})
	mustNoErr(t, "lazy fetch", err)
	if !bytes.Equal(fetched, blobA) {
		t.Fatalf("lazy fetch mismatch")
	}

	mustNoErr(t, "mark uploaded 2", eng.MarkBlobsUploaded([]string{shaA, shaB}))
	_, err = eng.GetBlob(shaB, "", func(_ string) ([]byte, error) {
		return []byte("tampered-bytes"), nil
	})
	assertKvReason(t, err, "NOT_FOUND", "KV_REMOTE_BLOB_CORRUPT")
}

func TestFTS5IsolationAndInjectionDefense(t *testing.T) {
	now := int64(1_797_000_000_000)
	eng, err := Open(filepath.Join(t.TempDir(), "data"), Options{
		ClockMs: func() int64 { now += 1000; return now },
	})
	mustNoErr(t, "open", err)
	defer eng.Close()

	_, _, err = eng.BatchPut("alpha", []PutSpec{
		{Key: "doc/1", Value: []byte("v1"), FTSText: "General relativity curves spacetime"},
		{Key: "doc/2", Value: []byte("v2"), FTSText: "Quantum electrodynamics and photons"},
	})
	mustNoErr(t, "put alpha", err)
	_, _, err = eng.BatchPut("beta", []PutSpec{
		{Key: "doc/1", Value: []byte("v3"), FTSText: "General relativity in another namespace"},
	})
	mustNoErr(t, "put beta", err)

	hits, err := eng.SearchText("alpha", "relativity", "", 20)
	mustNoErr(t, "search alpha", err)
	if len(hits) != 1 || hits[0].Key != "doc/1" {
		t.Fatalf("unexpected hits: %+v", hits)
	}

	quoted, err := FTSLiteralQuery(`relativity OR "hack" NEAR/2 * ^key:`)
	mustNoErr(t, "literal query", err)
	want := `"relativity" "OR" """hack""" "NEAR/2" "*" "^key:"`
	if quoted != want {
		t.Fatalf("quoted=%q want=%q", quoted, want)
	}
	injected, err := eng.SearchText("alpha", `relativity OR "unmatched ( ) * ^`, "", 20)
	mustNoErr(t, "injected search", err)
	if len(injected) != 0 {
		t.Fatalf("expected 0 injected hits, got %+v", injected)
	}
}

func TestQuotasStagedBlobsAndOrphanGC(t *testing.T) {
	now := int64(1_797_000_000_000)
	eng, err := Open(filepath.Join(t.TempDir(), "data"), Options{
		NamespaceQuotas: map[string]int64{"tiny": 32, "capped": 100},
		ClockMs:         func() int64 { now += 1000; return now },
	})
	mustNoErr(t, "open", err)
	defer eng.Close()

	_, _, err = eng.BatchPut("tiny", []PutSpec{{Key: "k1", Value: bytes.Repeat([]byte("x"), 64)}})
	assertKvReason(t, err, "RESOURCE_EXHAUSTED", "")

	staged := bytes.Repeat([]byte("S"), 80)
	stagedSHA := testSHA(staged)
	_, err = eng.PutBlob(stagedSHA, staged, "capped", false)
	mustNoErr(t, "put staged", err)

	extra := bytes.Repeat([]byte("T"), 40)
	_, err = eng.PutBlob(testSHA(extra), extra, "capped", false)
	assertKvReason(t, err, "", "KV_NAMESPACE_QUOTA_EXCEEDED")

	_, _, err = eng.BatchPut("capped", []PutSpec{{Key: "bound", BlobSHA256: stagedSHA}})
	mustNoErr(t, "bind staged blob", err)

	orphan := bytes.Repeat([]byte("O"), 64)
	orphanSHA := testSHA(orphan)
	_, err = eng.PutBlob(orphanSHA, orphan, "alpha", false)
	mustNoErr(t, "put orphan", err)
	now += 25 * 3600 * 1000
	pruned, err := eng.PruneOrphanBlobs(OrphanBlobTTLMs)
	mustNoErr(t, "prune orphans", err)
	if pruned != 1 {
		t.Fatalf("expected 1 pruned orphan, got %d", pruned)
	}
	st, err := eng.StatBlobs([]string{orphanSHA}, "")
	mustNoErr(t, "stat orphan", err)
	if st[0].Known {
		t.Fatalf("expected orphan unknown after prune")
	}
}

// A power cut can leave a value's file empty or cut short beside the row that names it.
func TestADamagedBlobFileIsFetchedOrPutAgainInsteadOfServed(t *testing.T) {
	eng, err := Open(filepath.Join(t.TempDir(), "data"), Options{})
	mustNoErr(t, "open", err)
	defer eng.Close()
	blob := bytes.Repeat([]byte("D"), 4096)
	sha := testSHA(blob)
	remote := func(string) ([]byte, error) { return blob, nil }
	for name, damaged := range map[string][]byte{"empty": {}, "cut short": blob[:1000]} {
		for repair, again := range map[string]func() ([]byte, error){
			"fetched": func() ([]byte, error) { return eng.GetBlob(sha, "alpha", remote) },
			"put again": func() ([]byte, error) {
				if _, err := eng.PutBlob(sha, blob, "alpha", false); err != nil {
					return nil, err
				}
				return eng.GetBlob(sha, "alpha", nil)
			},
		} {
			_, err = eng.PutBlob(sha, blob, "alpha", false)
			mustNoErr(t, "put", err)
			mustNoErr(t, "damage", os.WriteFile(eng.blobPath(sha), damaged, 0o600))
			st, err := eng.StatBlobs([]string{sha}, "alpha")
			if err != nil || st[0].PresentLocal {
				t.Errorf("%s: a damaged file counts as present: %+v %v", name, st, err)
			}
			if repair == "fetched" {
				served, err := eng.GetBlob(sha, "alpha", nil)
				if err != nil || served != nil {
					t.Errorf("%s: a damaged file was served as %d bytes: %v", name, len(served), err)
				}
			}
			if whole, err := again(); err != nil || !bytes.Equal(whole, blob) {
				t.Errorf("%s, %s: got %d of %d bytes: %v", name, repair, len(whole), len(blob), err)
			}
		}
	}
}

// Storage never got a value that no row named when the copy was made, so the restored store must not say it has it.
func TestARestoredStoreForgetsBlobsNoRowNames(t *testing.T) {
	eng, err := Open(filepath.Join(t.TempDir(), "data"), Options{})
	mustNoErr(t, "open", err)
	defer eng.Close()
	named, staged := bytes.Repeat([]byte("N"), 100), bytes.Repeat([]byte("S"), 100)
	for _, blob := range [][]byte{named, staged} {
		_, err = eng.PutBlob(testSHA(blob), blob, "alpha", false)
		mustNoErr(t, "put blob", err)
	}
	_, _, err = eng.BatchPut("alpha", []PutSpec{{Key: "named", BlobSHA256: testSHA(named)}})
	mustNoErr(t, "bind", err)

	_, err = eng.RebuildAfterRestore()
	mustNoErr(t, "rebuild", err)
	st, err := eng.StatBlobs([]string{testSHA(named), testSHA(staged)}, "alpha")
	mustNoErr(t, "stat", err)
	if !st[0].Known || st[1].Known {
		t.Fatalf("expected only the named blob to be known: %+v", st)
	}
	_, _, err = eng.BatchPut("alpha", []PutSpec{{Key: "late", BlobSHA256: testSHA(staged)}})
	assertKvReason(t, err, "NOT_FOUND", "KV_BLOB_NOT_FOUND")
	_, err = eng.PutBlob(testSHA(staged), staged, "alpha", false)
	mustNoErr(t, "put again", err)
	_, _, err = eng.BatchPut("alpha", []PutSpec{{Key: "late", BlobSHA256: testSHA(staged)}})
	mustNoErr(t, "bind after putting again", err)
}
