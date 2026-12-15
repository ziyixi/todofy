// Package main implements a zero-dependency HPKE (RFC 9180) envelope tool for
// owner-held credential handoffs using Go's standard library MLKEM768-X25519
// hybrid KEM, HKDF-SHA256, and AES-256-GCM.
package main

import (
	"bytes"
	"crypto/hpke"
	"crypto/sha256"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
)

const (
	// PublicKeyPEMType frames a raw serialized MLKEM768-X25519 public key.
	PublicKeyPEMType = "TODOFY HPKE MLKEM768-X25519 PUBLIC KEY"
	// PrivateKeyPEMType frames a raw serialized MLKEM768-X25519 private key.
	PrivateKeyPEMType = "TODOFY HPKE MLKEM768-X25519 PRIVATE KEY"
	// DefaultInfo domain-separates platform handoff ciphertexts.
	DefaultInfo = "todofy-platform-export-v1"
	// EnvelopeMagic versions the binary envelope prefix before the RFC 9180 ciphertext.
	EnvelopeMagic = "TODOFY-HPKE-V1\n"
	// PublicKeyByteLen is ML-KEM-768 (1184) + X25519 (32) serialized bytes.
	PublicKeyByteLen = 1216
)

var (
	errInvalidPEM      = errors.New("invalid PEM block")
	errTrailingPEMData = errors.New("unexpected trailing data after PEM block")
	errInvalidEnvelope = errors.New("invalid HPKE envelope header")
)

func suite() (hpke.KEM, hpke.KDF, hpke.AEAD) {
	return hpke.MLKEM768X25519(), hpke.HKDFSHA256(), hpke.AES256GCM()
}

// GenerateKeyPair creates a fresh MLKEM768-X25519 key pair in PEM form and its
// lowercase SHA-256 public key fingerprint.
func GenerateKeyPair() (pubPEM, privPEM []byte, fingerprint string, err error) {
	kem, _, _ := suite()
	priv, err := kem.GenerateKey()
	if err != nil {
		return nil, nil, "", err
	}
	return encodeKeyPair(priv)
}

func encodeKeyPair(priv hpke.PrivateKey) (pubPEM, privPEM []byte, fingerprint string, err error) {
	privBytes, err := priv.Bytes()
	if err != nil {
		return nil, nil, "", err
	}
	pubPEM, fingerprint, err = PublicKeyPEM(priv)
	if err != nil {
		return nil, nil, "", err
	}
	privPEM = pem.EncodeToMemory(&pem.Block{Type: PrivateKeyPEMType, Bytes: privBytes})
	return pubPEM, privPEM, fingerprint, nil
}

// PublicKeyPEM derives the PEM-encoded public key of priv and its lowercase SHA-256 fingerprint, the same one
// ParsePublicKey returns for that PEM.
func PublicKeyPEM(priv hpke.PrivateKey) (pubPEM []byte, fingerprint string, err error) {
	pubBytes := priv.PublicKey().Bytes()
	if len(pubBytes) != PublicKeyByteLen {
		return nil, "", fmt.Errorf("unexpected public key length %d", len(pubBytes))
	}
	pubPEM = pem.EncodeToMemory(&pem.Block{Type: PublicKeyPEMType, Bytes: pubBytes})
	return pubPEM, fingerprintBytes(pubBytes), nil
}

func decodeStrictPEM(data []byte, expectedType string) ([]byte, error) {
	block, rest := pem.Decode(bytes.TrimSpace(data))
	if block == nil || block.Type != expectedType || len(block.Headers) != 0 {
		return nil, errInvalidPEM
	}
	if len(bytes.TrimSpace(rest)) != 0 {
		return nil, errTrailingPEMData
	}
	return block.Bytes, nil
}

func fingerprintBytes(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// ParsePublicKey validates a PEM-encoded MLKEM768-X25519 public key and returns
// both the parsed key and its SHA-256 fingerprint.
func ParsePublicKey(pemData []byte) (hpke.PublicKey, string, error) {
	raw, err := decodeStrictPEM(pemData, PublicKeyPEMType)
	if err != nil {
		return nil, "", err
	}
	if len(raw) != PublicKeyByteLen {
		return nil, "", fmt.Errorf("invalid public key length %d", len(raw))
	}
	kem, _, _ := suite()
	pub, err := kem.NewPublicKey(raw)
	if err != nil {
		return nil, "", err
	}
	return pub, fingerprintBytes(raw), nil
}

// ParsePrivateKey validates a PEM-encoded MLKEM768-X25519 private key.
func ParsePrivateKey(pemData []byte) (hpke.PrivateKey, error) {
	raw, err := decodeStrictPEM(pemData, PrivateKeyPEMType)
	if err != nil {
		return nil, err
	}
	kem, _, _ := suite()
	return kem.NewPrivateKey(raw)
}

// SealEnvelope encrypts plaintext to pubPEM under info and prefixes EnvelopeMagic.
func SealEnvelope(pubPEM, plaintext []byte, info string) ([]byte, error) {
	pub, _, err := ParsePublicKey(pubPEM)
	if err != nil {
		return nil, err
	}
	_, kdf, aead := suite()
	ct, err := hpke.Seal(pub, kdf, aead, []byte(info), plaintext)
	if err != nil {
		return nil, err
	}
	out := make([]byte, 0, len(EnvelopeMagic)+len(ct))
	out = append(out, EnvelopeMagic...)
	out = append(out, ct...)
	return out, nil
}

// OpenEnvelope verifies EnvelopeMagic and decrypts an HPKE envelope using privPEM.
func OpenEnvelope(privPEM, envelope []byte, info string) ([]byte, error) {
	if !bytes.HasPrefix(envelope, []byte(EnvelopeMagic)) {
		return nil, errInvalidEnvelope
	}
	priv, err := ParsePrivateKey(privPEM)
	if err != nil {
		return nil, err
	}
	_, kdf, aead := suite()
	return hpke.Open(priv, kdf, aead, []byte(info), envelope[len(EnvelopeMagic):])
}
