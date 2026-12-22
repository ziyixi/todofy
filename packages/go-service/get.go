package goservice

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"

	"github.com/ziyixi/todofy/proto/go/wirejson"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// template is a GET binding's path. One field of the request may end it, whole ("{name=nodeStatus}") or from a prefix
// on ("{name=workloads/*}"); the other fields are the query.
var template = regexp.MustCompile(`\A(/[^{}]*?)(?:\{([a-z][a-z0-9_]*)=([^{}*]+)(\*?)\})?\z`)

type getRoute struct {
	before, field, value string
	open                 bool
}

func readTemplate(path string) getRoute {
	parts := template.FindStringSubmatch(path)
	if parts == nil {
		panic("goservice: unsupported GET path " + path)
	}
	return getRoute{before: parts[1], field: parts[2], value: parts[3], open: parts[4] != ""}
}

func (g getRoute) pattern() string {
	if g.open {
		return "GET " + g.before + g.value + "{rest}"
	}
	return "GET " + g.before + g.value
}

// Get registers one rpc that is a GET; generated code calls it with the binding's path.
func Get[Q, A proto.Message](m *Mux, path string, newRequest func() Q, call func(context.Context, Q) (A, error)) {
	route := readTemplate(path)
	m.HandleFunc(route.pattern(), func(w http.ResponseWriter, r *http.Request) {
		answer, err := get(m, r, route, newRequest(), call)
		if err != nil {
			m.writeError(w, err)
			return
		}
		write(w, http.StatusOK, jsonType, nil, answer)
	})
}

func get[Q, A proto.Message](m *Mux, r *http.Request, route getRoute, request Q, call func(context.Context, Q) (A, error)) ([]byte, error) {
	ctx, err := m.options.Authorize(r)
	if err != nil {
		return nil, err
	}
	if err := route.read(r, request); err != nil {
		return nil, m.refuse("INVALID_REQUEST", "Invalid "+m.options.Name+" request")
	}
	answer, err := call(ctx, request)
	if err != nil {
		return nil, err
	}
	return wirejson.Marshal(answer, wirejson.WriteOptions{})
}

// read fills the request from the path and the query, under the rules of the same message as a body.
func (g getRoute) read(r *http.Request, request proto.Message) error {
	values := map[string]any{}
	if g.field != "" {
		values[g.field] = g.value + r.PathValue("rest")
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return err
	}
	fields := request.ProtoReflect().Descriptor().Fields()
	for name, given := range query {
		field := fields.ByName(protoreflect.Name(name))
		if _, inPath := values[name]; inPath || field == nil || field.IsList() || len(given) != 1 {
			return errors.New("not a query field: " + name)
		}
		if values[name], err = queryValue(field.Kind(), given[0]); err != nil {
			return err
		}
	}
	raw, err := json.Marshal(values)
	if err != nil {
		return err
	}
	_, err = wirejson.Unmarshal(raw, request, wirejson.ReadOptions{Strict: true})
	return err
}

func queryValue(kind protoreflect.Kind, text string) (any, error) {
	switch kind {
	case protoreflect.StringKind:
		return text, nil
	case protoreflect.Int32Kind:
		if number, err := strconv.ParseInt(text, 10, 32); err == nil && strconv.FormatInt(number, 10) == text {
			return number, nil
		}
	case protoreflect.BoolKind:
		if text == "true" || text == "false" {
			return text == "true", nil
		}
	default:
	}
	return nil, errors.New("not a value of this query field")
}

// Get is Do for one rpc that is a GET: the message's fields in the path and the query, the answer in wire JSON.
// Generated clients call it.
func (d *Dependency) Get(ctx context.Context, path string, request, answer proto.Message) error {
	route := readTemplate(path)
	raw, err := wirejson.Marshal(request, wirejson.WriteOptions{})
	if err != nil {
		return err
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		return err
	}
	target := route.before
	if route.field != "" {
		value, _ := fields[route.field].(string)
		target += (&url.URL{Path: value}).EscapedPath()
		delete(fields, route.field)
	}
	query := url.Values{}
	for name, value := range fields {
		text, err := json.Marshal(value)
		if err != nil {
			return err
		}
		if given, ok := value.(string); ok {
			text = []byte(given)
		}
		query.Set(name, string(text))
	}
	response, err := d.Do(ctx, Request{Method: http.MethodGet, Path: target, Query: query.Encode()})
	if err != nil {
		return err
	}
	return d.read(response, answer)
}
