// Package gojobkit provides standard-library helpers for Go VPS batch jobs, mirroring packages/py-jobkit:
// fixed failure codes, one-JSON-line event logging, SIGTERM deadline handling, secret loading, bounded
// retrying HTTP requests without redirects, Dropbox block content hashing, create-only StorageObjects
// batch uploads, listing/reads, and `.storage-cleanup/<id>.json` rolling retention manifest submission.
package gojobkit

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	UserAgent       = "personal-cloud-job/1"
	DefaultTimeout  = 60 * time.Second
	DefaultLimit    = 1 << 20
	DefaultAttempts = 4
	DefaultMaxDelay = 60 * time.Second
)

var (
	codePattern = regexp.MustCompile(`\A[a-z][a-z0-9_]{0,63}\z`)
	jobPattern  = regexp.MustCompile(`\A[a-z][a-z0-9-]{0,62}\z`)

	codesMu      sync.RWMutex
	failureCodes = map[string]string{
		"internal":               "an unexpected failure (its text is never logged)",
		"deadline":               "the job was stopped (SIGTERM) before it finished",
		"secret_missing":         "a credential is neither in its variable nor in the file <NAME>_FILE names",
		"report_key_invalid":     "the Fleet report key is not 64 hex digits",
		"storage_origin_invalid": "Storage's origin is not https (or the loopback)",
		"object_empty":           "an empty object cannot go in a batch",
		"object_too_large":       "an object is larger than the job reads",
		"batch_header_too_large": "a batch's X-Storage-Batch header is over 8,192 bytes",
		"upload_refused":         "Storage refused a batch, or kept answering it as retryable",
		"upload_unreachable":     "Storage did not answer a batch",
		"list_refused":           "Storage refused a list page",
		"list_invalid":           "a list page is not the documented shape",
		"list_too_long":          "a listing has more pages than the job reads",
		"read_refused":           "Storage refused a read",
		"storage_unreachable":    "Storage did not answer a list page or a read",
		"cleanup_invalid":        "a cleanup manifest could not be built",
	}
)

// DeclareCodes registers fixed job failure codes; declaring the same code with a different meaning fails.
func DeclareCodes(codes map[string]string) error {
	codesMu.Lock()
	defer codesMu.Unlock()
	for code, meaning := range codes {
		if !codePattern.MatchString(code) || meaning == "" {
			return errors.New("a failure code is lowercase snake case with a meaning")
		}
		if prev, exists := failureCodes[code]; exists && prev != meaning {
			return errors.New("failure code declared twice with different meanings: " + code)
		}
	}
	for code, meaning := range codes {
		failureCodes[code] = meaning
	}
	return nil
}

// JobError carries a declared failure code safe to emit into logs.
type JobError struct {
	Code string
}

func (e *JobError) Error() string {
	return e.Code
}

// NewJobError returns a *JobError for a declared code, or panics if undeclared (programming error).
func NewJobError(code string) *JobError {
	codesMu.RLock()
	_, ok := failureCodes[code]
	codesMu.RUnlock()
	if !ok {
		panic("undeclared failure code: " + code)
	}
	return &JobError{Code: code}
}

// Emit writes one compact JSON line `{"event":event,...fields}` to out (os.Stdout when nil).
// Field values must be plain scalars (string, int, int64, float64, bool, nil).
func Emit(out io.Writer, event string, fields map[string]any) error {
	if out == nil {
		out = os.Stdout
	}
	var buf bytes.Buffer
	buf.WriteString(`{"event":`)
	writePlainJSON(&buf, event)
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := fields[k]
		if !isPlainValue(v) {
			return errors.New("event field is not a plain value: " + k)
		}
		buf.WriteByte(',')
		writePlainJSON(&buf, k)
		buf.WriteByte(':')
		writePlainJSON(&buf, v)
	}
	buf.WriteString("}\n")
	_, err := out.Write(buf.Bytes())
	return err
}

func isPlainValue(v any) bool {
	switch v.(type) {
	case nil, string, bool, int, int32, int64, uint, uint32, uint64, float64:
		return true
	default:
		return false
	}
}

func writePlainJSON(buf *bytes.Buffer, v any) {
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	b := bytes.TrimSuffix(tmp.Bytes(), []byte("\n"))
	buf.Write(b)
}

