// Package ops is the signed operations channel (platform.ops.v1): a closed list of operations on the VPS applications,
// with a credential, a ledger and a worker of its own. Each operation calls one fixed route of the application, which
// decides what to change and answers counts only. It never touches a Kubernetes object.
package ops

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/newsletter"
	"github.com/ziyixi/todofy/platform/go/opsapi"
	"github.com/ziyixi/todofy/platform/go/status"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	opspb "github.com/ziyixi/todofy/proto/platform/ops/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	maxAhead   = 10 * time.Minute
	maxBody    = 16 << 10
	maxKeys    = 4
	maxKeyText = 4 << 10
	badRequest = "BAD_REQUEST"
)

// routes are the only operations, and the application's route each of them calls. RunOperationRequest.op_id allows the
// same.
var routes = map[string]string{
	"newsletter_notion_reconcile": "/internal/ops/notion/reconcile",
	"newsletter_notion_retry":     "/internal/ops/notion/retry",
}

// Commands authorizes, verifies and records requests; one worker runs them in order. The zero value refuses every
// request, which is the channel turned off.
type Commands struct {
	token      string
	keys       map[string]ed25519.PublicKey
	ledger     *ledger
	newsletter newsletter.Operator

	wake, stop, stopped chan struct{}
	// unwritten is an outcome whose receipt could not be written yet.
	unwritten *finished
}

type finished struct {
	id    string
	ended outcome
}

var credentialPattern = regexp.MustCompile(`\A\S{24,512}\z`)

// Open turns the channel on when PLATFORM_OPS_TOKEN is set; then every one of its settings must be valid. The ledger is
// there either way.
func Open(directory string) (*Commands, error) {
	kept, err := openLedger(directory)
	if err != nil {
		return new(Commands), err
	}
	token, engine := os.Getenv("PLATFORM_OPS_TOKEN"), os.Getenv("NEWSLETTER_OPS_TOKEN")
	if token == "" {
		return new(Commands), kept.db.Close()
	}
	commands := &Commands{
		token:   token,
		ledger:  kept,
		wake:    make(chan struct{}, 1),
		stop:    make(chan struct{}),
		stopped: make(chan struct{}),
	}
	monitor := os.Getenv("NEWSLETTER_MONITOR_TOKEN")
	if !credentialPattern.MatchString(token) || !credentialPattern.MatchString(engine) || token == engine ||
		monitor == token || monitor == engine {
		err = errors.New("invalid_operations_credentials")
	}
	if err == nil {
		commands.keys, err = publicKeys(os.Getenv("PLATFORM_OPS_PUBLIC_KEYS"))
	}
	if err == nil {
		commands.newsletter, err = newsletter.OpenOperator(engine)
	}
	if err == nil {
		err = kept.recover()
	}
	if err != nil {
		return new(Commands), errors.Join(err, kept.db.Close())
	}
	go commands.work()
	return commands, nil
}

// publicKeys parses {key_id: unpadded base64url of a raw Ed25519 public key}.
func publicKeys(text string) (map[string]ed25519.PublicKey, error) {
	invalid := errors.New("invalid_operations_keys")
	var given map[string]string
	if len(text) > maxKeyText || json.Unmarshal([]byte(text), &given) != nil || len(given) == 0 || len(given) > maxKeys {
		return nil, invalid
	}
	keys := make(map[string]ed25519.PublicKey, len(given))
	for id, encoded := range given {
		raw, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
		named, _ := wirejson.FormatMatches(opspb.File_platform_ops_v1_ops_command_service_proto, "Code", id)
		if err != nil || !named || len(raw) != ed25519.PublicKeySize {
			return nil, invalid
		}
		keys[id] = raw
	}
	return keys, nil
}

// Mux serves the channel's API behind its own credential.
func (c *Commands) Mux() *goservice.Mux {
	mux := goservice.NewMux(goservice.Options{
		Name:         "operations",
		Domain:       status.Domain,
		BadRequest:   badRequest,
		MaxBodyBytes: maxBody,
		Authorize:    c.authorize,
		MapError:     mapError,
	})
	opsapi.RegisterOpsCommand(mux, c)
	return mux
}

