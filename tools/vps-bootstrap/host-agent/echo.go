package main

import (
	"context"
	"os"
	"time"
)

// The echo: proof that the daemon's path back through the connector works, before a change and after it (contract
// "Run" step 11 and "Converge" --echo-fd).

// AwaitEcho publishes state (echoing or confirming) with a fresh root nonce for the request and polls echo.json every
// Config.Poll until it names the request and that nonce, or timeout passes (TRANSPORT_UNCONFIRMED). An unsafe or
// malformed echo counts as not yet.
func (a Agent) AwaitEcho(ctx context.Context, state string, answer Answer, timeout time.Duration) error {
	// TODO(WP3): a.Random.Nonce; publish Progress(state, answer, nonce); loop ReadEcho / a.Clock.After(a.Config.Poll)
	// until a.Clock.After(timeout).
	return errNotImplemented
}

// confirmer is the post-change confirmation for one request: wait for the echo, then write ConfirmLine once to
// converge's fd 4 and close it. Without the echo it closes nothing early and writes nothing: converge rolls back on its
// own.
func (a Agent) confirmer(ctx context.Context, answer Answer) func(echo *os.File) error {
	// TODO(WP3): AwaitEcho(ctx, StateConfirming, answer, ConvergeConfirmWait); on success write ConfirmLine.
	return func(*os.File) error { return errNotImplemented }
}
