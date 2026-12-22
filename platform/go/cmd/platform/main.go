// Command platform is everything the platform itself runs on the VPS: the host observer, the status and operations
// daemon, the off-site backup and the restore of a new disk (platform/README.md).
package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"

	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/backup"
	"github.com/ziyixi/todofy/platform/go/declared"
	"github.com/ziyixi/todofy/platform/go/jobs"
	"github.com/ziyixi/todofy/platform/go/ops"
	"github.com/ziyixi/todofy/platform/go/reach"
	"github.com/ziyixi/todofy/platform/go/status"
)

const (
	defaultPort = 8080
	stateMode   = 0o700
	jobsFolder  = "jobs"
)

// platformJobs does the jobs that app.toml declares.
type platformJobs struct{}

func (platformJobs) PlatformBackup(run *durable.Run) (map[string]any, error) { return backup.Job(run) }

// stateDirectory is the platform's own volume: the operations ledger, the jobs' record and the Codex gateway's folder.
func stateDirectory() string {
	if directory := os.Getenv("PLATFORM_STATE_DIR"); directory != "" {
		return directory
	}
	return "/var/lib/personal-cloud"
}

// record sends the command's spans to the trace store until the returned function is called.
func record() (stop func()) { return tracing.Start("platform", declared.Traces) }

func jobRecords() string { return filepath.Join(stateDirectory(), jobsFolder) }

// port is the port the manifests name, or PLATFORM_PORT where several services share a machine: in the tests.
func port() (int, error) {
	if given := os.Getenv("PLATFORM_PORT"); given != "" {
		return strconv.Atoi(given)
	}
	return defaultPort, nil
}

func serve([]string) error {
	listen, err := port()
	if err != nil {
		return err
	}
	state := stateDirectory()
	// The volume's owner makes this before the Codex gateway mounts it as its own subPath.
	if err := os.MkdirAll(filepath.Join(state, "codex-gateway"), stateMode); err != nil {
		return err
	}
	node, err := status.Open()
	if err != nil {
		return err
	}
	commands, err := ops.Open(state)
	if err != nil {
		// Refused operations settings stop only that channel. The runtime API goes on and says so, which Fleet turns into
		// an alert, until the settings are right and the daemon starts again.
		node.OpsChannelInvalid()
	}
	defer commands.Close()
	defer record()()
	// Deploy asks for the node every few seconds until it shows the release.
	handler := tracing.Handler(routes(node, commands), "/api/v1/nodeStatus")
	return goservice.Serve(goservice.Listener{Port: listen, Handler: handler})
}

func routes(node *status.Service, commands *ops.Commands) http.Handler {
	root := http.NewServeMux()
	root.Handle("/api/ops/", commands.Mux())
	root.Handle("/", node.Mux())
	return root
}

func job(args []string) (int, error) {
	defer record()()
	options := durable.Options{Dir: jobRecords(), Out: os.Stdout, Around: tracing.Try}
	return durable.Main(args, jobs.Declared, jobs.Bind(platformJobs{}), options)
}

// rebuild is for a backup downloaded by hand (storage/docs/vps-backup.md).
func rebuild(args []string) error {
	const wanted = 3
	if len(args) != wanted {
		return errors.New("usage: platform rebuild DOWNLOAD PREFIX TARGET")
	}
	counts, err := backup.Rebuild(args[0], args[1], args[2])
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true, "tables": counts})
}

func main() {
	goservice.Main(goservice.Commands{
		"observer":         goservice.Command(observe),
		"observer-systemd": goservice.Command(probeSystemd),
		"trace-token":      goservice.Command(tracing.Prepare),
		"status-daemon":    goservice.Command(serve),
		"job":              job,
		"restore":          goservice.Command(func([]string) error { return backup.Restore(os.Stdout, jobRecords()) }),
		"rebuild":          goservice.Command(rebuild),
		"reach":            reach.Command,
		"probe":            goservice.Command(probeImage),
	})
}
