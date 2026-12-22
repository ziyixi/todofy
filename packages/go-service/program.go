package goservice

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// Commands are what a program can be asked to do. Each gets the arguments after its name and returns the exit code.
type Commands map[string]func(args []string) (int, error)

// Command is a Commands entry that either works or fails.
func Command(do func(args []string) error) func([]string) (int, error) {
	return func(args []string) (int, error) { return 0, do(args) }
}

// Main runs the command that the first argument names and exits with its code; an error is printed and exits 1. Every
// service also has `identity`, which prints what was baked into its image (tools/service-kit/image.bzl).
func Main(commands Commands) {
	code, err := run(commands, os.Args[1:], os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		code = 1
	}
	os.Exit(code)
}

func run(commands Commands, args []string, out io.Writer) (int, error) {
	if len(args) > 0 && args[0] == "identity" {
		raw, err := os.ReadFile(BuildInfoPath())
		if err == nil {
			_, err = out.Write(raw)
		}
		return 0, err
	}
	if len(args) > 0 && commands[args[0]] != nil {
		return commands[args[0]](args[1:])
	}
	known := []string{"identity"}
	for name := range commands {
		known = append(known, name)
	}
	slices.Sort(known)
	return 1, errors.New("name one command: " + strings.Join(known, ", "))
}

// Probe is a `probe` command for a service without a better one: its health page answers in this image, as it is.
func Probe(handler http.Handler) error {
	request, err := http.NewRequest(http.MethodGet, "/healthz", http.NoBody)
	if err != nil {
		return err
	}
	answer := recorder{header: http.Header{}}
	handler.ServeHTTP(&answer, request)
	if answer.status != http.StatusOK {
		return fmt.Errorf("/healthz answers %d", answer.status)
	}
	return nil
}

type recorder struct {
	header http.Header
	status int
}

func (r *recorder) Header() http.Header               { return r.header }
func (r *recorder) WriteHeader(status int)            { r.status = status }
func (r *recorder) Write(content []byte) (int, error) { return len(content), nil }

// BuildInfoPath is the file baked into an image beside its program; SERVICE_BUILD_INFO names another one for a test.
func BuildInfoPath() string {
	if path := os.Getenv("SERVICE_BUILD_INFO"); path != "" {
		return path
	}
	program, err := os.Executable()
	if err != nil {
		return "build-info.json"
	}
	return filepath.Join(filepath.Dir(program), "build-info.json")
}

var commit = regexp.MustCompile(`^[0-9a-f]{40}$`)

// SourceSHA is the commit that a build info file names; "" when it names none, as outside an image.
func SourceSHA(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	var info struct {
		SourceSHA string `json:"source_sha"`
	}
	if json.Unmarshal(raw, &info) != nil || !commit.MatchString(info.SourceSHA) {
		return ""
	}
	return info.SourceSHA
}
