package ops

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite" // the driver "sqlite"
)

// LedgerFile is the ledger's name in the daemon's state directory. The daily backup copies it, and refuses to pass over
// a database that is missing, so it is there with the channel off as well. On a host from when the daemon released the
// services it also holds that time's tables, which nothing reads.
const LedgerFile = "releases.sqlite3"

const (
	nonceRetention   = 24 * time.Hour
	receiptRetention = 90 * 24 * time.Hour
	schema           = `
CREATE TABLE IF NOT EXISTS ops_nonces (
    nonce TEXT PRIMARY KEY,
    digest TEXT NOT NULL,
    expires_epoch REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ops_receipts (
    operation_id TEXT PRIMARY KEY,
    op_id TEXT NOT NULL,
    key_id TEXT NOT NULL,
    state TEXT NOT NULL,
    code TEXT NOT NULL,
    counters TEXT NOT NULL,
    started_at TEXT NOT NULL,
    started_epoch REAL NOT NULL,
    finished_at TEXT NOT NULL
);`
)

var (
	errReused  = errors.New("the nonce belongs to another request")
	errUnknown = errors.New("no such operation")
)

// receipt is one accepted operation. Its id is its request's nonce.
type receipt struct {
	id, op, key string
	state, code string
	counters    map[string]int32
	started     string
	finished    string
}

// request is what an accepted request leaves in the ledger.
type request struct {
	nonce, op, key, digest string
	expires                time.Time
}

type ledger struct {
	db  *sql.DB
	now func() time.Time
}

func openLedger(directory string) (*ledger, error) {
	if !filepath.IsAbs(directory) {
		return nil, errors.New("invalid_state_directory")
	}
	const folder, ownerOnly = 0o755, 0o600
	if err := os.MkdirAll(directory, folder); err != nil {
		return nil, err
	}
	path := filepath.Join(directory, LedgerFile)
	// SQLite gives its companion files the mode of the database.
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, ownerOnly)
	if err != nil {
		return nil, err
	}
	if err := errors.Join(file.Chmod(ownerOnly), file.Close()); err != nil {
		return nil, err
	}
	// Every transaction takes the write lock when it begins; an accepted operation survives a power cut.
	settings := url.Values{
		"_txlock": {"immediate"},
		"_pragma": {"busy_timeout(5000)", "journal_mode(WAL)", "synchronous(FULL)"},
	}
	db, err := sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: settings.Encode()}).String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		return nil, errors.Join(err, db.Close())
	}
	return &ledger{db: db, now: time.Now}, nil
}

