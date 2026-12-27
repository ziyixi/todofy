package durable

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

// A slot's states. Owed, running and failed are open: a later look runs the slot again. Done and missed are closed.
const (
	StateOwed    = "owed"
	StateRunning = "running"
	StateFailed  = "failed"
	StateDone    = "done"
	StateMissed  = "missed"
)

// codeFirstSeen closes the slot before a new job's first own one: it was not the job's to do.
const codeFirstSeen = "job_first_seen"

// The log is not backed up: a lost one costs the open slots their finished steps, and steps may be repeated anyway.
const logSchema = `
CREATE TABLE IF NOT EXISTS job_slots (
    job TEXT NOT NULL,
    slot TEXT NOT NULL,
    state TEXT NOT NULL,
    code TEXT NOT NULL DEFAULT '',
    tries INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    started_ms INTEGER NOT NULL DEFAULT 0,
    finished_ms INTEGER NOT NULL DEFAULT 0,
    counts TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (job, slot)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS job_steps (
    job TEXT NOT NULL,
    slot TEXT NOT NULL,
    step TEXT NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (job, slot, step)
) WITHOUT ROWID;
`

// Record is one slot as every job reports it.
type Record struct {
	Job        string         `json:"job"`
	Slot       string         `json:"slot"`
	State      string         `json:"state"`
	Code       string         `json:"code,omitempty"`
	Tries      int            `json:"tries"`
	Steps      int            `json:"steps"`
	StartedMs  int64          `json:"started_ms"`
	FinishedMs int64          `json:"finished_ms"`
	Counts     map[string]any `json:"counts"`
}

type jobLog struct {
	db *sql.DB
}

