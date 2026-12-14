package main

import (
	"bytes"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// reexecEnv makes the test binary run main() instead of the tests, so a test can drive the real command with its
// own stdin and stdout (a pipe, /dev/null) the way an owner's shell or a caller's subprocess does.
const reexecEnv = "HPKE_TOOL_TEST_RUN_MAIN"

var fingerprintLine = regexp.MustCompile(`\Afingerprint=[0-9a-f]{64}\n\z`)

func TestMain(m *testing.M) {
	if os.Getenv(reexecEnv) == "1" {
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func runTool(t *testing.T, stdin []byte, stdout io.Writer, args ...string) (stderr string, err error) {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cmd := exec.Command(self, args...)
	cmd.Env = append(os.Environ(), reexecEnv+"=1")
	cmd.Stdin = bytes.NewReader(stdin)
	cmd.Stdout = stdout
	var errOut bytes.Buffer
	cmd.Stderr = &errOut
	err = cmd.Run()
	return errOut.String(), err
}

// pemBlocks returns the types of every PEM block in data, in order.
func pemBlocks(data []byte) []string {
	var types []string
	for {
		block, rest := pem.Decode(data)
		if block == nil {
			return types
		}
		types = append(types, block.Type)
		data = rest
	}
}

func privateBody(t *testing.T, privPEM []byte) string {
	t.Helper()
	raw, err := decodeStrictPEM(privPEM, PrivateKeyPEMType)
	if err != nil {
		t.Fatalf("decode private key: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(privPEM)), "\n")
	if len(raw) == 0 || len(lines) < 3 {
		t.Fatalf("unexpected private key PEM shape")
	}
	return lines[1]
}

func assertNoPrivateMaterial(t *testing.T, privPEM []byte, outputs ...string) {
	t.Helper()
	body := privateBody(t, privPEM)
	for _, out := range outputs {
		if strings.Contains(out, "PRIVATE KEY") || strings.Contains(out, body) {
			t.Fatalf("output carries private key material")
		}
	}
}

func TestKeygenPrivateKeyToStdout(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if err := run([]string{"keygen", "--priv", "-"}, bytes.NewReader(nil), &stdout, &stderr); err != nil {
		t.Fatalf("keygen --priv -: %v", err)
	}
	if got := pemBlocks(stdout.Bytes()); len(got) != 1 || got[0] != PrivateKeyPEMType {
		t.Fatalf("stdout PEM blocks %q, want exactly one private key", got)
	}
	if !fingerprintLine.MatchString(stderr.String()) {
		t.Fatalf("stderr %q, want exactly one fingerprint line", stderr.String())
	}
	priv, err := ParsePrivateKey(stdout.Bytes())
	if err != nil {
		t.Fatalf("ParsePrivateKey: %v", err)
	}
	pubPEM, _, err := PublicKeyPEM(priv)
	if err != nil {
		t.Fatalf("PublicKeyPEM: %v", err)
	}
	var fpOut bytes.Buffer
	if err := run([]string{"fingerprint", "--pub", "-"}, bytes.NewReader(pubPEM), &fpOut, io.Discard); err != nil {
		t.Fatalf("fingerprint: %v", err)
	}
	if want := "fingerprint=" + fpOut.String(); stderr.String() != want {
		t.Fatalf("keygen fingerprint %q, fingerprint of the derived public key %q", stderr.String(), want)
	}
}

func TestIsTerminalOnlyForCharacterDevices(t *testing.T) {
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatalf("open %s: %v", os.DevNull, err)
	}
	defer devNull.Close()
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	defer reader.Close()
	defer writer.Close()
	regular, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer regular.Close()
	closed, err := os.Create(filepath.Join(t.TempDir(), "closed"))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	closed.Close()
	for _, tc := range []struct {
		name string
		out  io.Writer
		want bool
	}{
		{"character device", devNull, true},
		{"uninspectable file", closed, true},
		{"pipe", writer, false},
		{"regular file", regular, false},
		{"buffer", &bytes.Buffer{}, false},
	} {
		if got := isTerminal(tc.out); got != tc.want {
			t.Errorf("isTerminal(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestKeygenRefusesATerminalBeforeGenerating(t *testing.T) {
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatalf("open %s: %v", os.DevNull, err)
	}
	defer devNull.Close()
	var stderr bytes.Buffer
	err = run([]string{"keygen", "--priv", "-"}, bytes.NewReader(nil), devNull, &stderr)
	if !errors.Is(err, errPrivateToTerminal) {
		t.Fatalf("keygen to a character device: %v, want %v", err, errPrivateToTerminal)
	}
	if stderr.Len() != 0 {
		t.Fatalf("refused keygen wrote to stderr: %q", stderr.String())
	}
	// The real command, its stdout a character device, exits non-zero and prints only the refusal.
	out, err := runTool(t, nil, devNull, "keygen", "--priv", "-")
	if err == nil || out != errPrivateToTerminal.Error()+"\n" {
		t.Fatalf("command to a character device: err %v, stderr %q", err, out)
	}
}

func TestKeygenRejectsPubWithPrivateKeyOnStdout(t *testing.T) {
	dir := t.TempDir()
	pubPath := filepath.Join(dir, "recipient.pub.pem")
	for _, args := range [][]string{
		{"keygen", "--pub", pubPath, "--priv", "-"},
		{"keygen", "--priv", "-", "--pub", pubPath},
		{"keygen", "--pub", "", "--priv", "-"},
		{"keygen", "--pub", "-", "--priv", "-"},
	} {
		var stdout, stderr bytes.Buffer
		err := run(args, bytes.NewReader(nil), &stdout, &stderr)
		if !errors.Is(err, errPubWithStdoutPriv) {
			t.Fatalf("%q: %v, want %v", args, err, errPubWithStdoutPriv)
		}
		if stdout.Len() != 0 || stderr.Len() != 0 {
			t.Fatalf("%q wrote output", args)
		}
	}
	// File mode never takes - for the public key, and no extra arguments ride along with --priv -.
	privPath := filepath.Join(dir, "recipient.priv.pem")
	for _, args := range [][]string{
		{"keygen", "--pub", "-", "--priv", privPath},
		{"keygen", "--priv", "-", "extra"},
	} {
		var stdout bytes.Buffer
		if err := run(args, bytes.NewReader(nil), &stdout, io.Discard); err == nil || stdout.Len() != 0 {
			t.Fatalf("%q: err %v, stdout %d bytes", args, err, stdout.Len())
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("rejected keygen left files: %v %v", entries, err)
	}
}

func TestPublicFromFileAndStdin(t *testing.T) {
	pubPEM, privPEM, fp, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	privPath := filepath.Join(t.TempDir(), "recipient.priv.pem")
	if err := writeExclusive(privPath, privPEM, 0o600); err != nil {
		t.Fatalf("write private key: %v", err)
	}
	padded := append(append([]byte("\n \t\n"), privPEM...), []byte("  \n\n")...)
	for _, tc := range []struct {
		name  string
		priv  string
		stdin []byte
	}{
		{"file", privPath, nil},
		{"stdin", "-", privPEM},
		{"stdin with surrounding whitespace", "-", padded},
	} {
		var stdout, stderr bytes.Buffer
		if err := run([]string{"public", "--priv", tc.priv}, bytes.NewReader(tc.stdin), &stdout, &stderr); err != nil {
			t.Fatalf("public (%s): %v", tc.name, err)
		}
		if !bytes.Equal(stdout.Bytes(), pubPEM) {
			t.Fatalf("public (%s) stdout is not the matching public key PEM", tc.name)
		}
		if stderr.String() != "fingerprint="+fp+"\n" {
			t.Fatalf("public (%s) stderr %q, want fingerprint=%s", tc.name, stderr.String(), fp)
		}
		assertNoPrivateMaterial(t, privPEM, stdout.String(), stderr.String())
	}
}

func TestPublicNeverEchoesItsInput(t *testing.T) {
	pubPEM, privPEM, _, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	marker := "synthetic-private-marker-7f3a"
	truncated := pem.EncodeToMemory(&pem.Block{Type: PrivateKeyPEMType, Bytes: []byte(marker)})
	for name, input := range map[string][]byte{
		"public key instead of private": pubPEM,
		"truncated private key":         truncated,
		"not PEM":                       []byte(marker),
		"trailing data":                 append(append([]byte(nil), privPEM...), []byte(marker)...),
		"empty":                         nil,
	} {
		var stdout, stderr bytes.Buffer
		err := run([]string{"public", "--priv", "-"}, bytes.NewReader(input), &stdout, &stderr)
		if !errors.Is(err, errInvalidPrivateKey) {
			t.Fatalf("public (%s): %v, want %v", name, err, errInvalidPrivateKey)
		}
		if stdout.Len() != 0 || stderr.Len() != 0 || strings.Contains(err.Error(), marker) {
			t.Fatalf("public (%s) echoed its input", name)
		}
	}
	if err := run([]string{"public"}, bytes.NewReader(privPEM), io.Discard, io.Discard); err == nil {
		t.Fatalf("public without --priv must fail")
	}
}

// TestRoundTripWithThePrivateKeyOnlyInPipes drives the real command as a caller does: the private key leaves keygen
// on stdout and reaches public and decrypt only on stdin, never through a file.
func TestRoundTripWithThePrivateKeyOnlyInPipes(t *testing.T) {
	dir := t.TempDir()
	var privPEM bytes.Buffer
	keygenErr, err := runTool(t, nil, &privPEM, "keygen", "--priv", "-")
	if err != nil {
		t.Fatalf("keygen --priv -: %v (%s)", err, keygenErr)
	}
	if !fingerprintLine.MatchString(keygenErr) {
		t.Fatalf("keygen stderr %q, want exactly one fingerprint line", keygenErr)
	}
	if got := pemBlocks(privPEM.Bytes()); len(got) != 1 || got[0] != PrivateKeyPEMType {
		t.Fatalf("keygen stdout PEM blocks %q, want exactly one private key", got)
	}

	var pubPEM bytes.Buffer
	publicErr, err := runTool(t, privPEM.Bytes(), &pubPEM, "public", "--priv", "-")
	if err != nil {
		t.Fatalf("public --priv -: %v (%s)", err, publicErr)
	}
	if publicErr != keygenErr {
		t.Fatalf("public fingerprint %q != keygen fingerprint %q", publicErr, keygenErr)
	}
	assertNoPrivateMaterial(t, privPEM.Bytes(), pubPEM.String(), publicErr)

	pubPath := filepath.Join(dir, "recipient.pub.pem")
	if err := writeExclusive(pubPath, pubPEM.Bytes(), 0o644); err != nil {
		t.Fatalf("write public key: %v", err)
	}
	var fpOut bytes.Buffer
	if out, err := runTool(t, nil, &fpOut, "fingerprint", "--pub", pubPath); err != nil {
		t.Fatalf("fingerprint: %v (%s)", err, out)
	}
	if "fingerprint="+fpOut.String() != keygenErr {
		t.Fatalf("fingerprint %q does not match keygen %q", fpOut.String(), keygenErr)
	}

	secret := []byte(`{"client_id":"synthetic-id","client_secret":"synthetic-secret","version":1}`)
	envelopePath := filepath.Join(dir, "handoff.hpke")
	if out, err := runTool(t, secret, io.Discard, "encrypt", "--pub", pubPath, "--out", envelopePath); err != nil {
		t.Fatalf("encrypt: %v (%s)", err, out)
	}
	var plaintext bytes.Buffer
	if out, err := runTool(t, privPEM.Bytes(), &plaintext, "decrypt", "--priv", "/dev/stdin", "--in", envelopePath); err != nil {
		t.Fatalf("decrypt --priv /dev/stdin: %v (%s)", err, out)
	}
	if !bytes.Equal(plaintext.Bytes(), secret) {
		t.Fatalf("round trip mismatch: got %q want %q", plaintext.Bytes(), secret)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read dir: %v", err)
	}
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		assertNoPrivateMaterial(t, privPEM.Bytes(), string(data))
	}
}
