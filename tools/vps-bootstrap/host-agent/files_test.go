package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// requestFileCase is one row of fixtures/request-file-cases.json.
type requestFileCase struct {
	Name        string `json:"name"`
	File        string `json:"file"`
	Kind        string `json:"kind"`
	Owner       string `json:"owner"`
	Size        int64  `json:"size"`
	BundleBytes int64  `json:"bundle_bytes"`
	Digest      string `json:"digest"`
	NeedsRoot   bool   `json:"needs_root"`
	Want        string `json:"want"`
}

// selfIDs are the test's own uid as root and as the daemon.
func selfIDs() IDs {
	return IDs{Root: os.Getuid(), Daemon: os.Getuid()}
}

// requestTestPaths lays out a temporary host with request/ as the daemon's 0700 directory.
func requestTestPaths(t *testing.T) Paths {
	t.Helper()
	paths := PathsUnder(t.TempDir())
	for _, dir := range []string{paths.RequestDir, paths.StatusDir, paths.StateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return paths
}

// writeTestFile writes data at path with mode, whatever the umask.
func writeTestFile(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

// makeRequestCaseFile puts the case's file in dir as its kind says and gives a regular file's bytes.
func makeRequestCaseFile(t *testing.T, dir string, c requestFileCase) []byte {
	t.Helper()
	path := filepath.Join(dir, c.File)
	content := bytes.Repeat([]byte("x"), int(c.Size))
	switch c.Kind {
	case "regular":
		writeTestFile(t, path, content, 0o600)
	case "missing":
	case "symlink":
		writeTestFile(t, filepath.Join(dir, "target"), content, 0o600)
		if err := os.Symlink("target", path); err != nil {
			t.Fatal(err)
		}
	case "hardlink":
		writeTestFile(t, path, content, 0o600)
		if err := os.Link(path, filepath.Join(dir, "second")); err != nil {
			t.Fatal(err)
		}
	case "fifo":
		if err := unix.Mkfifo(path, 0o600); err != nil {
			t.Fatal(err)
		}
	case "directory":
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	case "device":
		if err := unix.Mknod(path, unix.S_IFCHR|0o600, int(unix.Mkdev(1, 3))); err != nil {
			t.Skipf("no device node here: %v", err)
		}
	default:
		t.Fatalf("unknown kind %q", c.Kind)
	}
	return content
}

// openTestDir opens dir as the agent opens request/.
func openTestDir(t *testing.T, dir string) *os.File {
	t.Helper()
	handle, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { handle.Close() })
	return handle
}

// readRequestCase reads the case's file the way the run does: the request and echo through readDaemonFile, the
// bundle through openBundleIn and copyBundle against an intent naming its size and (or not) its digest.
func readRequestCase(dir *os.File, c requestFileCase, ids IDs, content []byte, limit int64) want {
	if c.File != BundleFile {
		_, err := readDaemonFile(dir, c.File, ids, limit)
		return errorCode(err)
	}
	file, err := openBundleIn(dir, ids, c.BundleBytes)
	if err != nil {
		return errorCode(err)
	}
	defer file.Close()
	sum := sha256.Sum256(content)
	digest := hex.EncodeToString(sum[:])
	if c.Digest == "other" {
		digest = strings.Repeat("0", 64)
	}
	return errorCode(copyBundle(file, io.Discard, Intent{BundleBytes: c.BundleBytes, BundleSHA256: digest}))
}

func TestRequestFileCases(t *testing.T) {
	var fixture struct {
		Limits map[string]int64  `json:"limits"`
		Cases  []requestFileCase `json:"cases"`
	}
	fixtureJSON(t, "request-file-cases.json", &fixture)
	limits := map[string]int64{RequestFile: MaxRequestBytes, EchoFile: MaxEchoBytes, BundleFile: MaxBundleBytes}
	for name, limit := range fixture.Limits {
		if limits[name] != limit {
			t.Errorf("limit of %s: %d, want %d", name, limits[name], limit)
		}
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			if c.NeedsRoot && os.Geteuid() != 0 {
				t.Skip("a device node needs root")
			}
			dir := t.TempDir()
			content := makeRequestCaseFile(t, dir, c)
			ids := selfIDs()
			if c.Owner == "other" {
				ids.Daemon++
			}
			if got := readRequestCase(openTestDir(t, dir), c, ids, content, limits[c.File]); got.Code != c.Want {
				t.Fatalf("got %+v, want %s", got, c.Want)
			}
		})
	}
}

