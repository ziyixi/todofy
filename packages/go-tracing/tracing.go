// Package tracing is request tracing for the Go services on the VPS, on the OpenTelemetry SDK: the counterpart of
// packages/tracing for the Workers, and the same promises. A span leaves the process as the few fields export.go names;
// a store that is down, slow or not configured costs the service nothing.
//
//	defer tracing.Start("newsletter", declared.Traces)()            // once, in main
//	handler := tracing.Handler(mux)                               // a listener's requests
//	declared.Storage.Open(key, tracing.Transport)                 // calls to another service
//	err := tracing.Step(ctx, "backup.upload", []string{id}, run)  // a step of a piece of work
//	durable.Options{Dir: dir, Around: tracing.Try}                // every try of the service's jobs
package tracing

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric/noop"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

const (
	scope = "github.com/ziyixi/todofy/packages/go-tracing"
	// stopGrace bounds what a stopping process waits for its last spans.
	stopGrace = 3 * time.Second
	// tokenInfo separates the exporters' token from every other one derived from the same key.
	tokenInfo = "todofy traces ingest v1"
	reportKey = "FLEET_REPORT_HMAC_KEY"
	tokenFile = "TRACES_TOKEN_FILE"

	stepKey   = attribute.Key("todofy.step")
	workKey   = attribute.Key("todofy.work")
	statusKey = attribute.Key("http.response.status_code")
)

var (
	stepName = regexp.MustCompile(`\A[a-z][a-z0-9_.-]{0,63}\z`)
	// An opaque ID. Anything else, an address or a title above all, is left out.
	workID     = regexp.MustCompile(`\A[A-Za-z0-9][A-Za-z0-9_:-]{7,79}\z`)
	propagator = propagation.TraceContext{}
	// unrecorded is a parent that is not sampled, so no step and no call below it is recorded either.
	unrecorded = trace.NewSpanContext(trace.SpanContextConfig{TraceID: trace.TraceID{1}, SpanID: trace.SpanID{1}})
)

// derive makes the exporters' token from the Fleet report key, "" from anything else.
// tools/cloud-config/trace-export.mjs derives the same, and the store holds its digest.
func derive(secret string) string {
	key, err := hex.DecodeString(secret)
	if err != nil || len(key) != sha256.Size {
		return ""
	}
	derived, err := hkdf.Key(sha256.New, key, nil, tokenInfo, sha256.Size)
	if err != nil {
		return ""
	}
	return "trc_" + base64.RawURLEncoding.EncodeToString(derived)
}

// token is the exporters' token of this process: the one its deployment prepared (Prepare), or its own from the Fleet
// report key where the service holds that key anyway.
func token() string {
	if raw, err := os.ReadFile(os.Getenv(tokenFile)); err == nil {
		return strings.TrimSpace(string(raw))
	}
	return derive(strings.TrimSpace(os.Getenv(reportKey)))
}

// Prepare is the command that writes the token into TRACES_TOKEN_FILE for a service that must not hold the Fleet report
// key. It runs before that service, in a container of its own that alone has the key. A token that cannot be made or
// written costs the service its traces, never its start.
func Prepare([]string) error {
	const readable = 0o444
	if made := derive(strings.TrimSpace(os.Getenv(reportKey))); made != "" {
		_ = os.WriteFile(os.Getenv(tokenFile), []byte(made), readable)
	}
	return nil
}

// Start records the process's spans under the service's name, sends them to the store app.toml declares and returns
// the function that sends the last of them. Without the store's origin or a token nothing is recorded: tracing never
// keeps a service from starting.
func Start(service string, store goservice.DependencySpec) (stop func()) {
	token := token()
	destination, err := store.Open(token)
	if err != nil || destination == nil || token == "" {
		return func() {}
	}
	return start(service, destination.Do)
}

func start(service string, send sender) func() {
	provider := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(&exporter{send: send}),
		sdktrace.WithResource(resource.NewSchemaless(attribute.String("service.name", service))),
	)
	// The SDK's own errors name the store's address and the reason; a full queue or a store that is down is no event of
	// the service, and the store's silence is a signal of its own (contracts/ops-v1, Traces).
	otel.SetErrorHandler(otel.ErrorHandlerFunc(func(error) {}))
	otel.SetTracerProvider(provider)
	var once sync.Once
	return func() {
		once.Do(func() {
			ctx, cancel := context.WithTimeout(context.Background(), stopGrace)
			defer cancel()
			_ = provider.Shutdown(ctx)
		})
	}
}

