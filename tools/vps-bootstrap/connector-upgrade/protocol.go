package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"strings"
)

// Protocol names connector-upgrade-v1 (contracts/connector-upgrade-v1): every request, status and committed history
// carries it, and the installer writes it alone to status/protocol once the watch runs.
const Protocol = "connector-upgrade-v1"

// The states a status reports; a pending status also names its phase.
const (
	StatePending    = "pending"
	StateCommitted  = "committed"
	StateRolledBack = "rolled_back"
	StateRefused    = "refused"
	StateFailed     = "failed"
)

// maxHistory bounds the committed history: the newest builds, oldest first.
const maxHistory = 8

var (
	versionPattern   = regexp.MustCompile(`^20\d{2}\.\d{1,2}\.\d{1,2}$`)
	sha256Pattern    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	noncePattern     = regexp.MustCompile(`^[0-9a-f]{32}$`)
	requestIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// codeError is a fixed, safe diagnostic code: the only error text a status or log line carries.
type codeError string

func (e codeError) Error() string { return string(e) }

const (
	errRequestMissing = codeError("REQUEST_MISSING")
	errRequestUnsafe  = codeError("REQUEST_UNSAFE")
	errRequestLarge   = codeError("REQUEST_TOO_LARGE")
	errRequestInvalid = codeError("REQUEST_INVALID")
	errHistory        = codeError("HISTORY_INVALID")
	// Another party holds the host lock, or converge's working directory is there: retryable, nothing read.
	errHostBusy = codeError("HOST_BUSY")
	// The host lock is missing or not root's regular file.
	errHostLock = codeError("HOST_LOCK_INVALID")
)

// Request is what the release daemon writes to request/request.json: one pinned build, the request's identity and
// the daemon's nonce. Confirm stays empty until the daemon echoes the root nonce of a pending switch. Fields are in
// key order, so the encoding is the contract's canonical bytes.
type Request struct {
	Confirm   string `json:"confirm"`
	Nonce     string `json:"nonce"`
	Protocol  string `json:"protocol"`
	RequestID string `json:"request_id"`
	SHA256    string `json:"sha256"`
	Version   string `json:"version"`
}

// Build is one connector build: its version and the SHA-256 of its linux-amd64 binary.
type Build struct {
	SHA256  string `json:"sha256"`
	Version string `json:"version"`
}

// Build names the build a request asks for.
func (r Request) Build() Build { return Build{SHA256: r.SHA256, Version: r.Version} }

// Status is what the helper writes to status/status.json, always every field: the request it answers (empty fields
// when the request could not be read), the state, the active slot and the last committed build.
type Status struct {
	ActiveSlot       string `json:"active_slot"`
	Attempts         int    `json:"attempts"`
	Code             string `json:"code"`
	CommittedSHA256  string `json:"committed_sha256"`
	CommittedVersion string `json:"committed_version"`
	Nonce            string `json:"nonce"`
	Phase            string `json:"phase"`
	Protocol         string `json:"protocol"`
	RequestID        string `json:"request_id"`
	RootNonce        string `json:"root_nonce"`
	SHA256           string `json:"sha256"`
	State            string `json:"state"`
	Version          string `json:"version"`
}

// History is root's record of the builds it committed (state/committed.json), oldest first, versions rising.
type History struct {
	Committed []Build `json:"committed"`
	Protocol  string  `json:"protocol"`
}

var requestKeys = []string{"confirm", "nonce", "protocol", "request_id", "sha256", "version"}

// Encode is the contract's canonical form: compact JSON in key order and a final newline.
func Encode(value any) []byte {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic(err) // Only the protocol's own structs are encoded.
	}
	return out.Bytes()
}

// decodeOne reads exactly one JSON value and nothing after it.
func decodeOne(raw []byte, value any, strict bool) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if strict {
		decoder.DisallowUnknownFields()
	}
	if err := decoder.Decode(value); err != nil {
		return err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return errors.New("trailing data")
	}
	return nil
}

