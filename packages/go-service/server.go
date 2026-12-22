// Package goservice is the runtime every Go service on the VPS shares, the counterpart of packages/worker-kit on
// Cloudflare: routes from the proto's HTTP bindings, wire JSON in and out, google.rpc.Status errors, a health page,
// listeners that finish their requests on SIGTERM, and calls to other services that end in time (dependency.go).
//
// An application writes its handlers and hands them to code generated from its proto (tools/service-kit/defs.bzl
// go_service_library). docs/service-kit.md is the guide.
package goservice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ziyixi/todofy/proto/go/wirejson"
	"google.golang.org/protobuf/proto"
)

const jsonType = "application/json"

// Options are what an application decides about its API; everything else is the same for every service.
type Options struct {
	// Name appears in developer messages: "Invalid <Name> wire JSON request".
	Name string
	// Domain is the ErrorInfo domain of every error.
	Domain string
	// ReasonPrefix goes before the runtime's own reasons: "KV_" makes INVALID_REQUEST into KV_INVALID_REQUEST.
	ReasonPrefix string
	// BadRequest is the reason of a request the runtime refuses, for a service whose proto names one; without it the
	// reasons are INVALID_REQUEST, INVALID_CONTENT_TYPE and BODY_TOO_LARGE.
	BadRequest string
	// MaxBodyBytes bounds a JSON body; a larger one is refused before it is parsed.
	MaxBodyBytes int
	// Authorize runs before any byte of the body is read. The context it returns reaches the handler. Without one, every
	// call but the health page is refused.
	Authorize func(*http.Request) (context.Context, error)
	// MapError turns the application's own errors into answers. nil answers INTERNAL, which no caller repeats.
	MapError func(error) *Error
}

// Mux serves one listener's routes.
type Mux struct {
	http.ServeMux
	options Options
}

// NewMux returns an empty Mux.
func NewMux(options Options) *Mux {
	if options.Authorize == nil {
		options.Authorize = func(*http.Request) (context.Context, error) {
			return nil, NewError(PermissionDenied, options.ReasonPrefix+"NO_CALLERS", "This service names no callers")
		}
	}
	return &Mux{options: options}
}

// Unary registers one rpc of a proto service; generated code calls it.
func Unary[Q, A proto.Message](m *Mux, pattern string, newRequest func() Q, call func(context.Context, Q) (A, error)) {
	m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		answer, err := unary(m, r, newRequest(), call)
		if err != nil {
			m.writeError(w, err)
			return
		}
		write(w, http.StatusOK, jsonType, nil, answer)
	})
}

func unary[Q, A proto.Message](m *Mux, r *http.Request, request Q, call func(context.Context, Q) (A, error)) ([]byte, error) {
	ctx, err := m.options.Authorize(r)
	if err != nil {
		return nil, err
	}
	if r.URL.RawQuery != "" {
		return nil, m.refuse("INVALID_REQUEST", "This method takes no query parameters")
	}
	raw, err := m.readBody(r, m.options.MaxBodyBytes, jsonType)
	if err != nil {
		return nil, err
	}
	if _, err := wirejson.Unmarshal(raw, request, wirejson.ReadOptions{Strict: true}); err != nil {
		return nil, m.refuse("INVALID_REQUEST", "Invalid "+m.options.Name+" wire JSON request")
	}
	answer, err := call(ctx, request)
	if err != nil {
		return nil, err
	}
	return wirejson.Marshal(answer, wirejson.WriteOptions{})
}

// Raw is an answer that is not a proto message.
type Raw struct {
	// ContentType defaults to application/octet-stream.
	ContentType string
	Headers     map[string]string
	Body        []byte
}

// RawJSON is a Raw of a plain JSON value, for the few answers without a message.
func RawJSON(value any) (*Raw, error) {
	body, err := json.Marshal(value)
	return &Raw{ContentType: jsonType, Body: body}, err
}

// RawRoute describes a route no proto can: a binary body or answer.
type RawRoute struct {
	// Pattern is an http.ServeMux pattern with its method.
	Pattern string
	// ContentType and MaxBodyBytes bound the body; without a ContentType the route reads none.
	ContentType  string
	MaxBodyBytes int
	// Check refuses a request before its body is read.
	Check func(*http.Request) error
	Serve func(context.Context, *http.Request, []byte) (*Raw, error)
}

