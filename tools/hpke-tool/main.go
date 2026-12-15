package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
)

const maxInputBytes = 16 * 1024 * 1024

const usage = "usage: hpke-tool <keygen|public|fingerprint|encrypt|decrypt> [flags]"

var (
	errPrivateToTerminal = errors.New("keygen --priv - refuses to write a private key to a terminal; pipe stdout into the vault")
	errPubWithStdoutPriv = errors.New("keygen --priv - writes only the private key; derive the public key with public --priv -")
	errInvalidPrivateKey = errors.New("invalid private key")
)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// run executes one subcommand. A private key goes only to stdout (keygen --priv -) or a 0600 file; stderr carries
// only the fingerprint line of keygen --priv - and public.
func run(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	switch args[0] {
	case "keygen":
		return runKeygen(args[1:], stdout, stderr)
	case "public":
		return runPublic(args[1:], stdin, stdout, stderr)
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

// isTerminal reports whether w is a character device, such as a terminal. A stdout that cannot be inspected counts
// as one, so a private key is never written where it might be shown. /dev/null is a character device too, and is
// refused as well: a key thrown away there is never wanted.
func isTerminal(w io.Writer) bool {
	file, ok := w.(*os.File)
	if !ok {
		return false
	}
	info, err := file.Stat()
	if err != nil {
		return true
	}
	return info.Mode()&os.ModeCharDevice != 0
}

func runKeygen(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	pubPath := fs.String("pub", "", "output file for PEM public key (not with --priv -)")
	privPath := fs.String("priv", "", "output file for PEM private key (0600, created exclusively), or - for stdout")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *privPath == "-" {
		pubGiven := false
		fs.Visit(func(f *flag.Flag) { pubGiven = pubGiven || f.Name == "pub" })
		if pubGiven {
			return errPubWithStdoutPriv
		}
		if fs.NArg() != 0 {
			return errors.New("keygen --priv - takes no other arguments")
		}
		return keygenToStdout(stdout, stderr)
	}
	if *pubPath == "" || *privPath == "" || *pubPath == *privPath || *pubPath == "-" {
		return errors.New("keygen requires distinct --pub and --priv file paths, or --priv - alone")
	}
	return keygenToFiles(*pubPath, *privPath, stdout)
}

// keygenToStdout writes a new private key PEM to stdout and its public key's fingerprint line to stderr. It refuses
// before generating anything when stdout is a terminal.
func keygenToStdout(stdout, stderr io.Writer) error {
	if isTerminal(stdout) {
		return errPrivateToTerminal
	}
	_, privPEM, fp, err := GenerateKeyPair()
	if err != nil {
		return err
	}
	if _, err := stdout.Write(privPEM); err != nil {
		return err
	}
	_, err = fmt.Fprintf(stderr, "fingerprint=%s\n", fp)
	return err
}

func keygenToFiles(pubPath, privPath string, stdout io.Writer) error {
	pubPEM, privPEM, fp, err := GenerateKeyPair()
	if err != nil {
		return err
	}
	if err := writeExclusive(privPath, privPEM, 0o600); err != nil {
		return err
	}
	if err := writeExclusive(pubPath, pubPEM, 0o644); err != nil {
		_ = os.Remove(privPath)
		return err
	}
	_, err = fmt.Fprintf(stdout, "fingerprint=%s\n", fp)
	return err
}

// runPublic reads a private key PEM (a file, or - for stdin) and writes the matching public key PEM to stdout and
// its fingerprint line to stderr. Nothing of the private key is printed, not even in an error.
func runPublic(args []string, stdin io.Reader, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("public", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	privPath := fs.String("priv", "", "PEM private key file (or - for stdin)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 || *privPath == "" {
		return errors.New("public requires --priv <file|->")
	}
	privPEM, err := readInput(*privPath, stdin)
	if err != nil {
		return err
	}
	priv, err := ParsePrivateKey(privPEM)
	if err != nil {
		return errInvalidPrivateKey
	}
	pubPEM, fp, err := PublicKeyPEM(priv)
	if err != nil {
		return errInvalidPrivateKey
	}
	if _, err := stdout.Write(pubPEM); err != nil {
		return err
	}
	_, err = fmt.Fprintf(stderr, "fingerprint=%s\n", fp)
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
