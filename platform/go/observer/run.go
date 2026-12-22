package observer

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/answer"
	"github.com/ziyixi/todofy/platform/go/declared"
	"github.com/ziyixi/todofy/platform/go/kube"
	"github.com/ziyixi/todofy/platform/go/newsletter"
	"github.com/ziyixi/todofy/platform/go/systemd"
)

const (
	receiptRoute = "/api/internal/fleet/v1/receipt"
	// maxPending is how old an unsent report may be sent; Fleet refuses one of ten minutes.
	maxPending = 540 * time.Second
	stateFile  = "state.json"
	recoveries = "cronjob-success.json"
	refusals   = "delivery-refused.json"
)

var (
	secretPattern = regexp.MustCompile(`\A[0-9a-fA-F]{64}\z`)
	// Fleet is reached over TLS. A test's Fleet listens on this machine.
	fleetPattern = regexp.MustCompile(`\A(?:https://|http://(?:127\.0\.0\.1|localhost):)`)
)

// settings are the observer's environment (platform/k3s/platform/observer.yaml).
type settings struct {
	fleet     *goservice.Dependency
	secret    []byte
	directory string
	from      Identity
	daemons   []string
	sources   Sources
}

func variable(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func readSettings() (*settings, error) {
	origin := strings.TrimSuffix(os.Getenv(declared.Fleet.OriginVariable), receiptRoute)
	if !fleetPattern.MatchString(origin) {
		return nil, errors.New("invalid_report_origin")
	}
	fleet, err := declared.Fleet.OpenAt(origin, "", tracing.Transport)
	if err != nil {
		return nil, errors.New("invalid_report_origin")
	}
	secret := os.Getenv("FLEET_REPORT_HMAC_KEY")
	if !secretPattern.MatchString(secret) {
		return nil, errors.New("invalid_credential")
	}
	key, _ := hex.DecodeString(secret)
	epoch, err := strconv.ParseInt(variable("FLEET_HOST_EPOCH", "1"), 10, 32)
	if err != nil {
		return nil, errors.New("invalid_host_epoch")
	}
	daemons, err := systemd.Expected(os.Getenv("FLEET_EXPECTED_DAEMONS"))
	if err != nil {
		return nil, err
	}
	read := &settings{
		fleet:     fleet,
		secret:    key,
		directory: variable("FLEET_STATE_DIR", "/var/lib/observer"),
		from:      Identity{HostKey: variable("FLEET_HOST_KEY", "vps"), Epoch: int32(epoch)},
		daemons:   daemons,
		sources:   Sources{Host: ThisHost},
	}
	namespace := variable("FLEET_KUBE_NAMESPACE", "personal-cloud")
	if !kube.ValidNamespace(namespace) {
		return nil, errors.New("invalid_kube_namespace")
	}
	if read.sources.Newsletter, err = newsletter.OpenMonitor(os.Getenv("NEWSLETTER_MONITOR_TOKEN")); err != nil {
		return nil, err
	}
	if read.sources.Runtime, err = declared.Runtime.Open("", tracing.Transport); err != nil {
		return nil, err
	}
	// A cluster that is not configured is reported as unavailable; the rest of the report still counts.
	read.sources.Cluster, _ = kube.Open(namespace)
	return read, nil
}

// state is what the volume keeps between runs: the last report's number and, until Fleet has it, the report itself.
type state struct {
	Sequence *int32 `json:"sequence"`
	Pending  string `json:"pending,omitempty"`
}

// fresh reports whether the pending report may still be sent.
func (s state) fresh(now time.Time) bool {
	var report struct {
		ObservationTime time.Time `json:"observation_time"`
	}
	return json.Unmarshal([]byte(s.Pending), &report) == nil && now.Sub(report.ObservationTime) <= maxPending
}

// readState starts a new disk at the time in minutes: Fleet, which outlives the disk, has to get higher numbers than the
// lost one's, and that used one every five minutes.
func readState(directory string, now time.Time) (state, error) {
	raw, err := os.ReadFile(filepath.Join(directory, stateFile))
	if errors.Is(err, os.ErrNotExist) {
		first := int32(now.Unix() / 60)
		return state{Sequence: &first}, nil
	}
	var kept state
	if err == nil {
		err = json.Unmarshal(raw, &kept)
	}
	if err == nil && (kept.Sequence == nil || *kept.Sequence < 0) {
		err = errors.New("invalid_state")
	}
	return kept, err
}

// Run sends one report, or the last one again when Fleet did not take it. Fleet orders reports by their number, so a
// number is on disk before its report is sent, and is never used for another.
func Run(ctx context.Context) (systemd.ReadCode, error) {
	settings, err := readSettings()
	if err != nil {
		return systemd.NotRead, err
	}
	const ownerOnly = 0o700
	if err := os.MkdirAll(settings.directory, ownerOnly); err != nil {
		return systemd.NotRead, err
	}
	unlock, err := lock(filepath.Join(settings.directory, "observer.lock"))
	if err != nil {
		return systemd.NotRead, err
	}
	defer unlock()
	kept, err := readState(settings.directory, time.Now())
	if err != nil {
		return systemd.NotRead, err
	}
	snapshot := systemd.NotRead
	if !kept.fresh(time.Now()) {
		if *kept.Sequence == math.MaxInt32 {
			return snapshot, errors.New("sequence_exhausted")
		}
		next := *kept.Sequence + 1
		var raw []byte
		if raw, snapshot, err = settings.observe(ctx, next); err != nil {
			return snapshot, err
		}
		kept = state{Sequence: &next, Pending: string(raw)}
		if err := save(settings.directory, stateFile, kept); err != nil {
			return snapshot, err
		}
	}
	if err := settings.send(ctx, []byte(kept.Pending), *kept.Sequence); err != nil {
		return snapshot, err
	}
	return snapshot, save(settings.directory, stateFile, state{Sequence: kept.Sequence})
}

func (s *settings) observe(ctx context.Context, sequence int32) ([]byte, systemd.ReadCode, error) {
	var code systemd.ReadCode
	s.sources.Daemons, code = systemd.ReadSnapshot(systemd.SnapshotFile, s.daemons, time.Now())
	before := memory{recovered: remembered(s.directory, recoveries), refused: remembered(s.directory, refusals)}
	report, after := s.sources.observe(ctx, s.from, sequence, before, time.Now)
	s.remember(recoveries, before.recovered, after.recovered)
	s.remember(refusals, before.refused, after.refused)
	raw, err := encode(report, maxReport)
	return raw, code, err
}

// remembered are the times by workload that an earlier run kept under a name.
func remembered(directory, name string) map[string]string {
	kept := map[string]string{}
	raw, err := os.ReadFile(filepath.Join(directory, name))
	if err != nil || json.Unmarshal(raw, &kept) != nil {
		return nil
	}
	return kept
}

// remember keeps them for the next run. They only time an alert, so a full disk must not cost the report.
func (s *settings) remember(name string, before, after map[string]string) {
	if after != nil && !maps.Equal(before, after) {
		_ = save(s.directory, name, after)
	}
}

// send delivers the report's exact bytes, signed; only Fleet's receipt for this number counts.
func (s *settings) send(ctx context.Context, raw []byte, sequence int32) error {
	const maxReceipt = 4 << 10
	mac := hmac.New(sha256.New, s.secret)
	_, _ = mac.Write(raw)
	response, err := s.fleet.Do(ctx, goservice.Request{
		Method: http.MethodPost,
		Path:   receiptRoute,
		Headers: map[string]string{
			"Content-Type":      "application/json",
			"X-Fleet-Key-Id":    "primary",
			"X-Fleet-Signature": hex.EncodeToString(mac.Sum(nil)),
		},
		Body:  raw,
		Limit: maxReceipt,
	})
	if err != nil {
		return err
	}
	receipt, err := answer.Read(response)
	if err != nil {
		return err
	}
	_, answered := answer.Field[bool](receipt, "accepted")
	number, _ := answer.Field[int32](receipt, "sequence")
	if response.Status != http.StatusOK || !receipt.Has("version", "accepted", "sequence") || !answered ||
		receipt.Text("version") != "fleet-receipt-v1" || number != sequence {
		return errors.New("report_rejected")
	}
	return nil
}

const private = 0o600

// lock keeps two observers from using one number; the second gives up at once.
func lock(path string) (unlock func(), err error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_APPEND, private)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = file.Close()
		return nil, err
	}
	return func() { _ = file.Close() }, nil
}

// save swaps a JSON file in whole; after it returns, a power cut leaves the new one.
func save(directory, name string, value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(directory, ".fleet-")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(temporary.Name()) }()
	_, err = temporary.Write(raw)
	if err := errors.Join(err, temporary.Sync(), temporary.Close()); err != nil {
		return err
	}
	if err := os.Rename(temporary.Name(), filepath.Join(directory, name)); err != nil {
		return err
	}
	folder, err := os.Open(directory)
	if err != nil {
		return err
	}
	return errors.Join(folder.Sync(), folder.Close())
}
