package main

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func requestDir(t *testing.T, content []byte) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "request")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if content != nil {
		if err := os.WriteFile(filepath.Join(dir, "request.json"), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestRequestFileIsReadOnlyAsTheDaemonsSmallRegularFile(t *testing.T) {
	raw := fixture(t, "request.json")
	uid := os.Getuid()
	dir := requestDir(t, raw)
	if got, err := ReadRequestFile(dir, "request.json", uid, 1024); err != nil || string(got) != string(raw) {
		t.Fatalf("a valid request: %q %v", got, err)
	}
	if _, err := ReadRequestFile(dir, "request.json", uid+1, 1024); err != errRequestUnsafe {
		t.Errorf("another owner's file: %v", err)
	}
	if _, err := ReadRequestFile(requestDir(t, nil), "request.json", uid, 1024); err != errRequestMissing {
		t.Errorf("no request: %v", err)
	}
	if _, err := ReadRequestFile(dir, "request.json", uid, int64(len(raw)-1)); err != errRequestLarge {
		t.Errorf("over the limit: %v", err)
	}
	if _, err := ReadRequestFile(requestDir(t, []byte{}), "request.json", uid, 1024); err != errRequestLarge {
		t.Errorf("an empty file: %v", err)
	}
}

func TestRequestFileRefusesWhatCouldBlockOrPointElsewhere(t *testing.T) {
	uid := os.Getuid()
	target := filepath.Join(t.TempDir(), "elsewhere.json")
	if err := os.WriteFile(target, fixture(t, "request.json"), 0o600); err != nil {
		t.Fatal(err)
	}

	symlink := requestDir(t, nil)
	if err := os.Symlink(target, filepath.Join(symlink, "request.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRequestFile(symlink, "request.json", uid, 1024); err != errRequestUnsafe {
		t.Errorf("a symlink: %v", err)
	}

	// A FIFO would block a plain open until a writer came; opened non-blocking, fstat refuses it.
	fifo := requestDir(t, nil)
	if err := unix.Mkfifo(filepath.Join(fifo, "request.json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRequestFile(fifo, "request.json", uid, 1024); err != errRequestUnsafe {
		t.Errorf("a FIFO: %v", err)
	}

	linked := requestDir(t, nil)
	if err := os.Link(target, filepath.Join(linked, "request.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRequestFile(linked, "request.json", uid, 1024); err != errRequestUnsafe {
		t.Errorf("a second hard link: %v", err)
	}

	directory := requestDir(t, nil)
	if err := os.Mkdir(filepath.Join(directory, "request.json"), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRequestFile(directory, "request.json", uid, 1024); err != errRequestUnsafe {
		t.Errorf("a directory: %v", err)
	}

	// A sparse file is refused by its size before a byte is read.
	sparse := requestDir(t, nil)
	file, err := os.Create(filepath.Join(sparse, "request.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(1 << 30); err != nil {
		t.Fatal(err)
	}
	file.Close()
	if _, err := ReadRequestFile(sparse, "request.json", uid, 1024); err != errRequestLarge {
		t.Errorf("a sparse file: %v", err)
	}

	// The request directory itself replaced by a symlink.
	parent := t.TempDir()
	if err := os.Symlink(requestDir(t, fixture(t, "request.json")), filepath.Join(parent, "request")); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadRequestFile(filepath.Join(parent, "request"), "request.json", uid, 1024); err != errRequestUnsafe {
		t.Errorf("a symlinked directory: %v", err)
	}
}

func TestWritesReplaceAtomicallyAndHashesSkipSymlinks(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "active-slot")
	if err := WriteAtomic(path, []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := WriteAtomic(path, []byte("b\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if raw, err := readSmall(path, 8); err != nil || string(raw) != "b\n" {
		t.Fatalf("%q %v", raw, err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("left %v", entries)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v", info.Mode())
	}
	binary := filepath.Join(dir, "cloudflared")
	if err := os.WriteFile(binary, []byte("synthetic cloudflared 2026.9.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := FileSHA256(binary); got != "60d6e528e19e048709148495b122d61939dbdbba27e1a4c2bdad83688de5b58b" {
		t.Fatalf("sha %s", got)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(binary, link); err != nil {
		t.Fatal(err)
	}
	if FileSHA256(link) != "" || FileSHA256(filepath.Join(dir, "absent")) != "" {
		t.Fatal("a symlink or an absent binary has no hash")
	}
}
