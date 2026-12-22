package ops

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/newsletter"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	opspb "github.com/ziyixi/todofy/proto/platform/ops/v1"
)

const (
	token       = "synthetic-operations-token-0003"
	engineToken = "synthetic-newsletter-ops-0004"
	watchToken  = "synthetic-newsletter-monitor-05"
	first       = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0"
	second      = "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d"
	third       = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
	reconcile   = "newsletter_notion_reconcile"
	retry       = "newsletter_notion_retry"
	retryRoute  = "operations /internal/ops/notion/retry"
	runPath     = "/api/ops/v1/operations:run"
	getPath     = "/api/ops/v1/operations/"
)

var (
	noon   = time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	key    = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, ed25519.SeedSize))
	other  = ed25519.NewKeyFromSeed(bytes.Repeat([]byte{8}, ed25519.SeedSize))
	counts = fakes.Object{
		"version": 1, "checked": 2, "confirmed": 1, "absent": 1, "retried": 0, "conflict": 0, "unavailable": 0, "remaining": 1,
	}
)

func encode(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

func public(key ed25519.PrivateKey) string { return encode(key.Public().(ed25519.PublicKey)) }

// sign is a request as Home sends it: the signature is over its other fields in canonical JSON.
func sign(key ed25519.PrivateKey, nonce string, expires time.Time, changes fakes.Object) fakes.Object {
	fields := fakes.Object{
		"op_id": reconcile, "params": fakes.Object{}, "nonce": nonce, "expires_at": text(expires), "key_id": "home_1",
	}
	maps.Copy(fields, changes)
	raw, err := json.Marshal(fields)
	if err != nil {
		panic(err)
	}
	fields["signature"] = encode(ed25519.Sign(key, raw))
	return fields
}

func ordinary(nonce string) fakes.Object { return sign(key, nonce, noon.Add(5*time.Minute), nil) }

// channel is the channel without its worker, so that a test decides when it works, and with a clock of its own.
type channel struct {
	*Commands
	*fakes.Services
	now time.Time
}

func open(t *testing.T) *channel {
	t.Helper()
	made := &channel{Services: fakes.Serve(t, map[string]any{
		"operations /internal/ops/notion/reconcile": counts, retryRoute: counts,
	}), now: noon}
	made.reopen(t, t.TempDir())
	return made
}

// reopen is the daemon starting on a state directory.
func (c *channel) reopen(t *testing.T, directory string) {
	t.Helper()
	kept, err := openLedger(directory)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = kept.db.Close() })
	kept.now = func() time.Time { return c.now }
	engine, err := newsletter.OpenOperator(engineToken)
	if err != nil {
		t.Fatal(err)
	}
	if err := kept.recover(); err != nil {
		t.Fatal(err)
	}
	c.Commands = &Commands{
		token:      token,
		keys:       map[string]ed25519.PublicKey{"home_1": key.Public().(ed25519.PublicKey)},
		ledger:     kept,
		newsletter: engine,
		wake:       make(chan struct{}, 1),
	}
}

func (c *channel) send(t *testing.T, method, path, bearer string, body any) (int, fakes.Object) {
	t.Helper()
	raw := []byte{}
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			t.Fatal(err)
		}
	}
	request := httptest.NewRequest(method, path, bytes.NewReader(raw))
	request.Header.Set("Content-Type", "application/json")
	if bearer != "" {
		request.Header.Set("Authorization", bearer)
	}
	recorder := httptest.NewRecorder()
	c.Mux().ServeHTTP(recorder, request)
	var answer fakes.Object
	_ = json.Unmarshal(recorder.Body.Bytes(), &answer)
	return recorder.Code, answer
}

func (c *channel) post(t *testing.T, body any) (int, fakes.Object) {
	t.Helper()
	return c.send(t, http.MethodPost, runPath, "Bearer "+token, body)
}

func (c *channel) get(t *testing.T, id string) fakes.Object {
	t.Helper()
	code, answer := c.send(t, http.MethodGet, getPath+id, "Bearer "+token, nil)
	if code != http.StatusOK {
		t.Fatalf("%s: %d %v", id, code, answer)
	}
	return answer
}

