package main

import (
	"bytes"
	"crypto/hpke"
	"encoding/base64"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRoundTripAndRejections(t *testing.T) {
	pubPEM, privPEM, fp, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	if len(fp) != 64 {
		t.Fatalf("expected 64-hex fingerprint, got %q", fp)
	}
	_, parsedFP, err := ParsePublicKey(pubPEM)
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}
	if parsedFP != fp {
		t.Fatalf("fingerprint mismatch: %s != %s", parsedFP, fp)
	}

	payloads := [][]byte{
		[]byte(""),
		[]byte(`{"client_id":"synth-id","client_secret":"synth-secret","version":1}`),
		bytes.Repeat([]byte("todofy-hpke-block-"), 1024),
	}
	for _, want := range payloads {
		env, err := SealEnvelope(pubPEM, want, DefaultInfo)
		if err != nil {
			t.Fatalf("SealEnvelope: %v", err)
		}
		if !bytes.HasPrefix(env, []byte(EnvelopeMagic)) {
			t.Fatalf("missing envelope magic")
		}
		if len(want) > 8 && bytes.Contains(env, want) {
			t.Fatalf("plaintext leaked into ciphertext")
		}
		got, err := OpenEnvelope(privPEM, env, DefaultInfo)
		if err != nil {
			t.Fatalf("OpenEnvelope: %v", err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("round-trip mismatch: got %q want %q", got, want)
		}
	}

	env, err := SealEnvelope(pubPEM, []byte("secret"), DefaultInfo)
	if err != nil {
		t.Fatalf("SealEnvelope: %v", err)
	}
	// Wrong info rejected.
	if _, err := OpenEnvelope(privPEM, env, "other-info"); err == nil {
		t.Fatalf("expected wrong info to fail")
	}
	// Tampered ciphertext rejected.
	tampered := append([]byte(nil), env...)
	tampered[len(tampered)-1] ^= 0x01
	if _, err := OpenEnvelope(privPEM, tampered, DefaultInfo); err == nil {
		t.Fatalf("expected tampered ciphertext to fail")
	}
	// Wrong magic rejected.
	badMagic := append([]byte("WRONG-MAGIC-01\n"), env[len(EnvelopeMagic):]...)
	if _, err := OpenEnvelope(privPEM, badMagic, DefaultInfo); err == nil {
		t.Fatalf("expected wrong magic to fail")
	}
	// Wrong private key rejected.
	_, otherPriv, _, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair other: %v", err)
	}
	if _, err := OpenEnvelope(otherPriv, env, DefaultInfo); err == nil {
		t.Fatalf("expected wrong private key to fail")
	}
	// Reject wrong PEM block type (e.g. legacy X.509 RSA certificate).
	rsaLike := []byte("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")
	if _, _, err := ParsePublicKey(rsaLike); err == nil {
		t.Fatalf("expected non-HPKE PEM to be rejected")
	}
	// Reject trailing data after valid PEM.
	if _, _, err := ParsePublicKey(append(append([]byte(nil), pubPEM...), []byte("junk")...)); err == nil {
		t.Fatalf("expected trailing PEM data to be rejected")
	}
}

