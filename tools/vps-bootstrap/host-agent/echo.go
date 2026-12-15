package main

import (
	"context"
	"os"
	"time"
)

// The echo: proof that the daemon's path back through the connector works, before a change and after it (contract
// "Run" step 11 and "Converge" --echo-fd).

// DetailInterrupted is TRANSPORT_UNCONFIRMED's detail when the agent was stopped before converge started.
const DetailInterrupted = "interrupted"

// AwaitEcho publishes state (echoing or confirming) with a fresh root nonce for the request and polls echo.json every
// Config.Poll until it names the request and that nonce, or timeout passes (TRANSPORT_UNCONFIRMED). An unsafe or
// malformed echo counts as not yet.
func (a Agent) AwaitEcho(ctx context.Context, state string, answer Answer, timeout time.Duration) error {
	if ctx.Err() != nil {
		return refuse(CodeTransportUnconfirmed, DetailInterrupted)
	}
	nonce, err := a.Random.Nonce()
	if err != nil {
		return err
	}
	if !noncePattern.MatchString(nonce) {
		return refuse(CodeHostStateInvalid, "random")
	}
	a.publishBestEffort(Progress(state, answer, nonce))
	deadline := a.Clock.After(timeout)
	for {
		echo, err := ReadEcho(a.Paths, a.IDs)
		if err == nil && echo.Protocol == Protocol && echo.RequestID == answer.RequestID && echo.Nonce == nonce {
			return nil
		}
		select {
		case <-ctx.Done():
			return refuse(CodeTransportUnconfirmed, DetailInterrupted)
		case <-deadline:
			return refuse(CodeTransportUnconfirmed, "")
		case <-a.Clock.After(a.pollInterval()):
		}
	}
}

// confirmer is the post-change confirmation for one request: wait for the echo, then write ConfirmLine once to
// converge's fd 4 and close it. Without the echo it closes nothing early and writes nothing: converge rolls back on its
// own. It returns once converge closes the pipe's write end (converge.go follow), whatever it was waiting for.
func (a Agent) confirmer(ctx context.Context, answer Answer) func(echo *os.File) error {
	return func(echo *os.File) error {
		wait, stop := context.WithCancel(ctx)
		defer stop()
		go a.watchClosed(wait, echo, stop)
		if err := a.AwaitEcho(wait, StateConfirming, answer, ConvergeConfirmWait); err != nil {
			return err
		}
		_, err := echo.Write([]byte(ConfirmLine))
		_ = echo.Close()
		if err != nil {
			return refuse(CodeTransportUnconfirmed, "confirm_write")
		}
		return nil
	}
}

// watchClosed cancels the confirmation's wait once echo is closed (follow closes it when converge's output ends): a
// write of nothing fails on a closed file and writes nothing to converge.
func (a Agent) watchClosed(ctx context.Context, echo *os.File, cancel context.CancelFunc) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.Clock.After(a.pollInterval()):
		}
		if _, err := echo.Write(nil); err != nil {
			cancel()
			return
		}
	}
}

// pollInterval is Config.Poll, or the default when unset.
func (a Agent) pollInterval() time.Duration {
	if a.Config.Poll <= 0 {
		return DefaultPoll
	}
	return a.Config.Poll
}
