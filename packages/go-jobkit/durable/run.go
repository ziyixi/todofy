package durable

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	maxStepResult = 1 << 20
	// What a look says that found another run at work, or that SIGTERM ended; no slot is in these states.
	stateBusy    = "busy"
	stateStopped = "stopped"
)

var stepPattern = regexp.MustCompile(`\A[a-z0-9][a-z0-9_./-]{0,127}\z`)

var errBusy = errors.New("another run has what this job must have to itself")

// Handler is a job's own work: steps, and the counts its record keeps. It must stop when the run's context ends.
type Handler func(run *Run) (map[string]any, error)

// Options says where the job log is kept: a directory on the service's own volume, the same for all its jobs.
type Options struct {
	Dir string
	// LockWait is how long to wait for a job that has the same thing to itself (default one minute).
	LockWait time.Duration
	// Grace is how long a run may take to stop after its context ended (default ten seconds).
	Grace time.Duration
	// Extra owes one more slot, at the current minute: a run on demand.
	Extra bool
	// Owe requests a normal scheduled run when new input arrives and no slot is open.
	// Unlike Extra, it keeps the ordinary exit status on contention or a retryable failure.
	Owe bool
	Out io.Writer
	Now func() time.Time
	// Around goes around each try of a slot, for tracing: it runs try with the context that the run is to have, and
	// returns its error.
	Around func(ctx context.Context, job string, slot time.Time, try func(context.Context) error) error
}

// Run is one slot being run.
type Run struct {
	ctx    context.Context
	log    *jobLog
	record Record
	dir    string
	now    func() time.Time

	mu     sync.Mutex
	over   bool
	named  map[string]bool
	reused int
	last   string
}

// Context ends with the run's time or with the process's SIGTERM.
func (r *Run) Context() context.Context { return r.ctx }

// Slot is the run's scheduled time: the same for every try, so names and keys made from it repeat.
func (r *Run) Slot() time.Time {
	at, _ := slotTime(r.record.Slot)
	return at
}

// Now is the clock that decided that the slot is due.
func (r *Run) Now() time.Time { return r.now() }

// Dir holds the run's files between tries; it is emptied when the slot is closed or starts over. A slot whose directory
// is gone starts over too (ForgetUnfinished).
func (r *Run) Dir() string { return r.dir }

// ForgetUnfinished makes every open slot start over: for a restore, after which the finished steps are true of a store
// that is not there any more.
func ForgetUnfinished(dir string) error { return logError(os.RemoveAll(filepath.Join(dir, "work"))) }

type startOver struct{}

func (startOver) Error() string { return "start over" }

// StartOver, returned by a handler, forgets the slot's steps and files and runs it again from the beginning: for when
// what earlier steps left behind is gone or no longer true.
func StartOver() error { return startOver{} }

// Step does one piece of work once: a later try gets the recorded result instead. A crash between the work and its
// record repeats the work, so a step must be harmless to repeat. Its name is its identity across releases: steps may be
// added, removed and moved freely, and one whose meaning changes needs a new name.
func Step[T any](run *Run, name string, work func(context.Context) (T, error)) (T, error) {
	var none, out T
	result, known, err := run.begin(name)
	if err != nil {
		return none, err
	}
	if known {
		if err := json.Unmarshal([]byte(result), &out); err != nil {
			return none, StartOver()
		}
		return out, nil
	}
	if out, err = work(run.ctx); err != nil {
		return none, err
	}
	raw, err := json.Marshal(out)
	if err != nil || len(raw) > maxStepResult {
		return none, gojobkit.NewJobError("step_result_too_large")
	}
	return out, run.finish(name, string(raw))
}

func (r *Run) begin(name string) (string, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !stepPattern.MatchString(name) || r.named[name] {
		return "", false, gojobkit.NewJobError("step_name_invalid")
	}
	if err := r.ctx.Err(); err != nil {
		return "", false, err
	}
	r.named[name], r.last = true, name
	result, known, err := r.log.step(r.record, name)
	if known {
		r.reused++
	}
	return result, known, err
}

func (r *Run) finish(name, result string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.over {
		return gojobkit.NewJobError("job_timeout")
	}
	return r.log.recordStep(r.record, name, result)
}