// RunOptions configures Run for tests.
type RunOptions struct {
	Out   io.Writer
	Clock func() time.Time
	// StopIsClean lets a main that returned within its grace after SIGTERM say itself how the job ended.
	StopIsClean bool
}

// Run wraps a job's main function, emitting started/done/failed JSON lines and converting SIGTERM to code "deadline".
func Run(job string, mainFn func() (map[string]any, error), opts RunOptions) (int, error) {
	return RunContext(job, 0, func(context.Context) (map[string]any, error) { return mainFn() }, opts)
}

// RunContext is Run for a main that can be stopped: SIGTERM ends its context, and the main then has up to grace to
// return (to record that it failed, say) before the process goes on to its exit. Whatever it returns by then, the job
// failed with code "deadline", unless opts.StopIsClean.
func RunContext(
	job string,
	grace time.Duration,
	mainFn func(context.Context) (map[string]any, error),
	opts RunOptions,
) (int, error) {
	if !jobPattern.MatchString(job) {
		return 1, errors.New("a job name is lowercase with dashes")
	}
	out := opts.Out
	if out == nil {
		out = os.Stdout
	}
	clock := opts.Clock
	if clock == nil {
		clock = time.Now
	}
	started := clock()
	if err := Emit(out, "started", map[string]any{"job": job}); err != nil {
		return 1, err
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGTERM)
	defer signal.Stop(sigCh)

	type outcome struct {
		counts map[string]any
		err    error
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan outcome, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				doneCh <- outcome{err: errors.New("panic")}
			}
		}()
		counts, err := mainFn(ctx)
		doneCh <- outcome{counts: counts, err: err}
	}()

	var res outcome
	select {
	case <-sigCh:
		cancel()
		res = outcome{err: NewJobError("deadline")}
		if grace > 0 {
			select {
			case ended := <-doneCh:
				if opts.StopIsClean {
					res = ended
				}
			case <-time.After(grace):
			}
		}
	case res = <-doneCh:
	}

	took := max(int64(0), int64(math.Round(clock().Sub(started).Seconds()*1000)))
	if res.err != nil {
		code := "internal"
		var je *JobError
		if errors.As(res.err, &je) {
			code = je.Code
		}
		_ = Emit(out, "failed", map[string]any{"job": job, "code": code, "duration_ms": took})
		return 1, nil
	}
	fields := map[string]any{"job": job, "duration_ms": took}
	for k, v := range res.counts {
		fields[k] = v
	}
	_ = Emit(out, "done", fields)
	return 0, nil
}

// Secret reads a credential from env[name] or from the file named by env[name+"_FILE"].
func Secret(name string, lookup func(string) (string, bool)) (string, error) {
	if lookup == nil {
		lookup = os.LookupEnv
	}
	if val, ok := lookup(name); ok && val != "" {
		return val, nil
	}
	if filePath, ok := lookup(name + "_FILE"); ok && filePath != "" {
		raw, err := os.ReadFile(filePath)
		if err == nil {
			trimmed := strings.TrimSpace(string(raw))
			if trimmed != "" {
				return trimmed, nil
			}
		}
	}
	return "", NewJobError("secret_missing")
}

// Response is one HTTP attempt's answer; Status == 0 means network failure or timeout.
type Response struct {
	Status  int
	Headers map[string]string
	Body    []byte
}

// RequestSpec describes one HTTP request passed to a Transport.
type RequestSpec struct {
	// Context ends the attempt early; nil never does.
	Context context.Context
	URL     string
	Method  string
	Headers map[string]string
	Body    []byte
	Timeout time.Duration
	Limit   int
	// RoundTripper carries the request, for a server that proves itself with its own certificate authority; nil is
	// net/http's default.
	RoundTripper http.RoundTripper
}

// Transport performs a single HTTP attempt without following redirects.
type Transport func(spec RequestSpec) Response