func reason(answer fakes.Object) any {
	failed, _ := answer["error"].(fakes.Object)
	details, _ := failed["details"].([]any)
	if len(details) == 0 {
		return nil
	}
	return details[0].(fakes.Object)["reason"]
}

func (c *channel) refuses(t *testing.T, name string, body any, status int, want string) {
	t.Helper()
	if code, answer := c.post(t, body); code != status || reason(answer) != want {
		t.Errorf("%s: %d %v, want %d %s", name, code, answer, status, want)
	}
}

func (c *channel) receipts(t *testing.T) (count int) {
	t.Helper()
	if err := c.ledger.db.QueryRow("SELECT count(*) FROM ops_receipts").Scan(&count); err != nil {
		t.Fatal(err)
	}
	return count
}

func (c *channel) works(t *testing.T, want bool) {
	t.Helper()
	if worked, err := c.step(); err != nil || worked != want {
		t.Fatalf("worked %v, %v", worked, err)
	}
}

func (c *channel) ended(t *testing.T, id, state string, code any) {
	t.Helper()
	if answer := c.get(t, id); answer["state"] != state || answer["code"] != code {
		t.Errorf("%s: %v, want %s %v", id, answer, state, code)
	}
}

func TestTheProtoNamesTheSameOperations(t *testing.T) {
	for _, op := range slices.Collect(maps.Keys(routes)) {
		raw, _ := json.Marshal(sign(key, first, noon, fakes.Object{"op_id": op}))
		if _, err := wirejson.Unmarshal(raw, new(opspb.RunOperationRequest), wirejson.ReadOptions{Strict: true}); err != nil {
			t.Errorf("%s: %v", op, err)
		}
	}
}

func TestASignedRequestIsQueuedUnderItsNonce(t *testing.T) {
	channel := open(t)
	code, answer := channel.post(t, ordinary(first))
	want := fakes.Object{
		"name": "operations/" + first, "operation_id": first, "op_id": reconcile, "state": "queued", "started_at": "2026-11-28T12:00:00Z",
	}
	for field, value := range want {
		if code != http.StatusOK || answer[field] != value {
			t.Errorf("%s: %d %v", field, code, answer)
		}
	}
	if !reflect.DeepEqual(channel.get(t, first), answer) {
		t.Error("reads another operation than was accepted")
	}
	if asked := channel.Asked(); len(asked) != 0 {
		t.Errorf("called %v before the worker", asked)
	}
}

func TestOnlyTheSignedBytesOfAKnownKeyCount(t *testing.T) {
	channel := open(t)
	body := ordinary(first)
	signature := body["signature"].(string)
	raw, _ := base64.RawURLEncoding.DecodeString(signature)
	raw[0] ^= 1
	loose := signature[:len(signature)-1] + string(signature[len(signature)-1]+1)
	for name, case_ := range map[string]fakes.Object{
		"another key":         sign(other, first, noon.Add(time.Minute), nil),
		"an unknown key":      sign(key, first, noon.Add(time.Minute), fakes.Object{"key_id": "home_2"}),
		"another operation":   fakes.With(body, "op_id", retry),
		"another expiry":      fakes.With(body, "expires_at", "2026-11-28T12:06:00Z"),
		"another nonce":       fakes.With(body, "nonce", second),
		"a changed signature": fakes.With(body, "signature", encode(raw)),
		"a loose encoding":    fakes.With(body, "signature", loose),
		"another spelling of the time, signed as sent": sign(key, first, noon, fakes.Object{"expires_at": "2026-11-28T12:05:00.000Z"}),
	} {
		channel.refuses(t, name, case_, http.StatusUnauthorized, "SIGNATURE_INVALID")
	}
	if channel.receipts(t) != 0 {
		t.Error("a refused request left a receipt")
	}
}

func TestARequestIsGoodForTenMinutes(t *testing.T) {
	channel := open(t)
	for _, expires := range []time.Duration{0, -time.Second, 10*time.Minute + time.Second} {
		channel.refuses(t, expires.String(), sign(key, first, noon.Add(expires), nil), http.StatusUnauthorized, "REQUEST_EXPIRED")
	}
	if code, answer := channel.post(t, sign(key, first, noon.Add(10*time.Minute), nil)); code != http.StatusOK {
		t.Errorf("%d %v", code, answer)
	}
}