// The request directory itself: the daemon's, 0700, not a link; missing is "not yet".
func TestOpenRequestDir(t *testing.T) {
	cases := []struct {
		name  string
		setup func(t *testing.T, paths Paths)
		ids   func(IDs) IDs
		want  string
	}{
		{name: "daemon_0700", want: ""},
		{name: "missing", setup: func(t *testing.T, paths Paths) { os.Remove(paths.RequestDir) }, want: CodeRequestMissing},
		{name: "mode_0755", setup: func(t *testing.T, paths Paths) { os.Chmod(paths.RequestDir, 0o755) },
			want: CodeRequestUnsafe},
		{name: "other_owner", ids: func(ids IDs) IDs { ids.Daemon++; return ids }, want: CodeRequestUnsafe},
		{name: "symlink", setup: func(t *testing.T, paths Paths) {
			moved := paths.RequestDir + ".real"
			if err := os.Rename(paths.RequestDir, moved); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(moved, paths.RequestDir); err != nil {
				t.Fatal(err)
			}
		}, want: CodeRequestUnsafe},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			paths := requestTestPaths(t)
			if c.setup != nil {
				c.setup(t, paths)
			}
			ids := selfIDs()
			if c.ids != nil {
				ids = c.ids(ids)
			}
			dir, err := openRequestDir(paths, ids)
			if got := errorCode(err); got.Code != c.want {
				t.Fatalf("got %+v, want %s", got, c.want)
			}
			if dir != nil {
				dir.Close()
			}
		})
	}
}

// The fixtures' request and echo read end to end, and the request carries the intent's exact bytes.
func TestReadRequestAndEcho(t *testing.T) {
	paths := requestTestPaths(t)
	writeTestFile(t, filepath.Join(paths.RequestDir, RequestFile), fixtureBytes(t, "request.json"), 0o600)
	writeTestFile(t, filepath.Join(paths.RequestDir, EchoFile), fixtureBytes(t, "echo.json"), 0o600)
	request, intent, err := ReadRequest(paths, selfIDs())
	if err != nil || !bytes.Equal(intent, fixtureBytes(t, "intent.json")) || request.Protocol != Protocol {
		t.Fatalf("request %+v %v", request, err)
	}
	echo, err := ReadEcho(paths, selfIDs())
	if err != nil || echo.RequestID != request.RequestID || echo.Nonce == "" {
		t.Fatalf("echo %+v %v", echo, err)
	}
	if _, err := ReadEcho(requestTestPaths(t), selfIDs()); errorCode(err).Code != CodeRequestMissing {
		t.Fatalf("missing echo: %v", err)
	}
}

func TestDecodeRequest(t *testing.T) {
	good := `"intent":"{}","protocol":"host-converge-v1","request_id":"6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"`
	cases := []struct {
		name, raw, detail string
	}{
		{"valid", `{` + good + `,"token":"a.b.c"}`, ""},
		{"empty_token_left_to_the_token_check", `{` + good + `,"token":""}`, ""},
		{"not_json", `{`, requestDetailJSON},
		{"not_an_object", `[]`, requestDetailJSON},
		{"null", `null`, requestDetailJSON},
		{"trailing_data", `{` + good + `,"token":"a"} {}`, requestDetailJSON},
		{"missing_key", `{` + good + `}`, requestDetailKeys},
		{"extra_key", `{` + good + `,"token":"a","x":"y"}`, requestDetailKeys},
		{"key_case", `{` + good + `,"Token":"a"}`, requestDetailKeys},
		{"token_null", `{` + good + `,"token":null}`, requestDetailKeys},
		{"token_number", `{` + good + `,"token":1}`, requestDetailKeys},
		{"token_characters", `{` + good + `,"token":"a b"}`, requestDetailToken},
		{"token_too_long", `{` + good + `,"token":"` + strings.Repeat("a", MaxTokenBytes+1) + `"}`, requestDetailToken},
		{"other_protocol", strings.Replace(`{`+good+`,"token":"a"}`, "host-converge-v1", "v2", 1),
			requestDetailProtocol},
		{"request_id_not_v4", strings.Replace(`{`+good+`,"token":"a"}`, "-4c5e-", "-1c5e-", 1), requestDetailID},
		{"intent_empty", strings.Replace(`{`+good+`,"token":"a"}`, `"{}"`, `""`, 1), requestDetailIntent},
		{"intent_too_long", strings.Replace(`{`+good+`,"token":"a"}`, `"{}"`,
			`"`+strings.Repeat("a", MaxIntentBytes+1)+`"`, 1), requestDetailIntent},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := decodeRequest([]byte(c.raw))
			got := errorCode(err)
			if (c.detail == "" && err != nil) || (c.detail != "" && got != want{CodeRequestInvalid, c.detail}) {
				t.Fatalf("got %+v, want %s", got, c.detail)
			}
		})
	}
}