func (l *ledger) transact(work func(*sql.Tx) error) error {
	tx, err := l.db.BeginTx(context.Background(), nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := work(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func text(at time.Time) string { return at.UTC().Format("2006-01-02T15:04:05Z") }

func epoch(at time.Time) float64 {
	return float64(at.UnixMicro()) / float64(time.Second/time.Microsecond)
}

// recover ends what a restart cut off. An accepted operation is never started again; its outcome stays visible.
func (l *ledger) recover() error {
	at := text(l.now())
	return l.transact(func(tx *sql.Tx) error {
		_, refused := tx.Exec("UPDATE ops_receipts SET state='refused', code='interrupted', finished_at=? WHERE state='queued'", at)
		_, failed := tx.Exec("UPDATE ops_receipts SET state='failed', code='interrupted', finished_at=? WHERE state='running'", at)
		return errors.Join(refused, failed)
	})
}

const columns = "operation_id, op_id, key_id, state, code, counters, started_at, finished_at"

func find(tx *sql.Tx, id string) (*receipt, error) {
	return scan(tx.QueryRow("SELECT "+columns+" FROM ops_receipts WHERE operation_id=?", id))
}

func scan(row *sql.Row) (*receipt, error) {
	var (
		found    receipt
		counters string
	)
	err := row.Scan(&found.id, &found.op, &found.key, &found.state, &found.code, &counters, &found.started, &found.finished)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errUnknown
	}
	if err != nil {
		return nil, err
	}
	return &found, json.Unmarshal([]byte(counters), &found.counters)
}

// accept spends the request's nonce and records its operation in one transaction. The same request again reads what the
// first one started; another request with the nonce is refused.
func (l *ledger) accept(asked request) (accepted *receipt, err error) {
	err = l.transact(func(tx *sql.Tx) error {
		if err := l.prune(tx); err != nil {
			return err
		}
		var digest string
		spent := tx.QueryRow("SELECT digest FROM ops_nonces WHERE nonce=?", asked.nonce).Scan(&digest)
		known, unknown := find(tx, asked.nonce)
		switch {
		case spent == nil && unknown == nil && digest == asked.digest:
			accepted = known
			return nil
		case errors.Is(spent, sql.ErrNoRows) && errors.Is(unknown, errUnknown):
			accepted, err = l.record(tx, asked)
			return err
		case spent != nil && !errors.Is(spent, sql.ErrNoRows):
			return spent
		case unknown != nil && !errors.Is(unknown, errUnknown):
			return unknown
		default:
			return errReused
		}
	})
	return accepted, err
}

func (l *ledger) prune(tx *sql.Tx) error {
	now := l.now()
	_, nonces := tx.Exec("DELETE FROM ops_nonces WHERE expires_epoch < ?", epoch(now.Add(-nonceRetention)))
	_, receipts := tx.Exec("DELETE FROM ops_receipts WHERE started_epoch < ? AND state IN ('succeeded','failed','refused')",
		epoch(now.Add(-receiptRetention)))
	return errors.Join(nonces, receipts)
}

// record queues the operation, or refuses it while another one is open.
func (l *ledger) record(tx *sql.Tx, asked request) (*receipt, error) {
	now := l.now()
	if _, err := tx.Exec("INSERT INTO ops_nonces VALUES (?,?,?)", asked.nonce, asked.digest, epoch(asked.expires)); err != nil {
		return nil, err
	}
	var open int
	if err := tx.QueryRow("SELECT count(*) FROM ops_receipts WHERE state IN ('queued','running')").Scan(&open); err != nil {
		return nil, err
	}
	state, code, finished := "queued", "", ""
	if open > 0 {
		state, code, finished = "refused", "busy", text(now)
	}
	if _, err := tx.Exec("INSERT INTO ops_receipts VALUES (?,?,?,?,?,'{}',?,?,?)",
		asked.nonce, asked.op, asked.key, state, code, text(now), epoch(now), finished); err != nil {
		return nil, err
	}
	return find(tx, asked.nonce)
}

// claim marks the oldest queued operation as running; nil when there is none.
func (l *ledger) claim() (claimed *receipt, err error) {
	err = l.transact(func(tx *sql.Tx) error {
		claimed, err = scan(tx.QueryRow("SELECT " + columns + " FROM ops_receipts WHERE state='queued' ORDER BY started_epoch, rowid LIMIT 1"))
		if errors.Is(err, errUnknown) {
			claimed = nil
			return nil
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec("UPDATE ops_receipts SET state='running' WHERE operation_id=?", claimed.id)
		return err
	})
	return claimed, err
}

// outcome is how an operation ended.
type outcome struct {
	state, code string
	counters    map[string]int32
}

func (l *ledger) finish(id string, ended outcome) error {
	if ended.counters == nil {
		ended.counters = map[string]int32{}
	}
	counters, err := json.Marshal(ended.counters)
	if err != nil {
		return err
	}
	return l.transact(func(tx *sql.Tx) error {
		_, err := tx.Exec("UPDATE ops_receipts SET state=?, code=?, counters=?, finished_at=? WHERE operation_id=? AND state='running'",
			ended.state, ended.code, string(counters), text(l.now()), id)
		return err
	})
}

func (l *ledger) get(id string) (found *receipt, err error) {
	err = l.transact(func(tx *sql.Tx) error {
		found, err = find(tx, id)
		return err
	})
	return found, err
}
