package newsletter

import (
	"context"
	"errors"
	"net/http"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/answer"
	"github.com/ziyixi/todofy/platform/go/declared"
)

const (
	maxCounts = 4 << 10
	maxCount  = 100_000
)

// Counters are what an operation counts, each of them in every answer.
var Counters = []string{"checked", "confirmed", "absent", "retried", "conflict", "unavailable", "remaining"}

// The reasons an operation failed, as its receipt carries them.
var (
	ErrUnavailable    = errors.New("newsletter_unavailable")
	ErrUnauthorized   = errors.New("newsletter_unauthorized")
	ErrNotionDisabled = errors.New("notion_disabled")
	ErrDraining       = errors.New("newsletter_draining")
	ErrInvalidAnswer  = errors.New("newsletter_invalid_answer")
)

// Operator starts operations in the engine with a credential of their own.
type Operator struct{ engine *goservice.Dependency }

// OpenOperator prepares calls with the operations token.
func OpenOperator(token string) (Operator, error) {
	engine, err := declared.NewsletterOps.Open(token, tracing.Transport)
	return Operator{engine: engine}, err
}

// Run posts to one of the engine's operation routes, once, and returns what the engine counted.
func (o Operator) Run(ctx context.Context, path string) (map[string]int32, error) {
	if o.engine == nil {
		return nil, ErrUnavailable
	}
	response, err := o.engine.Do(ctx, goservice.Request{
		Method:  http.MethodPost,
		Path:    path,
		Limit:   maxCounts,
		Once:    true,
		Answers: []int{http.StatusServiceUnavailable},
	})
	if err != nil {
		return nil, ErrUnavailable
	}
	if response.Status == http.StatusUnauthorized {
		return nil, ErrUnauthorized
	}
	object, err := answer.Read(response)
	switch {
	case err != nil:
		return nil, ErrUnavailable
	case response.Status != http.StatusOK:
		return nil, refusal(response.Status, object)
	}
	return counters(object)
}

func refusal(status int, object answer.Object) error {
	reason := object.Text("error")
	switch {
	case !object.Has("error"):
	case status == http.StatusConflict && reason == "notion_disabled":
		return ErrNotionDisabled
	case status == http.StatusServiceUnavailable && reason == "deployment_draining":
		return ErrDraining
	}
	return ErrUnavailable
}

func counters(object answer.Object) (map[string]int32, error) {
	version, _ := answer.Field[int](object, "version")
	if version != 1 || !object.Has(append([]string{"version"}, Counters...)...) {
		return nil, ErrInvalidAnswer
	}
	counted := make(map[string]int32, len(Counters))
	for _, name := range Counters {
		value, ok := count(object, name)
		if !ok || value > maxCount {
			return nil, ErrInvalidAnswer
		}
		counted[name] = value
	}
	return counted, nil
}