func TestDecodeEcho(t *testing.T) {
	good := `"protocol":"host-converge-v1","request_id":"6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"`
	cases := []struct {
		name, raw, detail string
	}{
		{"valid", `{"nonce":"0123456789abcdef0123456789abcdef",` + good + `}`, ""},
		{"short_nonce", `{"nonce":"0123",` + good + `}`, requestDetailNonce},
		{"upper_nonce", `{"nonce":"0123456789ABCDEF0123456789ABCDEF",` + good + `}`, requestDetailNonce},
		{"missing_nonce", `{` + good + `}`, requestDetailKeys},
		{"extra_key", `{"nonce":"0123456789abcdef0123456789abcdef","x":"y",` + good + `}`, requestDetailKeys},
		{"other_protocol", `{"nonce":"0123456789abcdef0123456789abcdef","protocol":"x","request_id":"` +
			`6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"}`, requestDetailProtocol},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := decodeEcho([]byte(c.raw))
			got := errorCode(err)
			if (c.detail == "" && err != nil) || (c.detail != "" && got != want{CodeRequestInvalid, c.detail}) {
				t.Fatalf("got %+v, want %s", got, c.detail)
			}
		})
	}
}

// OpenBundle end to end, and the sizes no intent can name.
func TestOpenBundle(t *testing.T) {
	paths := requestTestPaths(t)
	writeTestFile(t, filepath.Join(paths.RequestDir, BundleFile), []byte("0123456789"), 0o600)
	file, err := OpenBundle(paths, selfIDs(), 10)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	for _, size := range []int64{0, -1, MaxBundleBytes + 1} {
		if _, err := OpenBundle(paths, selfIDs(), size); errorCode(err) != (want{CodeBundleInvalid, DetailBundleSize}) {
			t.Errorf("size %d: %v", size, err)
		}
	}
	if _, err := OpenBundle(paths, selfIDs(), 11); errorCode(err).Code != CodeBundleIncomplete {
		t.Errorf("short: %v", err)
	}
}

// lockTestFile makes a root-owned (the test's own) lock file.
func lockTestFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "host.lock")
	writeTestFile(t, path, nil, 0o600)
	return path
}

func TestLockHost(t *testing.T) {
	path := lockTestFile(t)
	lock, err := LockHost(path, selfIDs())
	if err != nil {
		t.Fatalf("free lock: %v", err)
	}
	if _, err := LockHost(path, selfIDs()); errorCode(err).Code != CodeHostBusy {
		t.Fatalf("held by this run: %v", err)
	}
	lock.Close()
	other, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := unix.Flock(int(other.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if _, err := LockHost(path, selfIDs()); errorCode(err).Code != CodeHostBusy {
		t.Fatalf("held elsewhere: %v", err)
	}
	unix.Flock(int(other.Fd()), unix.LOCK_UN)
	again, err := LockHost(path, selfIDs())
	if err != nil {
		t.Fatalf("released lock: %v", err)
	}
	again.Close()
}

func TestLockHostInvalid(t *testing.T) {
	cases := map[string]func(t *testing.T) (string, IDs){
		"missing": func(t *testing.T) (string, IDs) { return filepath.Join(t.TempDir(), "host.lock"), selfIDs() },
		"not_roots": func(t *testing.T) (string, IDs) {
			ids := selfIDs()
			ids.Root++
			return lockTestFile(t), ids
		},
		"symlink": func(t *testing.T) (string, IDs) {
			path := lockTestFile(t)
			link := path + ".link"
			if err := os.Symlink(path, link); err != nil {
				t.Fatal(err)
			}
			return link, selfIDs()
		},
		"fifo": func(t *testing.T) (string, IDs) {
			path := filepath.Join(t.TempDir(), "host.lock")
			if err := unix.Mkfifo(path, 0o600); err != nil {
				t.Fatal(err)
			}
			return path, selfIDs()
		},
		"directory": func(t *testing.T) (string, IDs) { return t.TempDir(), selfIDs() },
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			path, ids := setup(t)
			if _, err := LockHost(path, ids); errorCode(err).Code != CodeHostLockInvalid {
				t.Fatalf("got %v", err)
			}
		})
	}
}

