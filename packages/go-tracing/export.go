package tracing

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

// exporter sends finished spans as OTLP/HTTP JSON (opentelemetry-proto ExportTraceServiceRequest, IDs in hex), which
// the store reads; the SDK's own exporter speaks only protobuf. It sends the fields below and no other: an
// instrumentation library's addresses, queries and user agents stay in the process.
type exporter struct{ send sender }

// sender is goservice.Dependency.Do: the store within the limits app.toml declares for it.
type sender func(context.Context, goservice.Request) (gojobkit.Response, error)

var (
	errNotStored = errors.New("the trace store did not take an export")
	// What the store accepts as a name: a route's "POST /v1/blobs/{digest}" becomes POST.v1.blobs.digest.
	notInName = regexp.MustCompile(`[^A-Za-z0-9_.:-]+`)
	sent      = map[attribute.Key]bool{stepKey: true, workKey: true, statusKey: true}
)

const maxName = 64

type (
	document struct {
		ResourceSpans []resourceSpans `json:"resourceSpans"`
	}
	resourceSpans struct {
		Resource   described    `json:"resource"`
		ScopeSpans []scopeSpans `json:"scopeSpans"`
	}
	described struct {
		Attributes []keyValue `json:"attributes"`
	}
	scopeSpans struct {
		Spans []span `json:"spans"`
	}
	span struct {
		TraceID    string     `json:"traceId"`
		SpanID     string     `json:"spanId"`
		Parent     string     `json:"parentSpanId,omitempty"`
		Name       string     `json:"name"`
		Kind       int        `json:"kind"`
		Start      string     `json:"startTimeUnixNano"`
		End        string     `json:"endTimeUnixNano"`
		Attributes []keyValue `json:"attributes,omitempty"`
		Links      []link     `json:"links,omitempty"`
		Status     *status    `json:"status,omitempty"`
	}
	keyValue struct {
		Key   string `json:"key"`
		Value value  `json:"value"`
	}
	value struct {
		Text   *string `json:"stringValue,omitempty"`
		Number *string `json:"intValue,omitempty"`
	}
	link struct {
		TraceID string `json:"traceId"`
		SpanID  string `json:"spanId"`
	}
	status struct {
		Code int `json:"code"`
	}
)

// statusError is OTLP's StatusCode ERROR, which the SDK numbers differently.
const statusError = 2

// ExportSpans sends one batch, once: spans the store does not take are dropped, never kept for a retry.
func (e *exporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if len(spans) == 0 {
		return nil
	}
	body, err := json.Marshal(encode(spans))
	if err != nil {
		return err
	}
	answer, err := e.send(ctx, goservice.Request{
		Method:  http.MethodPost,
		Path:    "/v1/traces",
		Headers: map[string]string{"Content-Type": "application/json"},
		Body:    body,
		Once:    true,
	})
	if err == nil && answer.Status != http.StatusOK {
		return errNotStored
	}
	return err
}

// Shutdown has nothing to close.
func (*exporter) Shutdown(context.Context) error { return nil }

// encode writes the spans of one process, which share its resource.
func encode(spans []sdktrace.ReadOnlySpan) document {
	service := ""
	if found, ok := spans[0].Resource().Set().Value("service.name"); ok {
		service = found.AsString()
	}
	encoded := make([]span, len(spans))
	for i, finished := range spans {
		encoded[i] = encodeSpan(finished)
	}
	return document{ResourceSpans: []resourceSpans{{
		Resource:   described{Attributes: []keyValue{{Key: "service.name", Value: value{Text: &service}}}},
		ScopeSpans: []scopeSpans{{Spans: encoded}},
	}}}
}

func encodeSpan(finished sdktrace.ReadOnlySpan) span {
	encoded := span{
		TraceID: finished.SpanContext().TraceID().String(),
		SpanID:  finished.SpanContext().SpanID().String(),
		Name:    name(finished.Name()),
		Kind:    int(finished.SpanKind()),
		Start:   strconv.FormatInt(finished.StartTime().UnixNano(), 10),
		End:     strconv.FormatInt(finished.EndTime().UnixNano(), 10),
	}
	if finished.Parent().SpanID().IsValid() {
		encoded.Parent = finished.Parent().SpanID().String()
	}
	for _, found := range finished.Attributes() {
		if sent[found.Key] {
			encoded.Attributes = append(encoded.Attributes, keyValue{Key: string(found.Key), Value: scalar(found.Value)})
		}
	}
	for _, linked := range finished.Links() {
		context := linked.SpanContext
		encoded.Links = append(encoded.Links, link{TraceID: context.TraceID().String(), SpanID: context.SpanID().String()})
	}
	if finished.Status().Code == codes.Error {
		encoded.Status = &status{Code: statusError}
	}
	return encoded
}

func scalar(found attribute.Value) value {
	text := found.Emit()
	if found.Type() == attribute.INT64 {
		return value{Number: &text}
	}
	return value{Text: &text}
}

func name(raw string) string {
	cleaned := strings.Trim(notInName.ReplaceAllString(raw, "."), ".")
	return cleaned[:min(len(cleaned), maxName)]
}