// Raw registers a route without a proto.
func (m *Mux) Raw(route RawRoute) {
	m.HandleFunc(route.Pattern, func(w http.ResponseWriter, r *http.Request) {
		answer, err := m.raw(route, r)
		if err != nil {
			m.writeError(w, err)
			return
		}
		contentType := answer.ContentType
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		write(w, http.StatusOK, contentType, answer.Headers, answer.Body)
	})
}

func (m *Mux) raw(route RawRoute, r *http.Request) (*Raw, error) {
	ctx, err := m.options.Authorize(r)
	if err != nil {
		return nil, err
	}
	if route.Check != nil {
		if err := route.Check(r); err != nil {
			return nil, err
		}
	}
	var body []byte
	if route.ContentType != "" {
		if body, err = m.readBody(r, route.MaxBodyBytes, route.ContentType); err != nil {
			return nil, err
		}
	}
	return route.Serve(ctx, r, body)
}

// Health registers GET /healthz: 200 with which release of the service is running, which the platform's status API
// compares with the release it was given, and the facts if there are any; or the error's status when those cannot be
// read. It needs no credentials, so facts carry versions and counters only.
func (m *Mux) Health(service string, facts func() (map[string]any, error)) {
	identity := map[string]any{"service": service, "status": "ok", "source_sha": nil}
	if sha := SourceSHA(BuildInfoPath()); sha != "" {
		identity["source_sha"] = sha
	}
	request := strings.ToUpper(strings.ReplaceAll(service, "-", "_")) + "_RELEASE_REQUEST_ID"
	m.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		answer := map[string]any{"release_request_id": os.Getenv(request)}
		if facts != nil {
			values, err := facts()
			if err != nil {
				m.writeError(w, err)
				return
			}
			maps.Copy(answer, values)
		}
		maps.Copy(answer, identity)
		raw, err := json.Marshal(answer)
		if err != nil {
			m.writeError(w, err)
			return
		}
		write(w, http.StatusOK, jsonType, nil, raw)
	})
}

func (m *Mux) refuse(reason, message string) *Error {
	if m.options.BadRequest != "" {
		return NewError(InvalidArgument, m.options.BadRequest, message)
	}
	return NewError(InvalidArgument, m.options.ReasonPrefix+reason, message)
}

func (m *Mux) readBody(r *http.Request, limit int, contentType string) ([]byte, error) {
	sent, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if strings.ToLower(strings.TrimSpace(sent)) != contentType {
		return nil, m.refuse("INVALID_CONTENT_TYPE", "Use "+contentType)
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, int64(limit)+1))
	if err != nil {
		return nil, m.refuse("INVALID_REQUEST", "Invalid request body")
	}
	if len(raw) > limit {
		return nil, m.refuse("BODY_TOO_LARGE", "Request body exceeds limit")
	}
	return raw, nil
}

func write(w http.ResponseWriter, status int, contentType string, headers map[string]string, body []byte) {
	header := w.Header()
	header.Set("Cache-Control", "no-store")
	header.Set("X-Content-Type-Options", "nosniff")
	header.Set("Content-Type", contentType)
	for name, value := range headers {
		header.Set(name, value)
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// Listener is one port of a service.
type Listener struct {
	Port    int
	Handler http.Handler
}

const (
	readHeaderTimeout = 15 * time.Second
	shutdownGrace     = 15 * time.Second
)

// Serve answers on every listener until SIGTERM or SIGINT, then lets the requests under way finish (at most 15 s). It
// returns early, with the error, when a listener fails.
func Serve(listeners ...Listener) error {
	stop, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	failed := make(chan error, len(listeners))
	servers := make([]*http.Server, len(listeners))
	for i, listener := range listeners {
		servers[i] = &http.Server{
			Addr:              fmt.Sprintf("0.0.0.0:%d", listener.Port),
			Handler:           listener.Handler,
			ReadHeaderTimeout: readHeaderTimeout,
		}
		go func() { failed <- servers[i].ListenAndServe() }()
	}
	var err error
	select {
	case <-stop.Done():
	case err = <-failed:
	}
	grace, done := context.WithTimeout(context.Background(), shutdownGrace)
	defer done()
	for _, server := range servers {
		_ = server.Shutdown(grace)
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