func TestTakesOnlyTheListedOperationsWithoutParameters(t *testing.T) {
	channel := open(t)
	body := ordinary(first)
	for name, case_ := range map[string]any{
		"another operation":  sign(key, first, noon.Add(time.Minute), fakes.Object{"op_id": "newsletter_send"}),
		"a parameter":        fakes.With(body, "params", fakes.Object{"command": "anything"}),
		"a target":           sign(key, first, noon.Add(time.Minute), fakes.Object{"params": fakes.Object{"target": "editions"}}),
		"a field more":       fakes.With(body, "extra", true),
		"no nonce":           fakes.With(body, "nonce", fakes.Gone),
		"not an object":      []any{},
		"more than it reads": fakes.With(body, "extra", strings.Repeat("x", maxBody)),
	} {
		if code, answer := channel.post(t, case_); code != http.StatusBadRequest && code != http.StatusRequestEntityTooLarge {
			t.Errorf("%s: %d %v", name, code, answer)
		}
	}
	if channel.receipts(t) != 0 {
		t.Error("a refused request left a receipt")
	}
}

func TestTheSameRequestAgainReadsWhatItStarted(t *testing.T) {
	channel := open(t)
	_, started := channel.post(t, ordinary(first))
	channel.now = noon.Add(time.Minute)
	if code, again := channel.post(t, ordinary(first)); code != http.StatusOK || !reflect.DeepEqual(started, again) {
		t.Errorf("%d %v", code, again)
	}
	if channel.receipts(t) != 1 {
		t.Error("started twice")
	}
	for name, body := range map[string]fakes.Object{
		"another operation": sign(key, first, noon.Add(5*time.Minute), fakes.Object{"op_id": retry}),
		"another expiry":    sign(key, first, noon.Add(6*time.Minute), nil),
	} {
		channel.refuses(t, name, body, http.StatusConflict, "NONCE_REUSED")
	}
}

func TestAKeptReceiptBlocksItsNonceAfterTheNonceIsForgotten(t *testing.T) {
	channel := open(t)
	channel.post(t, ordinary(first))
	channel.works(t, true)
	in := func(days int, nonce string) fakes.Object {
		channel.now = noon.Add(time.Duration(days) * 24 * time.Hour)
		return sign(key, nonce, channel.now.Add(5*time.Minute), nil)
	}
	channel.post(t, in(2, second))
	var nonces string
	if err := channel.ledger.db.QueryRow("SELECT group_concat(nonce) FROM ops_nonces").Scan(&nonces); err != nil || nonces != second {
		t.Errorf("nonces %s, %v", nonces, err)
	}
	channel.refuses(t, "two days later", in(2, first), http.StatusConflict, "NONCE_REUSED")
	channel.works(t, true)
	channel.post(t, in(93, third))
	if code, answer := channel.send(t, http.MethodGet, getPath+first, "Bearer "+token, nil); code != http.StatusNotFound ||
		reason(answer) != "OPERATION_NOT_FOUND" {
		t.Errorf("after 93 days: %d %v", code, answer)
	}
}

func TestTheWorkerCallsTheOperationsOwnRoute(t *testing.T) {
	channel := open(t)
	var bearer, body string
	channel.Set(retryRoute, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bearer = r.Header.Get("Authorization")
		sent := new(bytes.Buffer)
		_, _ = sent.ReadFrom(r.Body)
		body = sent.String()
		_ = json.NewEncoder(w).Encode(counts)
	}))
	channel.post(t, sign(key, first, noon.Add(time.Minute), fakes.Object{"op_id": retry}))
	channel.works(t, true)
	channel.works(t, false)
	if asked := channel.Asked(); !slices.Equal(asked, []string{"operations POST /internal/ops/notion/retry"}) ||
		bearer != "Bearer "+engineToken || body != "" {
		t.Errorf("called %v with %q and %q", asked, bearer, body)
	}
	answer := channel.get(t, first)
	if answer["state"] != "succeeded" || answer["code"] != nil || answer["finished_at"] != "2026-11-28T12:00:00Z" ||
		answer["counters"].(fakes.Object)["checked"] != 2.0 || len(answer["counters"].(fakes.Object)) != len(newsletter.Counters) {
		t.Errorf("answer %v", answer)
	}
}