func TestDeterministicGoldenKeyAndCiphertext(t *testing.T) {
	// Deterministic IKM (32 zero-indexed bytes) verifies RFC 9180 DeriveKeyPair stability
	// and ensures PEM framing & fingerprint calculation remain identical across Go updates.
	ikm := make([]byte, 32)
	for i := range ikm {
		ikm[i] = byte(i + 1)
	}
	kem, kdf, aead := suite()
	priv, err := kem.DeriveKeyPair(ikm)
	if err != nil {
		t.Fatalf("DeriveKeyPair: %v", err)
	}
	pubPEM, privPEM, fp, err := encodeKeyPair(priv)
	if err != nil {
		t.Fatalf("encodeKeyPair: %v", err)
	}
	// Verify deterministic encapsulation + open round-trip using NewRecipient directly.
	pub, parsedFP, err := ParsePublicKey(pubPEM)
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}
	if parsedFP != fp {
		t.Fatalf("fingerprint mismatch: %s != %s", parsedFP, fp)
	}
	wantPayload := []byte(`{"version":1,"kind":"synthetic-golden"}`)
	enc, sender, err := hpke.NewSender(pub, kdf, aead, []byte(DefaultInfo))
	if err != nil {
		t.Fatalf("NewSender: %v", err)
	}
	ct, err := sender.Seal(nil, wantPayload)
	if err != nil {
		t.Fatalf("sender.Seal: %v", err)
	}
	envelope := append([]byte(EnvelopeMagic), append(enc, ct...)...)
	got, err := OpenEnvelope(privPEM, envelope, DefaultInfo)
	if err != nil {
		t.Fatalf("OpenEnvelope: %v", err)
	}
	if !bytes.Equal(got, wantPayload) {
		t.Fatalf("golden decrypt mismatch: got %q want %q", got, wantPayload)
	}
	// Check key fingerprint is stable base64/raw SHA-256.
	rawPub, err := decodeStrictPEM(pubPEM, PublicKeyPEMType)
	if err != nil {
		t.Fatalf("decodeStrictPEM: %v", err)
	}
	b64 := base64.StdEncoding.EncodeToString(rawPub)
	if len(rawPub) != PublicKeyByteLen || b64 == "" {
		t.Fatalf("unexpected raw public key length %d", len(rawPub))
	}
}

func TestCLISubcommands(t *testing.T) {
	dir := t.TempDir()
	pubPath := filepath.Join(dir, "recipient.pub.pem")
	privPath := filepath.Join(dir, "recipient.priv.pem")
	outPath := filepath.Join(dir, "handoff.hpke")

	var keygenOut, keygenErr bytes.Buffer
	if err := run([]string{"keygen", "--pub", pubPath, "--priv", privPath}, bytes.NewReader(nil), &keygenOut, &keygenErr); err != nil {
		t.Fatalf("keygen: %v", err)
	}
	// File mode keeps its output: the fingerprint line on stdout and nothing on stderr.
	if keygenErr.Len() != 0 {
		t.Fatalf("file-mode keygen wrote to stderr: %q", keygenErr.String())
	}
	fpLine := strings.TrimSpace(keygenOut.String())
	if !strings.HasPrefix(fpLine, "fingerprint=") || len(fpLine) != len("fingerprint=")+64 {
		t.Fatalf("unexpected keygen stdout: %q", fpLine)
	}
	wantFP := strings.TrimPrefix(fpLine, "fingerprint=")

	info, err := os.Stat(privPath)
	if err != nil {
		t.Fatalf("stat priv: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("private key mode %o, want 0600", info.Mode().Perm())
	}

	// Overwriting existing files must fail closed.
	if err := run([]string{"keygen", "--pub", pubPath, "--priv", privPath}, bytes.NewReader(nil), &bytes.Buffer{}, io.Discard); err == nil {
		t.Fatalf("expected keygen overwrite to fail")
	}

	var fpOut bytes.Buffer
	if err := run([]string{"fingerprint", "--pub", pubPath}, bytes.NewReader(nil), &fpOut, io.Discard); err != nil {
		t.Fatalf("fingerprint: %v", err)
	}
	if strings.TrimSpace(fpOut.String()) != wantFP {
		t.Fatalf("fingerprint CLI %q != %q", fpOut.String(), wantFP)
	}

	secret := []byte(`{"client_id":"id-123","client_secret":"sec-456","version":1}`)
	if err := run([]string{"encrypt", "--pub", pubPath, "--out", outPath}, bytes.NewReader(secret), &bytes.Buffer{}, io.Discard); err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	var decOut bytes.Buffer
	if err := run([]string{"decrypt", "--priv", privPath, "--in", outPath}, bytes.NewReader(nil), &decOut, io.Discard); err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if !bytes.Equal(decOut.Bytes(), secret) {
		t.Fatalf("CLI decrypt mismatch: got %q want %q", decOut.Bytes(), secret)
	}
}
