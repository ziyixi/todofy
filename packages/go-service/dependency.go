package goservice

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	"google.golang.org/protobuf/proto"
)

// DependencySpec is one `[[dependencies]]` entry of app.toml, as the generated declaration carries it.
type DependencySpec struct {
	ID string
	// OriginVariable names the environment variable that holds the service's origin.
	OriginVariable string
	// Attempt bounds one attempt, Deadline all of them with the waits between them.
	Attempt  time.Duration
	Deadline time.Duration
	Attempts int
}

// Observation is one attempt of an outbound call, for tracing and counters. It names the route, never its query, and
// holds nothing of a body.
type Observation struct {
	Dependency string
	Method     string
	Path       string
	Attempt    int
	Started    time.Time
	Duration   time.Duration
	// Status is the HTTP status, 0 without an answer.
	Status  int
	TraceID string
}

// Observe is told of every outbound attempt when it is set. It must return at once and must not fail.
var Observe func(Observation)

var originPattern = regexp.MustCompile(`\A(?:https://[a-z0-9.-]+(?::\d+)?|http://[a-z0-9.-]+(?::\d+)?)\z`)

// Dependency calls another service within the limits app.toml declares for it.
type Dependency struct {
	spec       DependencySpec
	origin     string
	credential string
}

// Open reads the dependency's origin from the environment; credential is its bearer token. nil without an origin: the
// service runs without this dependency.
func (s DependencySpec) Open(credential string) (*Dependency, error) {
	origin := strings.TrimRight(strings.TrimSpace(os.Getenv(s.OriginVariable)), "/")
	if origin == "" {
		return nil, nil
	}
	if !originPattern.MatchString(origin) {
		return nil, errors.New(s.OriginVariable + " is not an origin")
	}
	scale, err := timeScale()
	if err != nil {
		return nil, err
	}
	s.Attempt = time.Duration(float64(s.Attempt) * scale)
	s.Deadline = time.Duration(float64(s.Deadline) * scale)
	return &Dependency{spec: s, origin: origin, credential: credential}, nil
}

// Request is one call. Only a request that may run twice is repeated.
type Request struct {
	Method  string
	Path    string
	Query   string
	Headers map[string]string
	Body    []byte
	// Limit bounds the answer's body, 1 MiB by default.
	Limit int
	// Once marks a request that must not be repeated: a write without an idempotency key.
	Once bool
}

var repeatable = []int{0, http.StatusTooManyRequests, http.StatusInternalServerError, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout}

// Do sends a request until it is answered, its attempts are used up or the deadline comes, whichever is first; the
// caller's own context ends it too. Any answer that is not repeatable is returned, whatever its status. Without one the
// error is UNAVAILABLE with the reason <ID>_UNAVAILABLE, which callers may repeat.
func (d *Dependency) Do(ctx context.Context, request Request) (gojobkit.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, d.spec.Deadline)
	defer cancel()
	attempts := d.spec.Attempts
	if request.Once {
		attempts = 1
	}
	for attempt := 1; ; attempt++ {
		answer := d.attempt(ctx, request, attempt)
		if !slices.Contains(repeatable, answer.Status) {
			return answer, d.checkSize(request, answer)
		}
		if attempt >= attempts || !pause(ctx, backoff(answer, attempt)) {
			return gojobkit.Response{}, d.unavailable()
		}
	}
}

// Call is Do for one rpc: wire JSON both ways, and any answer but 200 is an error. Generated clients call it.
func (d *Dependency) Call(ctx context.Context, path string, mayRepeat bool, request, answer proto.Message) error {
	body, err := wirejson.Marshal(request, wirejson.WriteOptions{})
	if err != nil {
		return err
	}
	response, err := d.Do(ctx, Request{
		Method:  http.MethodPost,
		Path:    path,
		Headers: map[string]string{"Content-Type": jsonType},
		Body:    body,
		Once:    !mayRepeat,
	})
	if err != nil {
		return err
	}
	if response.Status != http.StatusOK {
		return NewError(Internal, d.reason("REFUSED"), d.spec.ID+" refused the call")
	}
	if _, err := wirejson.Unmarshal(response.Body, answer, wirejson.ReadOptions{}); err != nil {
		return NewError(Unavailable, d.reason("ANSWER_INVALID"), d.spec.ID+" answered something else")
	}
	return nil
}

func (d *Dependency) checkSize(request Request, answer gojobkit.Response) error {
	limit := request.Limit
	if limit <= 0 {
		limit = gojobkit.DefaultLimit
	}
	if len(answer.Body) > limit {
		return NewError(Internal, d.reason("ANSWER_TOO_LARGE"), d.spec.ID+" answered more than allowed")
	}
	return nil
}

func (d *Dependency) attempt(ctx context.Context, request Request, number int) gojobkit.Response {
	headers := map[string]string{"User-Agent": "personal-cloud-service/1"}
	if d.credential != "" {
		headers["Authorization"] = "Bearer " + d.credential
	}
	trace := traceOf(ctx)
	if trace != "" {
		headers["traceparent"] = childTrace(trace)
	}
	for name, value := range request.Headers {
		headers[name] = value
	}
	url := d.origin + request.Path
	if request.Query != "" {
		url += "?" + request.Query
	}
	started := time.Now()
	answer := gojobkit.Send(gojobkit.RequestSpec{
		Context: ctx,
		URL:     url,
		Method:  request.Method,
		Headers: headers,
		Body:    request.Body,
		Timeout: d.spec.Attempt,
		Limit:   request.Limit,
	})
	if Observe != nil {
		Observe(Observation{
			Dependency: d.spec.ID,
			Method:     request.Method,
			Path:       request.Path,
			Attempt:    number,
			Started:    started,
			Duration:   time.Since(started),
			Status:     answer.Status,
			TraceID:    traceID(trace),
		})
	}
	return answer
}

func (d *Dependency) unavailable() *Error {
	return NewError(Unavailable, d.reason("UNAVAILABLE"), d.spec.ID+" did not answer in time")
}

func (d *Dependency) reason(what string) string { return strings.ToUpper(d.spec.ID) + "_" + what }

// backoff waits 100, 200, 400 ms… or what Retry-After asks for: a caller is waiting, unlike in a batch job.
func backoff(answer gojobkit.Response, attempt int) time.Duration {
	if seconds, err := strconv.Atoi(answer.Headers["retry-after"]); err == nil && seconds >= 0 {
		return time.Duration(seconds) * time.Second
	}
	return time.Duration(100<<(attempt-1)) * time.Millisecond
}

// pause waits, and is false when the context ends first or would.
func pause(ctx context.Context, wait time.Duration) bool {
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) <= wait {
		return false
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

// timeScale lets a fault test wait milliseconds for limits of seconds: SERVICE_TIME_SCALE is above 0 and at most 1, so
// it can shorten the declared limits and never extend them.
func timeScale() (float64, error) {
	raw := os.Getenv("SERVICE_TIME_SCALE")
	if raw == "" {
		return 1, nil
	}
	scale, err := strconv.ParseFloat(raw, 64)
	if err != nil || !(scale > 0 && scale <= 1) {
		return 0, fmt.Errorf("SERVICE_TIME_SCALE must be above 0 and at most 1")
	}
	return scale, nil
}