func tracer() trace.Tracer { return otel.Tracer(scope) }

// Handler records each request of a listener, under its route's pattern, as part of the caller's trace when it sent
// one. The health page is left out: the cluster asks for it every few seconds. So is, with all it does, a request
// without a trace for one of the `polled` paths, which a program asks again and again until the answer changes.
func Handler(next http.Handler, polled ...string) http.Handler {
	recorded := otelhttp.NewHandler(next, "request",
		otelhttp.WithPropagators(propagator),
		otelhttp.WithMeterProvider(noop.NewMeterProvider()),
		otelhttp.WithSpanNameFormatter(func(_ string, r *http.Request) string {
			if r.Pattern == "" {
				return "request"
			}
			return r.Pattern
		}),
		otelhttp.WithFilter(func(r *http.Request) bool { return r.URL.Path != "/healthz" }),
	)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("traceparent") == "" && slices.Contains(polled, r.URL.Path) {
			next.ServeHTTP(w, r.WithContext(trace.ContextWithSpanContext(r.Context(), unrecorded)))
			return
		}
		recorded.ServeHTTP(w, r)
	})
}

// Transport records each attempt of a call to another service and gives it the trace to go on with: a goservice.Wrap.
func Transport(called goservice.DependencySpec, next gojobkit.Transport) gojobkit.Transport {
	return func(spec gojobkit.RequestSpec) gojobkit.Response {
		ctx := spec.Context
		if ctx == nil {
			ctx = context.Background()
		}
		ctx, span := tracer().Start(ctx, "call."+called.ID, trace.WithSpanKind(trace.SpanKindClient))
		defer span.End()
		headers := make(map[string]string, len(spec.Headers)+1)
		for key, value := range spec.Headers {
			headers[key] = value
		}
		propagator.Inject(ctx, propagation.MapCarrier(headers))
		spec.Context, spec.Headers = ctx, headers
		answer := next(spec)
		if answer.Status > 0 {
			span.SetAttributes(statusKey.Int(answer.Status))
		}
		if answer.Status == 0 || answer.Status >= http.StatusInternalServerError {
			span.SetStatus(codes.Error, "")
		}
		return answer
	}
}

// Within is Transport for a client that takes no context, such as go-jobkit's StorageObjects: its calls belong to the
// step that ctx is of. When they end is still the client's to say.
func Within(ctx context.Context) goservice.Wrap {
	step := trace.SpanContextFromContext(ctx)
	return func(called goservice.DependencySpec, next gojobkit.Transport) gojobkit.Transport {
		send := Transport(called, next)
		return func(spec gojobkit.RequestSpec) gojobkit.Response {
			own := spec.Context
			if own == nil {
				own = context.Background()
			}
			spec.Context = trace.ContextWithSpanContext(own, step)
			return send(spec)
		}
	}
}

// Try runs one try of a scheduled job as a step, for the Around of go-jobkit's durable.Options. The slot is the work's
// ID, so the tries of one slot belong together.
func Try(ctx context.Context, job string, slot time.Time, try func(context.Context) error) error {
	return Step(ctx, "job."+job, []string{job + ":" + slot.UTC().Format("20060102T1504")}, try)
}

// Step runs one step of the work the IDs stand for in a span of its own and returns its error. Steps that share an ID
// belong together, whenever and wherever they ran; that one failed is noted, its message is not.
func Step(ctx context.Context, name string, work []string, run func(context.Context) error) error {
	ctx, span := tracer().Start(ctx, name)
	defer span.End()
	if stepName.MatchString(name) {
		span.SetAttributes(stepKey.String(name))
	}
	ids := make([]string, 0, len(work))
	for _, id := range work {
		if workID.MatchString(id) {
			ids = append(ids, id)
		}
	}
	if len(ids) > 0 {
		span.SetAttributes(workKey.String(strings.Join(ids, ",")))
	}
	err := run(ctx)
	if err != nil {
		span.SetStatus(codes.Error, "")
	}
	return err
}
