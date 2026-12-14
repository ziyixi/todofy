package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
)

const maxInputBytes = 16 * 1024 * 1024

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: hpke-tool <keygen|fingerprint|encrypt|decrypt> [flags]")
	}
	switch args[0] {
	case "keygen":
		return runKeygen(args[1:], stdout)
	case "fingerprint":
		return runFingerprint(args[1:], stdin, stdout)
	case "encrypt":
		return runEncrypt(args[1:], stdin, stdout)
	case "decrypt":
		return runDecrypt(args[1:], stdin, stdout)
	default:
		return fmt.Errorf("unknown subcommand %q", args[0])
	}
}

func runKeygen(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	pubPath := fs.String("pub", "", "output file for PEM public key")
	privPath := fs.String("priv", "", "output file for PEM private key (0600, created exclusively)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *pubPath == "" || *privPath == "" || *pubPath == *privPath {
		return errors.New("keygen requires distinct --pub and --priv file paths")
	}
	pubPEM, privPEM, fp, err := GenerateKeyPair()
	if err != nil {
		return err
	}
	if err := writeExclusive(*privPath, privPEM, 0o600); err != nil {
		return err
	}
	if err := writeExclusive(*pubPath, pubPEM, 0o644); err != nil {
		_ = os.Remove(*privPath)
		return err
	}
	_, err = fmt.Fprintf(stdout, "fingerprint=%s\n", fp)
	return err
}

func runFingerprint(args []string, stdin io.Reader, stdout io.Writer) error {
	fs := flag.NewFlagSet("fingerprint", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	pubPath := fs.String("pub", "-", "PEM public key file (or - for stdin)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	data, err := readInput(*pubPath, stdin)
	if err != nil {
		return err
	}
	_, fp, err := ParsePublicKey(data)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintln(stdout, fp)
	return err
}

func runEncrypt(args []string, stdin io.Reader, stdout io.Writer) error {
	fs := flag.NewFlagSet("encrypt", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	pubPath := fs.String("pub", "", "PEM public key file")
	inPath := fs.String("in", "-", "plaintext input file (or - for stdin)")
	outPath := fs.String("out", "-", "ciphertext output file (or - for stdout)")
	info := fs.String("info", DefaultInfo, "HPKE info binding string")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *pubPath == "" {
		return errors.New("encrypt requires --pub")
	}
	pubPEM, err := readBoundedFile(*pubPath)
	if err != nil {
		return err
	}
	plaintext, err := readInput(*inPath, stdin)
	if err != nil {
		return err
	}
	envelope, err := SealEnvelope(pubPEM, plaintext, *info)
	if err != nil {
		return err
	}
	return writeOutput(*outPath, envelope, stdout, 0o600)
}

func runDecrypt(args []string, stdin io.Reader, stdout io.Writer) error {
	fs := flag.NewFlagSet("decrypt", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	privPath := fs.String("priv", "", "PEM private key file")
	inPath := fs.String("in", "-", "ciphertext input file (or - for stdin)")
	outPath := fs.String("out", "-", "plaintext output file (or - for stdout)")
	info := fs.String("info", DefaultInfo, "HPKE info binding string")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *privPath == "" {
		return errors.New("decrypt requires --priv")
	}
	privPEM, err := readBoundedFile(*privPath)
	if err != nil {
		return err
	}
	envelope, err := readInput(*inPath, stdin)
	if err != nil {
		return err
	}
	plaintext, err := OpenEnvelope(privPEM, envelope, *info)
	if err != nil {
		return err
	}
	return writeOutput(*outPath, plaintext, stdout, 0o600)
}

func readInput(path string, stdin io.Reader) ([]byte, error) {
	if path == "-" {
		limited := io.LimitReader(stdin, maxInputBytes+1)
		data, err := io.ReadAll(limited)
		if err != nil {
			return nil, err
		}
		if len(data) > maxInputBytes {
			return nil, errors.New("input exceeds maximum size")
		}
		return data, nil
	}
	return readBoundedFile(path)
}

func readBoundedFile(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxInputBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxInputBytes {
		return nil, errors.New("file exceeds maximum size")
	}
	return data, nil
}

func writeOutput(path string, data []byte, stdout io.Writer, mode os.FileMode) error {
	if path == "-" {
		_, err := stdout.Write(data)
		return err
	}
	return writeExclusive(path, data, mode)
}

func writeExclusive(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, writeErr := f.Write(data)
	closeErr := f.Close()
	if writeErr != nil {
		_ = os.Remove(path)
		return writeErr
	}
	if closeErr != nil {
		_ = os.Remove(path)
		return closeErr
	}
	return nil
}