func TestWriteAtomic(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "status.json")
	writeTestFile(t, path, []byte("old"), 0o600)
	var before unix.Stat_t
	if err := unix.Stat(path, &before); err != nil {
		t.Fatal(err)
	}
	if err := WriteAtomic(path, []byte("new\n"), 0o644, os.Getuid(), os.Getgid()); err != nil {
		t.Fatal(err)
	}
	var after unix.Stat_t
	if err := unix.Stat(path, &after); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	switch {
	case string(raw) != "new\n":
		t.Fatalf("content %q", raw)
	case after.Mode&0o7777 != 0o644:
		t.Fatalf("mode %o", after.Mode&0o7777)
	case int(after.Uid) != os.Getuid() || int(after.Gid) != os.Getgid():
		t.Fatalf("owner %d:%d", after.Uid, after.Gid)
	case after.Ino == before.Ino:
		t.Fatal("not replaced through a new file")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("left behind: %v", entries)
	}
}

func TestWriteAtomicKeepsOwnerAndReplacesLinks(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	writeTestFile(t, target, []byte("target"), 0o600)
	path := filepath.Join(dir, "agent.json")
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
	if err := WriteAtomic(path, []byte("{}\n"), 0o600, -1, -1); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(target); string(raw) != "target" {
		t.Fatal("wrote through the link")
	}
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		t.Fatalf("not a 0600 file: %v %v", info, err)
	}
	missing := filepath.Join(dir, "absent", "file")
	if got := errorCode(WriteAtomic(missing, nil, 0o600, -1, -1)); got.Code != CodeHostStateInvalid {
		t.Fatalf("missing directory: %+v", got)
	}
	if err := WriteAtomic(filepath.Join(dir, "sub"), nil, 0o600, -1, -1); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "taken"), 0o700); err != nil {
		t.Fatal(err)
	}
	if got := errorCode(WriteAtomic(filepath.Join(dir, "taken"), nil, 0o600, -1, -1)); got.Code == "" {
		t.Fatal("replaced a directory")
	}
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			t.Fatalf("temporary file left: %s", entry.Name())
		}
	}
}

func TestReadRootFile(t *testing.T) {
	dir := t.TempDir()
	good := filepath.Join(dir, "good")
	writeTestFile(t, good, []byte("{}"), 0o600)
	if raw, err := readRootFile(good, selfIDs(), 2); err != nil || string(raw) != "{}" {
		t.Fatalf("good: %q %v", raw, err)
	}
	if _, err := readRootFile(filepath.Join(dir, "absent"), selfIDs(), 2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing: %v", err)
	}
	writable := filepath.Join(dir, "writable")
	writeTestFile(t, writable, []byte("{}"), 0o620)
	link := filepath.Join(dir, "link")
	if err := os.Symlink(good, link); err != nil {
		t.Fatal(err)
	}
	other := selfIDs()
	other.Root++
	for name, call := range map[string]func() error{
		"oversize":       func() error { _, err := readRootFile(good, selfIDs(), 1); return err },
		"group_writable": func() error { _, err := readRootFile(writable, selfIDs(), 2); return err },
		"symlink":        func() error { _, err := readRootFile(link, selfIDs(), 2); return err },
		"directory":      func() error { _, err := readRootFile(dir, selfIDs(), 2); return err },
		"not_roots":      func() error { _, err := readRootFile(good, other, 2); return err },
	} {
		if got := errorCode(call()); got.Code != CodeHostStateInvalid {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestFileSHA256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "binary")
	writeTestFile(t, path, []byte("abc"), 0o755)
	digest, err := FileSHA256(path)
	if err != nil || digest != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatalf("digest %s %v", digest, err)
	}
	if _, err := FileSHA256(filepath.Join(dir, "absent")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	for _, refused := range []string{link, dir} {
		if _, err := FileSHA256(refused); errorCode(err).Code != CodeHostStateInvalid {
			t.Errorf("%s: %v", filepath.Base(refused), err)
		}
	}
}