// Execute is one look at a job: it runs what is owed and returns the process's exit code. The caller exits with it at
// once, which also ends a handler that did not stop in time and frees what the job had to itself.
//
// The code says whether the job is where its schedule wants it, which is what a monitor of the process should tell: a
// failed try that the next look repeats is no failure yet, and a slot that nobody did in time is one at every look,
// also at those that had nothing to run. A run on demand (Options.Extra) also answers for itself: whoever asked for it
// is told that it failed, could not start or was stopped.
func Execute(job Job, handler Handler, opts Options) (int, error) {
	if opts.LockWait == 0 {
		opts.LockWait = time.Minute
	}
	if opts.Grace == 0 {
		opts.Grace = 10 * time.Second
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return gojobkit.RunContext(job.ID, 2*opts.Grace, func(ctx context.Context) (map[string]any, error) {
		log, err := openLog(opts.Dir)
		if err != nil {
			return nil, err
		}
		defer func() { _ = log.db.Close() }()
		fields, err := look(ctx, slotRunner{job: job, log: log, handler: handler, opts: opts})
		if err != nil {
			return nil, err
		}
		_, late, err := log.late(job, opts.Now())
		if err != nil {
			return fields, err
		}
		if opts.Extra && fields["state"] == stateBusy {
			return nil, gojobkit.NewJobError("job_busy")
		}
		if opts.Extra && fields["state"] == stateStopped {
			return nil, gojobkit.NewJobError("deadline")
		}
		if !late && (!opts.Extra || fields["state"] != StateFailed) {
			return fields, nil
		}
		if code, failed := fields["code"].(string); failed {
			return nil, gojobkit.NewJobError(code) // why it is late
		}
		return nil, gojobkit.NewJobError("job_late")
	}, gojobkit.RunOptions{Out: opts.Out, StopIsClean: true})
}

// look runs the owed slots and says how that went; its error is one of the job log, not of the job.
func look(ctx context.Context, slots slotRunner) (map[string]any, error) {
	job, opts := slots.job, slots.opts
	if opts.Extra || opts.Owe { // before the wait: a run that waits in vain stays owed, and the next look runs it
		if err := slots.log.ask(job, opts.Now(), opts.Owe && !opts.Extra); err != nil {
			return nil, err
		}
	}
	unlock, err := lockScope(ctx, filepath.Join(opts.Dir, "locks"), job.scope(), opts.LockWait)
	if errors.Is(err, errBusy) {
		return map[string]any{"state": stateBusy}, nil
	}
	if ctx.Err() != nil {
		return map[string]any{"state": stateStopped}, nil
	}
	if err != nil {
		return nil, err
	}
	defer unlock()
	due, err := slots.log.owed(job, opts.Now())
	if err != nil {
		return nil, err
	}
	if err := forgetClosed(opts.Dir, job, due); err != nil {
		return nil, err
	}
	fields := map[string]any{"state": "nothing_owed"}
	for i, row := range due {
		result, over, err := slots.run(ctx, row)
		if err != nil {
			return nil, err
		}
		if fields["state"] != StateFailed { // the other slots do not wait for a failed one, but it is what to tell
			fields = result
		}
		if over {
			if i < len(due)-1 && fields["state"] == StateDone { // stopped as this slot was done: the others are still owed
				fields = map[string]any{"state": stateStopped}
			}
			break
		}
	}
	return fields, nil
}

func workDir(dir string, job Job) string { return filepath.Join(dir, "work", job.ID) }

func workName(row Record) string { return strings.ReplaceAll(row.Slot, ":", "") }

// forgetClosed removes the files of slots that are not to run any more.
func forgetClosed(dir string, job Job, due []Record) error {
	left, err := os.ReadDir(workDir(dir, job))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return logError(err)
	}
	for _, entry := range left {
		if slices.ContainsFunc(due, func(row Record) bool { return workName(row) == entry.Name() }) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(workDir(dir, job), entry.Name())); err != nil {
			return logError(err)
		}
	}
	return nil
}

// slotRunner is what one look runs its slots with.
type slotRunner struct {
	job     Job
	log     *jobLog
	handler Handler
	opts    Options
}