func (c *Commands) authorize(r *http.Request) (context.Context, error) {
	given := r.Header.Values("Authorization")
	if c.token == "" || len(given) != 1 || !hmac.Equal([]byte(given[0]), []byte("Bearer "+c.token)) {
		return nil, goservice.NewError(goservice.Unauthenticated, "UNAUTHORIZED", "Operations machine authentication is required.")
	}
	return r.Context(), nil
}

func mapError(err error) *goservice.Error {
	switch {
	case errors.Is(err, errReused):
		return goservice.NewError(goservice.AlreadyExists, "NONCE_REUSED", "This nonce already belongs to another request.")
	case errors.Is(err, errUnknown):
		return goservice.NewError(goservice.NotFound, "OPERATION_NOT_FOUND", "The operation was not found.")
	}
	return nil
}

// signedBytes are the request's fields without its signature in canonical JSON: sorted keys, no whitespace.
func signedBytes(asked *opspb.RunOperationRequest) ([]byte, error) {
	raw, err := wirejson.Marshal(asked, wirejson.WriteOptions{})
	if err != nil {
		return nil, err
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	delete(fields, "signature")
	// The proto's formats leave no character that Go would escape.
	return json.Marshal(fields)
}

// RunOperation is the rpc.
func (c *Commands) RunOperation(ctx context.Context, asked *opspb.RunOperationRequest) (*opspb.Operation, error) {
	signed, err := signedBytes(asked)
	if err != nil {
		return nil, err
	}
	signature, err := base64.RawURLEncoding.Strict().DecodeString(asked.GetSignature())
	key := c.keys[asked.GetKeyId()]
	if err != nil || key == nil || !ed25519.Verify(key, signed, signature) {
		return nil, goservice.NewError(goservice.Unauthenticated, "SIGNATURE_INVALID", "The operation signature is invalid.")
	}
	expires := asked.GetExpiresAt().AsTime()
	if ahead := expires.Sub(c.ledger.now()); ahead <= 0 || ahead > maxAhead {
		return nil, goservice.NewError(goservice.Unauthenticated, "REQUEST_EXPIRED", "The operation request has expired or is too far ahead.")
	}
	if asked.GetParams().Target != nil {
		return nil, goservice.NewError(goservice.InvalidArgument, badRequest, "This operation takes no target.")
	}
	digest := sha256.Sum256(signed)
	var accepted *receipt
	err = tracing.Step(ctx, "operation.accept", []string{asked.GetNonce()}, func(context.Context) (err error) {
		accepted, err = c.ledger.accept(request{
			nonce:   asked.GetNonce(),
			op:      asked.GetOpId(),
			key:     asked.GetKeyId(),
			digest:  hex.EncodeToString(digest[:]),
			expires: expires,
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
	return accepted.operation()
}

const namePrefix = "operations/"

// GetOperation is the rpc.
func (c *Commands) GetOperation(_ context.Context, asked *opspb.GetOperationRequest) (*opspb.Operation, error) {
	found, err := c.ledger.get(asked.GetName()[len(namePrefix):])
	if err != nil {
		return nil, err
	}
	return found.operation()
}

func (r *receipt) operation() (*opspb.Operation, error) {
	started, err := time.Parse(time.RFC3339, r.started)
	if err != nil {
		return nil, err
	}
	operation := &opspb.Operation{
		Name:        namePrefix + r.id,
		OperationId: r.id,
		OpId:        r.op,
		State:       r.state,
		StartedAt:   timestamppb.New(started),
		Counters:    r.counters,
	}
	if r.code != "" {
		operation.Code = &r.code
	}
	if r.finished != "" {
		ended, err := time.Parse(time.RFC3339, r.finished)
		if err != nil {
			return nil, err
		}
		operation.FinishedAt = timestamppb.New(ended)
	}
	return operation, nil
}