// ParseRequest takes a request only with exactly its six string fields, each valid.
func ParseRequest(raw []byte) (Request, error) {
	var fields map[string]json.RawMessage
	if decodeOne(raw, &fields, false) != nil || len(fields) != len(requestKeys) {
		return Request{}, errRequestInvalid
	}
	values := make(map[string]string, len(requestKeys))
	for _, key := range requestKeys {
		var value string
		found, ok := fields[key]
		if !ok || json.Unmarshal(found, &value) != nil {
			return Request{}, errRequestInvalid
		}
		values[key] = value
	}
	request := Request{
		Confirm:   values["confirm"],
		Nonce:     values["nonce"],
		Protocol:  values["protocol"],
		RequestID: values["request_id"],
		SHA256:    values["sha256"],
		Version:   values["version"],
	}
	if !request.valid() {
		return Request{}, errRequestInvalid
	}
	return request, nil
}

func (r Request) valid() bool {
	return r.Protocol == Protocol &&
		requestIDPattern.MatchString(r.RequestID) &&
		r.Build().valid() &&
		noncePattern.MatchString(r.Nonce) &&
		(r.Confirm == "" || noncePattern.MatchString(r.Confirm))
}

func (b Build) valid() bool {
	return versionPattern.MatchString(b.Version) && sha256Pattern.MatchString(b.SHA256)
}

// ParseStatus reads a status as the helper writes it (the daemon's side, and the tests').
func ParseStatus(raw []byte) (Status, error) {
	var status Status
	if decodeOne(raw, &status, true) != nil || status.Protocol != Protocol {
		return Status{}, errors.New("STATUS_INVALID")
	}
	return status, nil
}

// ParseHistory takes the committed history only in the contract's shape: at most maxHistory valid builds, versions
// strictly rising.
func ParseHistory(raw []byte) (History, error) {
	var history History
	if decodeOne(raw, &history, true) != nil || history.Protocol != Protocol || len(history.Committed) > maxHistory {
		return History{}, errHistory
	}
	for index, build := range history.Committed {
		if !build.valid() || (index > 0 && CompareVersions(history.Committed[index-1].Version, build.Version) >= 0) {
			return History{}, errHistory
		}
	}
	if history.Committed == nil {
		history.Committed = []Build{}
	}
	return history, nil
}

// Last is the newest committed build.
func (h History) Last() (Build, bool) {
	if len(h.Committed) == 0 {
		return Build{}, false
	}
	return h.Committed[len(h.Committed)-1], true
}

// With is the history once build is committed: every older version kept, then build, at most maxHistory entries.
// The installer and converge (cluster.py) apply the same rule to the build they put in place (converge refuses a pin
// below the newest committed version before it changes anything).
func (h History) With(build Build) History {
	kept := make([]Build, 0, len(h.Committed)+1)
	for _, entry := range h.Committed {
		if CompareVersions(entry.Version, build.Version) < 0 {
			kept = append(kept, entry)
		}
	}
	kept = append(kept, build)
	if len(kept) > maxHistory {
		kept = kept[len(kept)-maxHistory:]
	}
	return History{Committed: kept, Protocol: Protocol}
}

// Monotonic is the history's order check on a build put in place: DOWNGRADE below the newest committed version,
// SHA_CONFLICT at that version with another digest, "" otherwise (and for an empty history). converge.py applies the
// same check to its pin (cluster.history_order); contracts/connector-upgrade-v1's history-cases.json holds both to it.
func Monotonic(history History, build Build) string {
	last, ok := history.Last()
	if !ok {
		return ""
	}
	switch order := CompareVersions(build.Version, last.Version); {
	case order < 0:
		return "DOWNGRADE"
	case order == 0 && build.SHA256 != last.SHA256:
		return "SHA_CONFLICT"
	}
	return ""
}

// CompareVersions orders two valid versions (YYYY.M.P) by their numbers: -1, 0 or 1.
func CompareVersions(left, right string) int {
	a, b := strings.Split(left, "."), strings.Split(right, ".")
	for index := range 3 {
		x, _ := strconv.Atoi(a[index])
		y, _ := strconv.Atoi(b[index])
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}