// run tries one slot and says how that went. It says over when the process has to end: on SIGTERM, or with a handler
// that did not stop. Its error is one of the job log.
func (s slotRunner) run(ctx context.Context, row Record) (fields map[string]any, over bool, err error) {
	if err := s.log.start(&row, s.opts.Now()); err != nil {
		return nil, true, err
	}
	dir := filepath.Join(workDir(s.opts.Dir, s.job), workName(row))
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		if err := s.log.forgetSteps(row); err != nil {
			return nil, true, err
		}
	}
	timed, cancel := context.WithTimeout(ctx, s.job.timeout())
	defer cancel()
	var run *Run
	var counts map[string]any
	var failure error
	for try := 0; ; try++ {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, true, logError(err)
		}
		run = &Run{ctx: timed, log: s.log, record: row, dir: dir, now: s.opts.Now, named: map[string]bool{}}
		var hung bool
		counts, hung, failure = call(run, s.try, s.opts.Grace)
		over = hung || ctx.Err() != nil
		if !errors.As(failure, new(startOver)) || over {
			break
		}
		if try > 0 {
			failure = gojobkit.NewJobError("job_starts_over_twice")
			break
		}
		if err := errors.Join(s.log.forgetSteps(row), logError(os.RemoveAll(dir))); err != nil {
			return nil, true, err
		}
	}
	fields = map[string]any{
		"slot": row.Slot, "tries": row.Tries, "steps": len(run.named), "steps_reused": run.reused,
	}
	if failure != nil {
		if ctx.Err() != nil {
			fields["state"] = stateStopped // from outside: the slot stays as it is, and the next look resumes it
			return fields, true, nil
		}
		if timed.Err() != nil {
			failure = gojobkit.NewJobError("job_timeout")
		}
		fields["state"], fields["code"], fields["step"] = StateFailed, codeOf(failure), run.last
		return fields, over, s.log.finish(row, StateFailed, codeOf(failure), nil, s.opts.Now())
	}
	if err := s.log.finish(row, StateDone, "", counts, s.opts.Now()); err != nil {
		return nil, true, err
	}
	_ = os.RemoveAll(dir)
	fields["state"] = StateDone
	maps.Copy(fields, counts)
	return fields, over, nil
}

// try runs the handler once, inside Options.Around.
func (s slotRunner) try(run *Run) (counts map[string]any, err error) {
	if s.opts.Around == nil {
		return s.handler(run)
	}
	err = s.opts.Around(run.ctx, s.job.ID, run.Slot(), func(ctx context.Context) error {
		run.ctx = ctx
		counts, err = s.handler(run)
		return err
	})
	return counts, err
}

// call runs the handler until it returns, or until grace after its context ended; then nothing more is recorded.
func call(run *Run, handler Handler, grace time.Duration) (counts map[string]any, hung bool, err error) {
	type outcome struct {
		counts map[string]any
		err    error
	}
	done, ended := make(chan outcome, 1), run.ctx.Done() // the handler may give the run a context of its own
	go func() {
		defer func() {
			if recover() != nil {
				done <- outcome{err: gojobkit.NewJobError("internal")}
			}
		}()
		counts, err := handler(run)
		done <- outcome{counts, err}
	}()
	var result outcome
	select {
	case result = <-done:
	case <-ended:
		select {
		case result = <-done:
		case <-time.After(grace):
			hung = true
			result.err = gojobkit.NewJobError("job_timeout")
		}
	}
	run.mu.Lock()
	run.over = true
	run.mu.Unlock()
	return result.counts, hung, result.err
}

func codeOf(err error) string {
	var known *gojobkit.JobError
	if errors.As(err, &known) {
		return known.Code
	}
	return "internal"
}

// lockScope takes the scope's file lock. The kernel frees it with the process however that ends, so nothing stays
// occupied after a crash; a run that hangs is ended by its timeout.
func lockScope(ctx context.Context, dir, scope string, wait time.Duration) (func(), error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, logError(err)
	}
	file, err := os.OpenFile(filepath.Join(dir, scope), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, logError(err)
	}
	for until := time.Now().Add(wait); ; {
		err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() { _ = file.Close() }, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) || !time.Now().Before(until) {
			break
		}
		select {
		case <-ctx.Done():
			_ = file.Close()
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
	_ = file.Close()
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return nil, errBusy
	}
	return nil, logError(err)
}
