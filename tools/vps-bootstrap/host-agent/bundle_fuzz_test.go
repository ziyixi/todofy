package main

import (
	"bytes"
	"io"
	"testing"
)

// recordingSink is a scan's sink that keeps every name it was given.
type recordingSink struct {
	dirs  []string
	files []string
}

func (s *recordingSink) Dir(rel string) error {
	s.dirs = append(s.dirs, rel)
	return nil
}

func (s *recordingSink) File(rel string, executable bool, r io.Reader) (string, error) {
	s.files = append(s.files, rel)
	return discardSink{}.File(rel, executable, r)
}

// FuzzReadTar: readTar never panics, never writes outside the sink and never accepts a path checkEntryName refuses.
// What it accepts goes through the content rules without a panic; every refusal is a bundle refusal.
func FuzzReadTar(f *testing.F) {
	fixture := loadTarCases(f)
	for _, c := range fixture.Cases {
		if c.AddMany == nil {
			f.Add(buildTarCase(f, fixture, c))
		}
	}
	intent := fixture.Intent
	installed := installedTestPolicy(f)
	f.Fuzz(func(t *testing.T, raw []byte) {
		sink := &recordingSink{}
		contents, err := readTar(bytes.NewReader(raw), sink)
		if err != nil {
			if code := errorCode(err).Code; code != CodeBundleInvalid {
				t.Fatalf("refused with %s", code)
			}
			return
		}
		for _, rel := range sink.dirs {
			if _, err := checkEntryName(BundlePrefix+rel, true); err != nil {
				t.Fatalf("accepted directory %q", rel)
			}
		}
		for _, rel := range sink.files {
			if _, err := checkEntryName(BundlePrefix+rel, false); err != nil || rel == "" {
				t.Fatalf("accepted file %q", rel)
			}
		}
		if len(sink.files) != len(contents.Files)+boolCount(contents.Manifest != nil) {
			t.Fatalf("%d files written, %d kept", len(sink.files), len(contents.Files))
		}
		_, err = checkContents(contents, tarCaseIntent(intent, raw), installed, stubBundlePolicyCheck)
		if code := errorCode(err).Code; err != nil && code != CodeBundleInvalid {
			t.Fatalf("contents refused with %s", code)
		}
	})
}

func boolCount(value bool) int {
	if value {
		return 1
	}
	return 0
}
