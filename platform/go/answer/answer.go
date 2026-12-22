// Package answer reads the small JSON objects services without a proto answer with, one field at a time.
package answer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
)

// ErrUnusable is an answer that is not the JSON object asked for. What it held stays out of the error.
var ErrUnusable = errors.New("the answer is not usable")

// Object is a JSON object whose fields are read as they are needed.
type Object map[string]json.RawMessage

// Get reads the object a service has at path; dependency is nil when the service is not configured.
func Get(ctx context.Context, dependency *goservice.Dependency, path string, limit int) (Object, error) {
	if dependency == nil {
		return nil, ErrUnusable
	}
	response, err := dependency.Do(ctx, goservice.Request{
		Method:  http.MethodGet,
		Path:    path,
		Headers: map[string]string{"Accept": "application/json"},
		Limit:   limit,
	})
	if err != nil || response.Status != http.StatusOK {
		return nil, ErrUnusable
	}
	return Read(response)
}

// Read is the JSON object of an answer, whatever its status.
func Read(response gojobkit.Response) (Object, error) {
	contentType, _, _ := strings.Cut(response.Headers["content-type"], ";")
	var object Object
	if !strings.EqualFold(strings.TrimSpace(contentType), "application/json") ||
		json.Unmarshal(response.Body, &object) != nil || object == nil {
		return nil, ErrUnusable
	}
	return object, nil
}

// Has reports whether the object has exactly these fields.
func (o Object) Has(names ...string) bool {
	if len(o) != len(names) {
		return false
	}
	for _, name := range names {
		if _, ok := o[name]; !ok {
			return false
		}
	}
	return true
}

// Field is one field of exactly this type; a missing one, null and another type are not ok.
func Field[T any](o Object, name string) (value T, ok bool) {
	raw, ok := o[name]
	if !ok || bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, &value) != nil {
		var none T
		return none, false
	}
	return value, true
}

// Text is a field's string, or "".
func (o Object) Text(name string) string {
	text, _ := Field[string](o, name)
	return text
}
