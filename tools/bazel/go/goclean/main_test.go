package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckFormat(t *testing.T) {
	clean := []byte("package sample\n\nfunc ok() int {\n\treturn 1\n}\n")
	if _, finding, err := CheckFormat("ok.go", clean); err != nil || finding != nil {
		t.Fatalf("clean source failed: finding=%v err=%v", finding, err)
	}
	messy := []byte("package sample\nfunc bad() int{return 1}\n")
	formatted, finding, err := CheckFormat("bad.go", messy)
	if err != nil || finding == nil || finding.Rule != "rule GO-STYLE" {
		t.Fatalf("expected GO-STYLE finding, got finding=%v err=%v", finding, err)
	}
	if !bytes.Equal(formatted, []byte("package sample\n\nfunc bad() int { return 1 }\n")) {
		t.Fatalf("unexpected formatted output:\n%s", formatted)
	}
}

func TestCheckSizeLimits(t *testing.T) {
	t.Run("clean file passes", func(t *testing.T) {
		src := []byte("package sample\n\nfunc add(a, b int) int {\n\treturn a + b\n}\n")
		if got := CheckSize("ok.go", src); len(got) != 0 {
			t.Fatalf("expected no findings, got %v", got)
		}
	})

	t.Run("too many parameters fails", func(t *testing.T) {
		src := []byte("package sample\n\nfunc many(a, b, c, d, e, f int) int { return a }\n")
		got := CheckSize("many.go", src)
		if len(got) != 1 || !strings.Contains(got[0].Detail, "6 parameters") {
			t.Fatalf("expected parameter finding, got %v", got)
		}
	})

	t.Run("receiver does not count as positional parameter", func(t *testing.T) {
		src := []byte("package sample\n\ntype S struct{}\n\nfunc (S) ok(a, b, c, d, e int) int { return a }\n")
		if got := CheckSize("recv.go", src); len(got) != 0 {
			t.Fatalf("expected no findings, got %v", got)
		}
	})

	t.Run("complexity above 20 fails", func(t *testing.T) {
		var b strings.Builder
		b.WriteString("package sample\n\nfunc branchy(x int) int {\n")
		for i := 0; i < 20; i++ {
			fmt.Fprintf(&b, "\tif x == %d {\n\t\treturn %d\n\t}\n", i, i)
		}
		b.WriteString("\treturn 0\n}\n")
		got := CheckSize("branchy.go", []byte(b.String()))
		if len(got) != 1 || !strings.Contains(got[0].Detail, "cyclomatic complexity 21") {
			t.Fatalf("expected complexity finding, got %v", got)
		}
	})

	t.Run("long function fails in source but allowed in tests", func(t *testing.T) {
		var b strings.Builder
		b.WriteString("package sample\n\nfunc longFn() int {\n\tx := 0\n")
		for i := 0; i < 120; i++ {
			b.WriteString("\tx++\n")
		}
		b.WriteString("\treturn x\n}\n")
		if got := CheckSize("long.go", []byte(b.String())); len(got) != 1 || !strings.Contains(got[0].Detail, "code lines") {
			t.Fatalf("expected function length finding in source, got %v", got)
		}
		if got := CheckSize("long_test.go", []byte(b.String())); len(got) != 0 {
			t.Fatalf("expected test file function length exemption, got %v", got)
		}
	})

	t.Run("long file fails even with comments ignored", func(t *testing.T) {
		var b strings.Builder
		b.WriteString("package sample\n\n// comment lines do not count\n")
		for i := 0; i < 1005; i++ {
			fmt.Fprintf(&b, "var v%d = %d\n", i, i)
		}
		got := CheckSize("huge.go", []byte(b.String()))
		if len(got) != 1 || !strings.Contains(got[0].Detail, "file has") {
			t.Fatalf("expected file length finding, got %v", got)
		}
	})
}

func TestRunFormatWrite(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "sample.go")
	if err := os.WriteFile(file, []byte("package sample\nfunc x(){}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errBuf bytes.Buffer
	if code := run([]string{"-mode=format", "-root", dir, "sample.go"}, &out, &errBuf); code != 1 {
		t.Fatalf("expected exit 1 before write, got %d (%s)", code, errBuf.String())
	}
	out.Reset()
	if code := run([]string{"-mode=format", "-write", "-root", dir, "sample.go"}, &out, &errBuf); code != 0 {
		t.Fatalf("expected exit 0 on write, got %d (%s)", code, errBuf.String())
	}
	out.Reset()
	if code := run([]string{"-mode=format", "-root", dir, "sample.go"}, &out, &errBuf); code != 0 {
		t.Fatalf("expected exit 0 after write, got %d (%s)", code, out.String())
	}
}