func TestOnlyOneOperationIsOpen(t *testing.T) {
	channel := open(t)
	channel.post(t, ordinary(first))
	if _, answer := channel.post(t, ordinary(second)); answer["state"] != "refused" || answer["code"] != "busy" {
		t.Errorf("answer %v", answer)
	}
	channel.works(t, true)
	channel.works(t, false)
	if asked := channel.Asked(); len(asked) != 1 {
		t.Errorf("called %v", asked)
	}
}

func TestAFailureIsOneOfAFewWords(t *testing.T) {
	channel := open(t)
	answering := func(status int, body string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(body))
		}
	}
	nonces := []string{first, second, third, "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f"}
	for i, failure := range []struct {
		code   string
		answer any
	}{
		{"newsletter_unauthorized", answering(401, `{"detail":"private detail"}`)},
		{"newsletter_unavailable", answering(500, `{"error":"private"}`)},
		{"newsletter_invalid_answer", fakes.With(counts, "checked", -1)},
		{"notion_unavailable", fakes.With(counts, "unavailable", 1)},
	} {
		channel.Set(retryRoute, failure.answer)
		channel.post(t, sign(key, nonces[i], noon.Add(time.Minute), fakes.Object{"op_id": retry}))
		channel.works(t, true)
		channel.ended(t, nonces[i], "failed", failure.code)
	}
}

func TestAReceiptThatCouldNotBeWrittenIsWrittenFirst(t *testing.T) {
	channel := open(t)
	channel.post(t, ordinary(first))
	channel.exec(t, "CREATE TRIGGER full BEFORE UPDATE ON ops_receipts WHEN NEW.state='succeeded' BEGIN SELECT RAISE(ABORT, 'full'); END")
	if worked, err := channel.step(); worked || err == nil {
		t.Fatalf("worked %v, %v", worked, err)
	}
	channel.ended(t, first, "running", nil)
	channel.exec(t, "DROP TRIGGER full")
	channel.works(t, true)
	channel.works(t, false)
	channel.ended(t, first, "succeeded", nil)
	if asked := channel.Asked(); len(asked) != 1 {
		t.Errorf("called %v", asked)
	}
}

func (c *channel) exec(t *testing.T, statement string) {
	t.Helper()
	if _, err := c.ledger.db.Exec(statement); err != nil {
		t.Fatal(err)
	}
}

func TestARestartNeverStartsAnOperationAgain(t *testing.T) {
	channel := open(t)
	directory := t.TempDir()
	channel.reopen(t, directory)
	channel.post(t, ordinary(first))
	if _, err := channel.ledger.claim(); err != nil {
		t.Fatal(err)
	}
	channel.reopen(t, directory)
	channel.ended(t, first, "failed", "interrupted")
	channel.post(t, ordinary(second))
	channel.reopen(t, directory)
	channel.ended(t, second, "refused", "interrupted")
	channel.works(t, false)
	if asked := channel.Asked(); len(asked) != 0 {
		t.Errorf("called %v", asked)
	}
}

func TestOnlyItsOwnBearerIsLetIn(t *testing.T) {
	on, off := open(t), &channel{Commands: new(Commands)}
	for _, bearer := range []string{"", token, "Bearer " + engineToken, "Bearer " + watchToken, "bearer " + token} {
		if code, answer := on.send(t, http.MethodPost, runPath, bearer, ordinary(first)); code != http.StatusUnauthorized ||
			reason(answer) != "UNAUTHORIZED" {
			t.Errorf("%q: %d %v", bearer, code, answer)
		}
		if code, _ := on.send(t, http.MethodGet, getPath+first, bearer, nil); code != http.StatusUnauthorized {
			t.Errorf("%q reads: %d", bearer, code)
		}
	}
	// The channel turned off refuses everybody, also who sends no token.
	for _, bearer := range []string{"", "Bearer ", "Bearer " + token} {
		if code, _ := off.send(t, http.MethodPost, runPath, bearer, ordinary(first)); code != http.StatusUnauthorized {
			t.Errorf("turned off, %q: %d", bearer, code)
		}
	}
}

