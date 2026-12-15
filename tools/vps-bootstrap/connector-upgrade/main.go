// Command connector-upgrade is the host connector's upgrade bridge (contracts/connector-upgrade-v1): root's oneshot
// helper that cloudflared-platform-upgrade.path starts whenever the release daemon writes its request. It installs the
// requested cloudflared build in the inactive A/B slot, checks it, switches to it only after the daemon's confirmation
// and keeps the previous build to go back to. A static binary, so the host runs no application runtime.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The release daemon's UID (platform-runtime's runAsUser; cluster.py's DAEMON_UID).
const daemonUID = 10001

// Every child the helper starts is systemctl, by its absolute path, with this environment alone: nothing the unit's
// environment holds reaches it.
const (
	systemctlPath = "/usr/bin/systemctl"
	childPath     = "PATH=/usr/sbin:/usr/bin:/sbin:/bin"
)

var loopbackOrigin = regexp.MustCompile(`^http://127\.0\.0\.1:\d{1,5}$`)

func main() {
	config, origin, err := configFromEnv(os.Getenv)
	if err != nil {
		logLine(Status{Protocol: Protocol, State: StateFailed, Code: "CONFIG_INVALID"})
		os.Exit(1)
	}
	upgrader := &Upgrader{
		Config: config,
		Units:  systemctl{},
		Probe:  loopback{client: &http.Client{Timeout: 3 * time.Second, Transport: direct()}},
		Fetch:  newFetcher(origin),
		Clock:  realClock{},
		Nonce:  newNonce,
	}
	if upgrader.Run().State == StateFailed {
		os.Exit(1)
	}
}

// configFromEnv is the fixed configuration with the bounded overrides a root-only drop-in may set (the drill's).
func configFromEnv(getenv func(string) string) (Config, string, error) {
	config := Config{
		Base:           "/usr/local/libexec/personal-cloud",
		Control:        "/var/lib/personal-cloud/connector-upgrade",
		RequestUID:     daemonUID,
		RequestLimit:   1024,
		ReadyTimeout:   30 * time.Second,
		Poll:           time.Second,
		MinConnections: defaultMinConnections,
		ConfirmTimeout: 180 * time.Second,
		Deadline:       420 * time.Second,
		MaxAttempts:    3,
		HostLock:       "/var/lib/personal-cloud/host.lock",
		LockUID:        0,
		ConvergeState:  "/var/lib/personal-cloud/converge",
	}
	durations := []struct {
		name     string
		target   *time.Duration
		min, max float64
	}{
		{"CONNECTOR_UPGRADE_READY_TIMEOUT", &config.ReadyTimeout, 1, 120},
		{"CONNECTOR_UPGRADE_POLL_INTERVAL", &config.Poll, 0.1, 10},
		{"CONNECTOR_UPGRADE_CONFIRM_TIMEOUT", &config.ConfirmTimeout, 5, 240},
	}
	for _, item := range durations {
		if value := getenv(item.name); value != "" {
			seconds, err := strconv.ParseFloat(value, 64)
			if err != nil || seconds < item.min || seconds > item.max {
				return Config{}, "", errors.New(item.name)
			}
			*item.target = time.Duration(seconds * float64(time.Second))
		}
	}
	if value := getenv("CONNECTOR_UPGRADE_MIN_CONNECTIONS"); value != "" {
		count, err := strconv.Atoi(value)
		if err != nil || count < 1 || count > 4 {
			return Config{}, "", errors.New("CONNECTOR_UPGRADE_MIN_CONNECTIONS")
		}
		config.MinConnections = count
	}
	origin := getenv("CONNECTOR_UPGRADE_SOURCE_ORIGIN")
	if origin != "" && !loopbackOrigin.MatchString(origin) {
		return Config{}, "", errors.New("CONNECTOR_UPGRADE_SOURCE_ORIGIN")
	}
	return config, origin, nil
}

// logLine is the journal's line for a status: states and codes, never a nonce.
func logLine(status Status) {
	line, _ := json.Marshal(map[string]any{
		"event":       "connector_upgrade",
		"state":       status.State,
		"phase":       status.Phase,
		"code":        status.Code,
		"active_slot": status.ActiveSlot,
		"version":     status.Version,
		"attempts":    status.Attempts,
	})
	fmt.Println(string(line))
}

type systemctl struct{}

// systemctlCommand is a systemctl run by its absolute path with the fixed environment.
func systemctlCommand(ctx context.Context, args ...string) *exec.Cmd {
	command := exec.CommandContext(ctx, systemctlPath, args...)
	command.Env = []string{childPath}
	return command
}

func (systemctl) Run(verb, unit string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	return systemctlCommand(ctx, verb, unit).Run()
}

func (systemctl) Active(unit string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, _ := systemctlCommand(ctx, "is-active", unit).Output()
	switch strings.TrimSpace(string(out)) {
	case "active", "activating", "reloading":
		return true
	}
	return false
}

// direct is a transport that never uses a proxy from the environment.
func direct() *http.Transport {
	return &http.Transport{Proxy: nil, DisableKeepAlives: true}
}

type loopback struct{ client *http.Client }

func (l loopback) Get(url string) (int, string) {
	response, err := l.client.Get(url)
	if err != nil {
		return 0, ""
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 256<<10))
	return response.StatusCode, string(body)
}

// fetcher downloads the official release asset over HTTPS (redirects only to HTTPS), or from the drill's loopback
// mirror when a root-only drop-in names one.
type fetcher struct {
	origin string
	client *http.Client
}

func newFetcher(origin string) fetcher {
	client := &http.Client{Timeout: 120 * time.Second, Transport: direct()}
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		if len(via) >= 10 || (origin == "" && request.URL.Scheme != "https") {
			return errors.New("redirect refused")
		}
		return nil
	}
	return fetcher{origin: origin, client: client}
}

func (f fetcher) Fetch(version string) (io.ReadCloser, error) {
	url := "https://github.com/cloudflare/cloudflared/releases/download/" + version + "/cloudflared-linux-amd64"
	if f.origin != "" {
		url = f.origin + "/cloudflared/" + version + "/cloudflared-linux-amd64"
	}
	response, err := f.client.Get(url)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK || (f.origin == "" && response.Request.URL.Scheme != "https") {
		response.Body.Close()
		return nil, errors.New("download refused")
	}
	return response.Body, nil
}

type realClock struct{}

func (realClock) Now() time.Time        { return time.Now() }
func (realClock) Sleep(d time.Duration) { time.Sleep(d) }

func newNonce() string {
	value := make([]byte, 16)
	if _, err := rand.Read(value); err != nil {
		panic(err) // crypto/rand does not fail on Linux.
	}
	return hex.EncodeToString(value)
}