// Send performs one HTTP attempt using net/http without following redirects, capping body reads at limit+1 bytes.
func Send(spec RequestSpec) Response {
	timeout := spec.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	limit := spec.Limit
	if limit <= 0 {
		limit = DefaultLimit
	}
	var bodyReader io.Reader
	if spec.Body != nil {
		bodyReader = bytes.NewReader(spec.Body)
	}
	ctx := spec.Context
	if ctx == nil {
		ctx = context.Background()
	}
	req, err := http.NewRequestWithContext(ctx, spec.Method, spec.URL, bodyReader)
	if err != nil {
		return Response{Status: 0}
	}
	for k, v := range spec.Headers {
		req.Header.Set(k, v)
	}
	client := &http.Client{
		Transport: spec.RoundTripper,
		Timeout:   timeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return Response{Status: 0}
	}
	defer resp.Body.Close()
	headers := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		if len(vals) > 0 {
			headers[strings.ToLower(k)] = vals[0]
		}
	}
	readLimit := limit
	if resp.StatusCode >= 400 && readLimit > (1<<16) {
		readLimit = 1 << 16
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, int64(readLimit)+1))
	if err != nil {
		return Response{Status: 0}
	}
	return Response{Status: resp.StatusCode, Headers: headers, Body: data}
}

// retryable are the statuses Request repeats unless its options name others; 0 is no answer.
var retryable = []int{0, 429, 500, 502, 503, 504}

// RetryDelay returns Retry-After seconds if numeric, else 4, 8, 16... seconds, capped at maxDelay.
func RetryDelay(answer Response, attempt int, maxDelay time.Duration) time.Duration {
	if maxDelay <= 0 {
		maxDelay = DefaultMaxDelay
	}
	if after := answer.Headers["retry-after"]; after != "" && isAllASCIIUint(after) {
		if secs, err := strconv.Atoi(after); err == nil {
			d := time.Duration(secs) * time.Second
			if d > maxDelay {
				return maxDelay
			}
			return d
		}
	}
	backoff := time.Duration(1<<(attempt+2)) * time.Second
	if backoff > maxDelay || backoff <= 0 {
		return maxDelay
	}
	return backoff
}

func isAllASCIIUint(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return len(s) > 0
}

// RequestOptions controls retries, timeout, limits and transport for Request. A nil Retryable means the default
// statuses (0, 429, 500, 502, 503 and 504, where 0 is no answer).
type RequestOptions struct {
	Method    string
	Headers   map[string]string
	Body      []byte
	Timeout   time.Duration
	Limit     int
	Attempts  int
	Retryable []int
	MaxDelay  time.Duration
	Sleep     func(time.Duration)
	Transport Transport
}

// Request sends an HTTP request with User-Agent: personal-cloud-job/1 and bounded retries on retryable statuses.
func Request(url string, opts RequestOptions) (Response, error) {
	return RequestContext(context.Background(), url, opts)
}

// RequestContext is Request until ctx ends: that stops the attempt under way, and none follows it.
func RequestContext(ctx context.Context, url string, opts RequestOptions) (Response, error) {
	method := opts.Method
	if method == "" {
		method = http.MethodGet
	}
	attempts := opts.Attempts
	if attempts == 0 {
		attempts = DefaultAttempts
	}
	if attempts < 1 {
		return Response{}, fmt.Errorf("attempts must be at least 1")
	}
	transport := opts.Transport
	if transport == nil {
		transport = Send
	}
	repeats := opts.Retryable
	if repeats == nil {
		repeats = retryable
	}
	headers := make(map[string]string, len(opts.Headers)+1)
	headers["User-Agent"] = UserAgent
	for k, v := range opts.Headers {
		headers[k] = v
	}
	for attempt := 0; attempt < attempts; attempt++ {
		answer := transport(RequestSpec{
			Context: ctx,
			URL:     url,
			Method:  method,
			Headers: headers,
			Body:    opts.Body,
			Timeout: opts.Timeout,
			Limit:   opts.Limit,
		})
		if err := ctx.Err(); err != nil {
			return Response{}, err
		}
		if !slices.Contains(repeats, answer.Status) || attempt == attempts-1 {
			return answer, nil
		}
		if err := pause(ctx, opts.Sleep, RetryDelay(answer, attempt, opts.MaxDelay)); err != nil {
			return Response{}, err
		}
	}
	return Response{}, fmt.Errorf("attempts must be at least 1")
}

func pause(ctx context.Context, sleep func(time.Duration), delay time.Duration) error {
	if sleep != nil {
		sleep(delay)
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(delay):
		return nil
	}
}