func openLog(dir string) (*jobLog, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, logError(err)
	}
	// FULL: a step that was recorded stays recorded when the machine loses power.
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "jobs.db")+
		"?_txlock=immediate&_pragma=busy_timeout(10000)&_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)")
	if err != nil {
		return nil, logError(err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(logSchema); err != nil {
		_ = db.Close()
		return nil, logError(err)
	}
	return &jobLog{db: db}, nil
}

func logError(err error) error {
	if err == nil {
		return nil
	}
	return errors.Join(gojobkit.NewJobError("job_log_unavailable"), err)
}

// owe adds a slot that is to run, if the job does not have it yet.
func (l *jobLog) owe(job Job, at time.Time) error {
	_, err := l.db.Exec("INSERT OR IGNORE INTO job_slots(job, slot, state) VALUES (?, ?, ?)",
		job.ID, slotKey(at), StateOwed)
	return logError(err)
}

// ask owes a run on demand. The scheduled slots before it come first: the newest known slot is where the next look
// starts to list them. A job seen for the first time owes no past.
func (l *jobLog) ask(job Job, now time.Time, ifIdle bool) error {
	fresh, firstSeen, err := l.fresh(job, now)
	if err != nil {
		return err
	}
	if firstSeen {
		fresh = nil
	}
	for _, at := range fresh {
		if err := l.owe(job, at); err != nil {
			return err
		}
	}
	if !ifIdle {
		return l.owe(job, now)
	}
	// One statement: concurrent looks cannot both see an empty queue and add different minutes.
	_, err = l.db.Exec(`INSERT OR IGNORE INTO job_slots(job, slot, state)
        SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM job_slots WHERE job = ? AND state NOT IN (?, ?))`,
		job.ID, slotKey(now), StateOwed, job.ID, StateDone, StateMissed)
	return logError(err)
}

// fresh lists the scheduled slots up to now that the log does not have yet; of a job seen for the first time only the
// newest.
func (l *jobLog) fresh(job Job, now time.Time) (slots []time.Time, firstSeen bool, err error) {
	schedule, err := job.schedule()
	if err != nil {
		return nil, false, err
	}
	var last string
	err = l.db.QueryRow("SELECT slot FROM job_slots WHERE job = ? ORDER BY slot DESC LIMIT 1", job.ID).Scan(&last)
	if errors.Is(err, sql.ErrNoRows) {
		if newest, ok := newestSlot(schedule, now); ok {
			slots = append(slots, newest)
		}
		return slots, true, nil
	}
	if err != nil {
		return nil, false, logError(err)
	}
	known, err := slotTime(last)
	if err != nil {
		return nil, false, err
	}
	return slotsAfter(schedule, known, now), false, nil
}

// owed brings the job's slots up to now and returns the open ones that are still to run, oldest first.
func (l *jobLog) owed(job Job, now time.Time) ([]Record, error) {
	fresh, firstSeen, err := l.fresh(job, now)
	if err != nil {
		return nil, err
	}
	for _, at := range fresh {
		if err := l.owe(job, at); err != nil {
			return nil, err
		}
	}
	open, err := l.records("job = ? AND state NOT IN (?, ?) ORDER BY slot", job.ID, StateDone, StateMissed)
	if err != nil {
		return nil, err
	}
	var due []Record
	for i, row := range open {
		at, err := slotTime(row.Slot)
		if err != nil {
			return nil, err
		}
		code := ""
		if !now.Before(at.Add(time.Duration(job.GiveUpHours) * time.Hour)) {
			code = "job_too_late"
			if firstSeen {
				code = codeFirstSeen
			}
		} else if job.CatchUp == CatchUpLatest && i < len(open)-1 {
			code = "job_superseded"
		}
		if code == "" {
			due = append(due, row)
			continue
		}
		if row.State == StateFailed {
			code = row.Code // why it was never done says more
		}
		if err := l.finish(row, StateMissed, code, nil, now); err != nil {
			return nil, err
		}
	}
	return due, nil
}

func (l *jobLog) records(where string, args ...any) ([]Record, error) {
	rows, err := l.db.Query("SELECT job, slot, state, code, tries, steps, started_ms, finished_ms, counts "+
		"FROM job_slots WHERE "+where, args...)
	if err != nil {
		return nil, logError(err)
	}
	defer func() { _ = rows.Close() }()
	var out []Record
	for rows.Next() {
		var r Record
		var counts string
		if err := rows.Scan(&r.Job, &r.Slot, &r.State, &r.Code, &r.Tries, &r.Steps, &r.StartedMs, &r.FinishedMs,
			&counts); err != nil {
			return nil, logError(err)
		}
		if err := json.Unmarshal([]byte(counts), &r.Counts); err != nil {
			return nil, logError(err)
		}
		out = append(out, r)
	}
	return out, logError(rows.Err())
}

func (l *jobLog) start(row *Record, now time.Time) error {
	row.State = StateRunning
	row.Tries++
	if row.StartedMs == 0 {
		row.StartedMs = now.UnixMilli()
	}
	_, err := l.db.Exec("UPDATE job_slots SET state = ?, code = '', tries = ?, started_ms = ? WHERE job = ? AND slot = ?",
		row.State, row.Tries, row.StartedMs, row.Job, row.Slot)
	return logError(err)
}

// finish ends a try. A failed slot keeps its steps for the next one; a closed slot needs them no more.
func (l *jobLog) finish(row Record, state, code string, counts map[string]any, now time.Time) error {
	if counts == nil {
		counts = map[string]any{}
	}
	raw, err := json.Marshal(counts)
	if err != nil {
		return logError(err)
	}
	tx, err := l.db.Begin()
	if err != nil {
		return logError(err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec("UPDATE job_slots SET state = ?, code = ?, finished_ms = ?, counts = ?, "+
		"steps = (SELECT COUNT(*) FROM job_steps s WHERE s.job = job_slots.job AND s.slot = job_slots.slot) "+
		"WHERE job = ? AND slot = ?", state, code, now.UnixMilli(), string(raw), row.Job, row.Slot); err != nil {
		return logError(err)
	}
	if state == StateDone || state == StateMissed {
		if _, err := tx.Exec("DELETE FROM job_steps WHERE job = ? AND slot = ?", row.Job, row.Slot); err != nil {
			return logError(err)
		}
		if _, err := tx.Exec("DELETE FROM job_slots WHERE job = ?1 AND state IN (?2, ?3) AND slot NOT IN "+
			"(SELECT slot FROM job_slots WHERE job = ?1 ORDER BY slot DESC LIMIT ?4)",
			row.Job, StateDone, StateMissed, keptSlots); err != nil {
			return logError(err)
		}
	}
	return logError(tx.Commit())
}

func (l *jobLog) step(row Record, name string) (string, bool, error) {
	var result string
	err := l.db.QueryRow("SELECT result FROM job_steps WHERE job = ? AND slot = ? AND step = ?",
		row.Job, row.Slot, name).Scan(&result)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	return result, err == nil, logError(err)
}

func (l *jobLog) recordStep(row Record, name, result string) error {
	_, err := l.db.Exec("INSERT INTO job_steps(job, slot, step, result) VALUES (?, ?, ?, ?)",
		row.Job, row.Slot, name, result)
	return logError(err)
}

func (l *jobLog) forgetSteps(row Record) error {
	_, err := l.db.Exec("DELETE FROM job_steps WHERE job = ? AND slot = ?", row.Job, row.Slot)
	return logError(err)
}
