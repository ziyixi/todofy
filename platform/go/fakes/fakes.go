// Package fakes answers for the services the platform calls, in its tests.
package fakes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// Token is the Pod's synthetic Kubernetes token.
var Token = strings.Repeat("k", 32)

// Services answer by "<service> <path>?<query>", or without the query when no such key is there. An int is a status, a
// string a body, a http.HandlerFunc itself, and anything else an object sent as JSON; what has no key is a 404.
type Services struct {
	lock    sync.Mutex
	answers map[string]any
	asked   []string
}

// variables are the platform's dependencies (platform/app.toml) and the variable each origin is in.
var variables = map[string]string{
	"kubernetes": "KUBERNETES_API_ORIGIN",
	"newsletter": "NEWSLETTER_ORIGIN",
	"operations": "NEWSLETTER_OPS_ORIGIN",
	"services":   "SERVICES_ORIGIN",
	"runtime":    "PLATFORM_RUNTIME_ORIGIN",
	"fleet":      "FLEET_REPORT_URL",
	"storage":    "STORAGE_ORIGIN",
}

// Serve starts them and points the environment at them for one test.
func Serve(t *testing.T, answers map[string]any) *Services {
	t.Helper()
	services := &Services{answers: answers}
	for name, variable := range variables {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { services.answer(name, w, r) }))
		t.Cleanup(server.Close)
		t.Setenv(variable, server.URL)
	}
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte(Token+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBERNETES_TOKEN_FILE", token)
	return services
}

// BuiltFrom makes the test's program say it was built from sha.
func BuiltFrom(t *testing.T, sha string) {
	t.Helper()
	info := filepath.Join(t.TempDir(), "build-info.json")
	if err := os.WriteFile(info, []byte(`{"source_sha":"`+sha+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SERVICE_BUILD_INFO", info)
}

// Set changes one answer.
func (s *Services) Set(key string, answer any) {
	s.lock.Lock()
	defer s.lock.Unlock()
	s.answers[key] = answer
}

// Answer is what a key answers now.
func (s *Services) Answer(key string) any {
	s.lock.Lock()
	defer s.lock.Unlock()
	return s.answers[key]
}

// Asked are the requests so far: "<service> <method> <path>?<query>".
func (s *Services) Asked() []string {
	s.lock.Lock()
	defer s.lock.Unlock()
	return append([]string(nil), s.asked...)
}

func (s *Services) find(name string, r *http.Request) any {
	s.lock.Lock()
	defer s.lock.Unlock()
	s.asked = append(s.asked, name+" "+r.Method+" "+r.URL.RequestURI())
	if answer, ok := s.answers[name+" "+r.URL.RequestURI()]; ok {
		return answer
	}
	return s.answers[name+" "+r.URL.Path]
}

func (s *Services) answer(name string, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if name == "kubernetes" && r.Header.Get("Authorization") != "Bearer "+Token {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	switch answer := s.find(name, r).(type) {
	case nil:
		w.WriteHeader(http.StatusNotFound)
	case int:
		w.WriteHeader(answer)
	case string:
		_, _ = w.Write([]byte(answer))
	case http.HandlerFunc:
		answer(w, r)
	default:
		_ = json.NewEncoder(w).Encode(answer)
	}
}

// Object is an answer to change field by field.
type Object = map[string]any

// Gone takes a field away in With.
var Gone = new(struct{})

// With is a copy of an object with one field changed. The path is the fields' names and the lists' places, with dots:
// "items.0.status.phase".
func With(object Object, path string, value any) Object {
	raw, err := json.Marshal(object)
	if err != nil {
		panic(err)
	}
	var changed Object
	if err := json.Unmarshal(raw, &changed); err != nil {
		panic(err)
	}
	steps := strings.Split(path, ".")
	last := steps[len(steps)-1]
	var at any = changed
	for _, step := range steps[:len(steps)-1] {
		if list, ok := at.([]any); ok {
			place, _ := strconv.Atoi(step)
			at = list[place]
			continue
		}
		at = at.(Object)[step]
	}
	if value == Gone {
		delete(at.(Object), last)
	} else {
		at.(Object)[last] = value
	}
	return changed
}
