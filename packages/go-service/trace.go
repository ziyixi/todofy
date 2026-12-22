package goservice

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"regexp"
)

// The runtime only carries the W3C trace context from a request to the calls it causes; what records spans plugs into
// Observe. A request without a valid traceparent has no trace.

type traceKey struct{}

var traceparentPattern = regexp.MustCompile(`\A00-([0-9a-f]{32})-[0-9a-f]{16}-([0-9a-f]{2})\z`)

func withTrace(ctx context.Context, traceparent string) context.Context {
	if !traceparentPattern.MatchString(traceparent) {
		return ctx
	}
	return context.WithValue(ctx, traceKey{}, traceparent)
}

func traceOf(ctx context.Context) string {
	trace, _ := ctx.Value(traceKey{}).(string)
	return trace
}

func traceID(traceparent string) string {
	if match := traceparentPattern.FindStringSubmatch(traceparent); match != nil {
		return match[1]
	}
	return ""
}

// childTrace is the same trace with a new span: the outbound call.
func childTrace(traceparent string) string {
	var span [8]byte
	_, _ = rand.Read(span[:])
	match := traceparentPattern.FindStringSubmatch(traceparent)
	return "00-" + match[1] + "-" + hex.EncodeToString(span[:]) + "-" + match[2]
}