// configure sets a whole channel's environment and answers its state directory.
func configure(t *testing.T) string {
	t.Helper()
	fakes.Serve(t, map[string]any{"operations /internal/ops/notion/reconcile": counts})
	t.Setenv("PLATFORM_OPS_TOKEN", token)
	t.Setenv("NEWSLETTER_OPS_TOKEN", engineToken)
	t.Setenv("NEWSLETTER_MONITOR_TOKEN", watchToken)
	t.Setenv("PLATFORM_OPS_PUBLIC_KEYS", `{"home_1":"`+public(key)+`"}`)
	return filepath.Join(t.TempDir(), "platform")
}

func TestTheDaemonsOwnChannelWorks(t *testing.T) {
	directory := configure(t)
	commands, err := Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	running := &channel{Commands: commands}
	running.post(t, sign(key, first, time.Now().Add(time.Minute), nil))
	for wait := time.Now().Add(20 * time.Second); running.get(t, first)["state"] != "succeeded"; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(wait) {
			t.Fatal(running.get(t, first))
		}
	}
	commands.Close()
}

func TestTheLedgerIsThereWithTheChannelOff(t *testing.T) {
	directory := configure(t)
	t.Setenv("PLATFORM_OPS_TOKEN", "")
	commands, err := Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	commands.Close()
	kept, err := openLedger(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = kept.db.Close() }()
	if _, err := kept.get(first); err != errUnknown {
		t.Errorf("the ledger: %v", err)
	}
}

func TestRefusesSettingsThatShareOrMissACredential(t *testing.T) {
	encoded := public(key)
	many := `{"a":"` + strings.Join([]string{encoded, encoded, encoded, encoded}, `","b":"`) + `"}`
	many = strings.Replace(strings.Replace(many, `"b"`, `"c"`, 1), `"b"`, `"d"`, 1)
	five := strings.TrimSuffix(many, "}") + `,"e":"` + encoded + `"}`
	for _, change := range [][2]string{
		{"NEWSLETTER_OPS_TOKEN", ""},
		{"NEWSLETTER_OPS_TOKEN", token},
		{"NEWSLETTER_OPS_TOKEN", watchToken},
		{"PLATFORM_OPS_TOKEN", "short"},
		{"PLATFORM_OPS_TOKEN", "synthetic operations token with spaces"},
		{"PLATFORM_OPS_TOKEN", watchToken},
		{"PLATFORM_OPS_PUBLIC_KEYS", ""},
		{"PLATFORM_OPS_PUBLIC_KEYS", "{}"},
		{"PLATFORM_OPS_PUBLIC_KEYS", "[]"},
		{"PLATFORM_OPS_PUBLIC_KEYS", "{not json"},
		{"PLATFORM_OPS_PUBLIC_KEYS", `{"Home":"` + encoded + `"}`},
		{"PLATFORM_OPS_PUBLIC_KEYS", `{"home_1":"` + encoded + `A"}`},
		{"PLATFORM_OPS_PUBLIC_KEYS", `{"home_1":"` + encode(make([]byte, 31)) + `"}`},
		{"PLATFORM_OPS_PUBLIC_KEYS", `{"home_1":1}`},
		{"PLATFORM_OPS_PUBLIC_KEYS", five},
		{"NEWSLETTER_OPS_ORIGIN", "newsletter:8080"},
	} {
		t.Run(change[0], func(t *testing.T) {
			directory := configure(t)
			t.Setenv(change[0], change[1])
			commands, err := Open(directory)
			if err == nil {
				t.Errorf("opened with %q", change[1])
			}
			commands.Close()
		})
	}
	if _, err := Open("relative/state"); err == nil {
		t.Error("opened a relative directory")
	}
	if keys, err := publicKeys(many); err != nil || len(keys) != maxKeys {
		t.Errorf("keys %v, %v", len(keys), err)
	}
}
