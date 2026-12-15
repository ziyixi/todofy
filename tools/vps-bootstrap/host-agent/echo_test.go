package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// echoHost is the slice of a host the echo reads: request/ as the daemon's 0700 directory under a temporary root.
type echoHost struct {
	t      *testing.T
	paths  Paths
	ids    IDs
	nonces *nonceList
}

func newEchoHost(t *testing.T) *echoHost {
	t.Helper()
	uid := os.Getuid()
	h := &echoHost{t: t, paths: PathsUnder(t.TempDir()), ids: IDs{Root: uid, Daemon: uid},
		nonces: &nonceList{nonces: []string{echoNonce, confirmNonce}}}
	for _, dir := range []string{h.paths.RequestDir, h.paths.StatusDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	_, err := ReadEcho(h.paths, h.ids)
	needsWork(t, err)
	if errorCode(err).Code != CodeRequestMissing {
		t.Fatalf("an empty request/ reads as %+v", errorCode(err))
	}
	return h
}

func (h *echoHost) agent() Agent {
	return Agent{Paths: h.paths, IDs: h.ids, Clock: runClock{now: time.Unix(0, 0)}, Random: h.nonces,
		Config: Config{Poll: 2 * time.Millisecond}}
}

// put writes echo.json as the daemon does (rename into place), or raw bytes when echo is nil.
func (h *echoHost) put(echo *Echo, raw []byte) {
	if echo != nil {
		raw = Encode(*echo)
	}
	temporary := filepath.Join(h.paths.RequestDir, ".echo.tmp")
	if err := os.WriteFile(temporary, raw, 0o600); err != nil {
		h.t.Error(err)
		return
	}
	if err := os.Rename(temporary, filepath.Join(h.paths.RequestDir, EchoFile)); err != nil {
		h.t.Error(err)
	}
}

// fixedNonce is a Random that fails or hands out one fixed value.
type fixedNonce struct {
	nonce string
	err   error
}

func (r fixedNonce) Nonce() (string, error) { return r.nonce, r.err }

// echoCase is one wait: the echo before it, the echo during it, and the answer.
type echoCase struct {
	name   string
	before func(h *echoHost)
	later  func(h *echoHost)
	cancel bool
	random Random
	want   want
}

func echoCases(t *testing.T) []echoCase {
	matching := &Echo{Nonce: echoNonce, Protocol: Protocol, RequestID: runRequestID}
	otherNonce := &Echo{Nonce: confirmNonce, Protocol: Protocol, RequestID: runRequestID}
	otherRequest := &Echo{Nonce: echoNonce, Protocol: Protocol, RequestID: "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e60"}
	unconfirmed := want{Code: CodeTransportUnconfirmed}
	return []echoCase{
		{name: "echoed", before: func(h *echoHost) { h.put(matching, nil) }},
		{name: "echoed_later", later: func(h *echoHost) { h.put(matching, nil) }},
		{name: "echoed_after_a_stale_echo", before: func(h *echoHost) { h.put(otherNonce, nil) },
			later: func(h *echoHost) { h.put(matching, nil) }},
		{name: "no_echo", want: unconfirmed},
		{name: "other_nonce", before: func(h *echoHost) { h.put(otherNonce, nil) }, want: unconfirmed},
		{name: "other_request", before: func(h *echoHost) { h.put(otherRequest, nil) }, want: unconfirmed},
		{name: "malformed", before: func(h *echoHost) { h.put(nil, []byte(`{"nonce":"`+echoNonce+`"}`)) },
			want: unconfirmed},
		{name: "symlink", before: func(h *echoHost) {
			target := filepath.Join(h.paths.Root, "echo.json")
			if err := os.WriteFile(target, Encode(*matching), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(h.paths.RequestDir, EchoFile)); err != nil {
				t.Fatal(err)
			}
		}, want: unconfirmed},
		{name: "interrupted", cancel: true, want: want{Code: CodeTransportUnconfirmed, Detail: DetailInterrupted}},
		{name: "random_fails", random: fixedNonce{err: refuse(CodeHostStateInvalid, "random")},
			want: want{Code: CodeHostStateInvalid, Detail: "random"}},
		{name: "random_malformed", random: fixedNonce{nonce: "short"},
			want: want{Code: CodeHostStateInvalid, Detail: "random"}},
	}
}

// TestAwaitEcho: the echo for this request and nonce ends the wait; others, unsafe files and the timeout do not.
func TestAwaitEcho(t *testing.T) {
	answer := Answer{RequestID: runRequestID}
	for _, tc := range echoCases(t) {
		t.Run(tc.name, func(t *testing.T) {
			h := newEchoHost(t)
			agent := h.agent()
			if tc.random != nil {
				agent.Random = tc.random
			}
			if tc.before != nil {
				tc.before(h)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.cancel {
				cancel()
			}
			if tc.later != nil {
				go func() {
					time.Sleep(20 * time.Millisecond)
					tc.later(h)
				}()
			}
			timeout := 150 * time.Millisecond
			if tc.want.Code == "" {
				timeout = 10 * time.Second
			}
			if got := errorCode(agent.AwaitEcho(ctx, StateEchoing, answer, timeout)); got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

// An interrupted wait ends promptly, not at the timeout.
func TestAwaitEchoInterrupt(t *testing.T) {
	h := newEchoHost(t)
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()
	started := time.Now()
	err := h.agent().AwaitEcho(ctx, StateEchoing, Answer{RequestID: runRequestID}, time.Minute)
	if got := errorCode(err); got != (want{Code: CodeTransportUnconfirmed, Detail: DetailInterrupted}) {
		t.Fatalf("got %+v", got)
	}
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("the wait took %v", elapsed)
	}
}

// TestConfirmer: confirmed is written once on fd 4 after the echo; nothing without it, and a wait without the echo
// ends once converge's output ends and the pipe's write end is closed.
func TestConfirmer(t *testing.T) {
	answer := Answer{RequestID: runRequestID}
	t.Run("echoed", func(t *testing.T) {
		h := newEchoHost(t)
		h.put(&Echo{Nonce: echoNonce, Protocol: Protocol, RequestID: runRequestID}, nil)
		read, write := echoPipe(t)
		if err := h.agent().confirmer(context.Background(), answer)(write); err != nil {
			t.Fatal(err)
		}
		if got := readPipe(t, read); got != ConfirmLine {
			t.Fatalf("fd 4 carried %q", got)
		}
	})
	t.Run("pipe_closed", func(t *testing.T) {
		h := newEchoHost(t)
		read, write := echoPipe(t)
		done := make(chan error, 1)
		go func() { done <- h.agent().confirmer(context.Background(), answer)(write) }()
		time.Sleep(20 * time.Millisecond)
		write.Close() // converge.go follow closes the write end once converge's output ends
		select {
		case err := <-done:
			if got := errorCode(err); got.Code != CodeTransportUnconfirmed {
				t.Fatalf("got %+v", got)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("the confirmation kept waiting after the pipe closed")
		}
		if got := readPipe(t, read); got != "" {
			t.Fatalf("fd 4 carried %q", got)
		}
	})
}

// echoPipe is an os.Pipe closed when the test ends.
func echoPipe(t *testing.T) (*os.File, *os.File) {
	t.Helper()
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		read.Close()
		write.Close()
	})
	return read, write
}

// readPipe reads what the pipe holds until its write end closes, within a bound.
func readPipe(t *testing.T, read *os.File) string {
	t.Helper()
	if err := read.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(read)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return string(out)
}
