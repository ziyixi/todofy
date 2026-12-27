package durable

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

var daily = Job{
	ID: "daily", Schedule: "35 11 * * *", TimeZone: "Etc/UTC", CatchUp: CatchUpLatest, TimeoutMinutes: 30, GiveUpHours: 12,
}

func at(text string) time.Time {
	parsed, err := time.Parse(time.RFC3339, text)
	if err != nil {
		panic(err)
	}
	return parsed
}

// world is a job log, a clock and the work that steps did outside.
type world struct {
	t    *testing.T
	dir  string
	now  time.Time
	done []string
}

func newWorld(t *testing.T, now string) *world {
	return &world{t: t, dir: t.TempDir(), now: at(now)}
}

func (w *world) options(out *bytes.Buffer) Options {
	return Options{
		Dir: w.dir, LockWait: 200 * time.Millisecond, Grace: 50 * time.Millisecond, Out: out,
		Now: func() time.Time { return w.now },
	}
}

// look runs one look and returns its last log line.
func (w *world) look(job Job, handler Handler) map[string]any {
	w.t.Helper()
	var out bytes.Buffer
	code, err := Execute(job, handler, w.options(&out))
	if err != nil {
		w.t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	var last map[string]any
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &last); err != nil {
		w.t.Fatal(err)
	}
	if (code == 0) != (last["event"] == "done") {
		w.t.Fatalf("exit code %d with %v", code, last)
	}
	return last
}

func (w *world) step(run *Run, name string) error {
	_, err := Step(run, name, func(context.Context) (string, error) {
		w.done = append(w.done, run.Slot().Format("01-02")+" "+name)
		return name, nil
	})
	return err
}

func (w *world) steps(names ...string) Handler {
	return func(run *Run) (map[string]any, error) {
		for _, name := range names {
			if err := w.step(run, name); err != nil {
				return nil, err
			}
		}
		return map[string]any{"rows": 3}, nil
	}
}

func (w *world) want(done ...string) {
	w.t.Helper()
	if !slices.Equal(w.done, done) {
		w.t.Fatalf("did %q, want %q", w.done, done)
	}
}

func (w *world) states(job Job) string {
	w.t.Helper()
	report, err := Report(w.dir, []Job{job}, w.now, 100)
	if err != nil {
		w.t.Fatal(err)
	}
	var out []string
	for _, r := range slices.Backward(report[0].Recent) {
		out = append(out, strings.TrimSuffix(r.Slot[5:10]+" "+r.State+" "+r.Code, " "))
	}
	return strings.Join(out, ", ")
}

func expect(t *testing.T, what string, got, want any) {
	t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("%s: got %v, want %v", what, got, want)
	}
}

func TestSlotRunsOnceHoweverOftenItIsLookedAt(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:04Z")
	first := w.look(daily, w.steps("a", "b"))
	expect(t, "slot", first["slot"], "2026-12-22T11:35Z")
	expect(t, "rows", first["rows"], 3)
	w.now = at("2026-12-22T12:35:00Z")
	expect(t, "second look", w.look(daily, w.steps("a", "b"))["state"], "nothing_owed")
	w.now = at("2026-12-23T11:34:59Z")
	expect(t, "before the next slot", w.look(daily, w.steps("a", "b"))["state"], "nothing_owed")
	w.now = at("2026-12-23T11:35:00Z")
	w.look(daily, w.steps("a", "b"))
	w.want("12-22 a", "12-22 b", "12-23 a", "12-23 b")
	expect(t, "states", w.states(daily), "12-22 done, 12-23 done")
}

func TestFailedDependencyCostsOneStepAndIsTriedAgain(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	down := true
	upload := func(run *Run) (map[string]any, error) {
		if err := w.step(run, "snapshot"); err != nil {
			return nil, err
		}
		_, err := Step(run, "upload", func(context.Context) (int, error) {
			if down {
				return 0, gojobkit.NewJobError("upload_refused")
			}
			w.done = append(w.done, "uploaded")
			return 1, nil
		})
		return nil, err
	}
	expect(t, "code", w.look(daily, upload)["code"], "upload_refused")
	expect(t, "states", w.states(daily), "12-22 failed upload_refused")
	w.now, down = at("2026-12-22T12:35:00Z"), false
	second := w.look(daily, upload)
	expect(t, "tries", second["tries"], 2)
	expect(t, "reused", second["steps_reused"], 1)
	w.want("12-22 snapshot", "uploaded")
}

func TestNewReleaseMayAddRemoveAndMoveSteps(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	w.look(daily, func(run *Run) (map[string]any, error) {
		return nil, errors.Join(w.step(run, "a"), w.step(run, "b"), errors.New("cut off"))
	})
	w.look(daily, w.steps("new", "b", "c"))
	w.want("12-22 a", "12-22 b", "12-22 new", "12-22 c")
}

func TestCatchUpLatestRunsOnlyTheNewestAndRecordsTheRest(t *testing.T) {
	w := newWorld(t, "2026-12-16T11:35:00Z")
	w.look(daily, w.steps("a"))
	w.now = at("2026-12-21T12:35:00Z") // five days without a start
	w.look(daily, w.steps("a"))
	w.want("12-16 a", "12-21 a")
	expect(t, "states", w.states(daily), "12-16 done, 12-17 missed job_too_late, 12-18 missed job_too_late, "+
		"12-19 missed job_too_late, 12-20 missed job_too_late, 12-21 done")
}

func TestCatchUpEachRunsEverySlotAndOneBadSlotHoldsNoOther(t *testing.T) {
	job := daily
	job.CatchUp, job.GiveUpHours = CatchUpEach, 24*7
	w := newWorld(t, "2026-12-18T11:35:00Z")
	w.look(job, w.steps("a"))
	w.now = at("2026-12-21T12:35:00Z")
	handler := func(run *Run) (map[string]any, error) {
		if run.Slot().Day() == 20 {
			return nil, gojobkit.NewJobError("read_refused")
		}
		return w.steps("a")(run)
	}
	expect(t, "code", w.look(job, handler)["code"], "read_refused")
	w.want("12-18 a", "12-19 a", "12-21 a")
	w.look(job, w.steps("a"))
	w.want("12-18 a", "12-19 a", "12-21 a", "12-20 a")
}

func TestInvalidDeadlineAndPanickingHandler(t *testing.T) {
	invalid := daily
	invalid.TimeoutMinutes = 0
	_, err := invalid.schedule()
	expect(t, "missing timeout", codeOf(err), "job_invalid")

	if os.Getenv("DURABLE_PANIC_TEST") == "" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestInvalidDeadlineAndPanickingHandler$")
		cmd.Env = append(os.Environ(), "DURABLE_PANIC_TEST=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("handler failure: %v\n%s", err, output)
		}
		return
	}
	w := newWorld(t, "2026-12-22T11:35:00Z")
	w.look(daily, func(*Run) (map[string]any, error) { panic("synthetic") })
	expect(t, "failure recorded", w.states(daily), "12-22 failed internal")
}

func TestSlotIsGivenUpWithItsLastFailure(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	refused := func(*Run) (map[string]any, error) { return nil, gojobkit.NewJobError("read_refused") }
	w.look(daily, refused)
	w.now = at("2026-12-22T23:35:00Z")
	expect(t, "look", w.look(daily, refused)["code"], "job_late")
	expect(t, "states", w.states(daily), "12-22 missed read_refused")
	_, told := w.left(daily)
	expect(t, "final state", told.GetRecentRuns()[0].GetState().String(), "STATE_FAILED")
	work, err := os.ReadDir(workDir(w.dir, daily))
	expect(t, "work directory", err, nil)
	expect(t, "files of abandoned slot", len(work), 0)
}

func TestExitCodeSaysWhetherTheJobIsLateNotWhetherOneTryFailed(t *testing.T) {
	w := newWorld(t, "2026-12-21T11:35:00Z")
	refused := func(*Run) (map[string]any, error) { return nil, gojobkit.NewJobError("read_refused") }
	event := func(now string, handler Handler) string {
		w.now = at(now)
		return fmt.Sprint(w.look(daily, handler)["event"])
	}
	expect(t, "the day before", event("2026-12-21T11:35:00Z", w.steps("a")), "done")
	expect(t, "first try", event("2026-12-22T11:35:00Z", refused), "done")
	expect(t, "an hour later", event("2026-12-22T12:35:00Z", refused), "done")
	w.now = at("2026-12-22T14:35:00Z")
	late := w.look(daily, refused)
	expect(t, "late", late["event"], "failed")
	expect(t, "cause", late["code"], "read_refused")
	expect(t, "given up", event("2026-12-23T00:35:00Z", refused), "failed")
	expect(t, "the next slot", event("2026-12-23T11:35:00Z", w.steps("a")), "done")
}

func TestExtraRunIsOneMoreSlot(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	w.look(daily, w.steps("a"))
	w.now = at("2026-12-22T15:02:30Z")
	var out bytes.Buffer
	handlers := map[string]Handler{daily.ID: w.steps("extra")}
	for range 2 { // asked twice within its minute, it runs once
		if code, err := Main([]string{daily.ID, "--now"}, []Job{daily}, handlers, w.options(&out)); code != 0 || err != nil {
			t.Fatalf("exit code %d, %v: %s", code, err, out.String())
		}
	}
	for _, wrong := range [][]string{{}, {"other"}, {daily.ID, "--data-dir"}, {daily.ID, "--now", "x"}} {
		if code, err := Main(wrong, []Job{daily}, handlers, w.options(&out)); code == 0 || err == nil {
			t.Fatalf("%q was taken for a job", wrong)
		}
	}
	w.now = at("2026-12-23T11:35:00Z")
	w.look(daily, w.steps("a"))
	w.want("12-22 a", "12-22 extra", "12-23 a")
	// Whoever asks for a run is told that it failed, which a look that will be repeated does not call a failure.
	w.now = at("2026-12-23T15:02:00Z")
	handlers[daily.ID] = func(*Run) (map[string]any, error) { return nil, gojobkit.NewJobError("internal") }
	if code, _ := Main([]string{daily.ID, "--now"}, []Job{daily}, handlers, w.options(&out)); code == 0 {
		t.Fatal("a failed run on demand was not reported")
	}
	if code, _ := Main([]string{daily.ID}, []Job{daily}, handlers, w.options(&out)); code != 0 {
		t.Fatal("a try that the next look repeats was reported as a failure")
	}
	unlock, err := lockScope(t.Context(), filepath.Join(w.dir, "locks"), daily.scope(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	if code, _ := Main([]string{daily.ID, "--now"}, []Job{daily}, handlers, w.options(&out)); code == 0 {
		t.Fatal("a run on demand that could not start was not reported")
	}
}

func TestChangedInputOwesOneRunWhileBusyAndRetriesItNormally(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	w.look(daily, w.steps("ordinary"))
	unlock, err := lockScope(t.Context(), filepath.Join(w.dir, "locks"), daily.scope(), 0)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	opts := w.options(&out)
	opts.Owe = true
	opts.LockWait = time.Millisecond
	for range 2 {
		w.now = w.now.Add(time.Hour)
		if code, err := Execute(daily, w.steps("blocked"), opts); code != 0 || err != nil {
			t.Fatalf("busy returned %d: %v", code, err)
		}
	}
	unlock()
	expect(t, "busy", w.states(daily), "12-22 done, 12-22 owed")
	if code, _ := Execute(daily, func(*Run) (map[string]any, error) { return nil, gojobkit.NewJobError("internal") }, opts); code != 0 {
		t.Fatal("a retryable failure raised an alarm")
	}
	w.now = w.now.Add(time.Hour)
	for range 2 { // concurrent or repeated looks in the same minute
		if code, err := Execute(daily, w.steps("changed"), opts); code != 0 || err != nil {
			t.Fatalf("changed returned %d: %v", code, err)
		}
		opts.Owe = false // the successful handler wrote the new content version
	}
	w.want("12-22 ordinary", "12-22 changed")
	expect(t, "one retry", w.states(daily), "12-22 done, 12-22 done")
}

func TestChangedInputDoesNotReplaceAStoppedOrScheduledSlot(t *testing.T) {
	log := testLog(t)
	start := at("2026-12-22T11:35:00Z")
	due, err := log.owed(daily, start)
	if err != nil || len(due) != 1 {
		t.Fatalf("start: %v %v", due, err)
	}
	if err := log.start(&due[0], start); err != nil {
		t.Fatal(err)
	}
	if err := log.ask(daily, start.Add(time.Hour), true); err != nil {
		t.Fatal(err)
	}
	open, err := log.owed(daily, start.Add(time.Hour))
	if err != nil || len(open) != 1 || open[0].Slot != due[0].Slot || open[0].State != StateRunning {
		t.Fatalf("stopped work replaced: %v %v", open, err)
	}
	if err := log.finish(due[0], StateDone, "", nil, start.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	next := start.Add(25 * time.Hour)
	if err := log.ask(daily, next, true); err != nil {
		t.Fatal(err)
	}
	open, err = log.owed(daily, next)
	if err != nil || len(open) != 1 || open[0].Slot != slotKey(start.Add(24*time.Hour)) {
		t.Fatalf("scheduled work replaced: %v %v", open, err)
	}
}

func TestAskedRunThatFoundAnotherAtWorkIsMadeUpByTheNextLook(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	w.look(daily, w.steps("a"))
	unlock, err := lockScope(t.Context(), filepath.Join(w.dir, "locks"), daily.scope(), 0)
	if err != nil {
		t.Fatal(err)
	}
	w.now = at("2026-12-22T15:02:00Z")
	var out bytes.Buffer
	asked := w.options(&out)
	asked.Extra = true
	if code, _ := Execute(daily, w.steps("extra"), asked); code == 0 || !strings.Contains(out.String(), "job_busy") {
		t.Fatalf("exit code %d: %s", code, out.String())
	}
	unlock()
	for range 2 {
		w.now = w.now.Add(time.Hour)
		w.look(daily, w.steps("extra"))
	}
	w.want("12-22 a", "12-22 extra")
}

func TestAskedRunLeavesTheSlotsBeforeItOnRecord(t *testing.T) {
	for catchUp, want := range map[string]struct {
		done   []string
		states string
	}{
		CatchUpEach: {
			[]string{"12-18 a", "12-19 a", "12-20 a", "12-21 a", "12-21 a"},
			"12-18 done, 12-19 done, 12-20 done, 12-21 done, 12-21 done",
		},
		CatchUpLatest: {
			[]string{"12-18 a", "12-21 a"},
			"12-18 done, 12-19 missed job_superseded, 12-20 missed job_superseded, 12-21 missed job_superseded, 12-21 done",
		},
	} {
		w := newWorld(t, "2026-12-18T12:00:00Z")
		job := daily
		job.CatchUp, job.GiveUpHours = catchUp, 24*7
		var out bytes.Buffer
		asked := w.options(&out)
		asked.Extra = true
		for _, now := range []string{"2026-12-18T12:00:00Z", "2026-12-21T12:00:00Z"} { // a new job owes no past
			w.now = at(now)
			if code, err := Execute(job, w.steps("a"), asked); code != 0 || err != nil {
				t.Fatalf("exit code %d, %v: %s", code, err, out.String())
			}
		}
		w.want(want.done...)
		expect(t, catchUp, w.states(job), want.states)
	}
}

func TestFirstLookOwesNoPast(t *testing.T) {
	w := newWorld(t, "2026-12-22T05:00:00Z")
	expect(t, "look", w.look(daily, w.steps("a"))["state"], "nothing_owed")
	expect(t, "states", w.states(daily), "12-21 missed job_first_seen")
}

func TestRunThatHangsEndsAtItsTimeoutAndRecordsNothingMore(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	log, err := openLog(w.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer log.db.Close()
	due, err := log.owed(daily, w.now)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	run := &Run{ctx: ctx, log: log, record: due[0], dir: t.TempDir(), named: map[string]bool{}}
	release, late := make(chan struct{}), make(chan error, 1)
	_, hung, err := call(run, func(run *Run) (map[string]any, error) {
		_, err := Step(run, "stuck", func(context.Context) (int, error) { <-release; return 1, nil })
		late <- err
		return nil, err
	}, 20*time.Millisecond)
	expect(t, "hung", hung, true)
	expect(t, "code", codeOf(err), "job_timeout")
	close(release)
	expect(t, "late step", codeOf(<-late), "job_timeout")
	_, known, err := log.step(due[0], "stuck")
	expect(t, "recorded", known, false)
	expect(t, "error", err, nil)

	// Whoever stops in time makes way for the next slot. A run that goes on would go on beside it, so the look ends.
	noTime := daily
	noTime.TimeoutMinutes = 0
	for hangs, handler := range map[bool]Handler{
		false: func(run *Run) (map[string]any, error) { <-run.Context().Done(); return nil, run.Context().Err() },
		true:  func(*Run) (map[string]any, error) { time.Sleep(time.Second); return nil, nil },
	} {
		slots := slotRunner{job: noTime, log: log, handler: handler, opts: w.options(nil)}
		fields, over, err := slots.run(t.Context(), due[0])
		expect(t, "the look ends", over, hangs)
		expect(t, "code", fields["code"], "job_timeout")
		expect(t, "error", err, nil)
	}
}

func TestAroundGivesEveryTryItsContext(t *testing.T) {
	type key struct{}
	w := newWorld(t, "2026-12-22T11:40:00Z")
	options := w.options(new(bytes.Buffer))
	var said []string
	options.Around = func(ctx context.Context, job string, slot time.Time, try func(context.Context) error) error {
		if ends, _ := ctx.Deadline(); time.Until(ends) <= 0 || time.Until(ends) > daily.timeout() {
			t.Errorf("a try of a job of %v ends at %v", daily.timeout(), ends)
		}
		err := try(context.WithValue(ctx, key{}, job+" "+slotKey(slot)))
		said = append(said, fmt.Sprint(err))
		return err
	}
	tries := 0
	handler := func(run *Run) (map[string]any, error) {
		tries++
		_, err := Step(run, "one", func(ctx context.Context) (string, error) {
			said = append(said, fmt.Sprint(ctx.Value(key{})))
			return "", nil
		})
		if tries == 1 {
			err = StartOver()
		}
		return map[string]any{"rows": tries}, err
	}
	options.Extra = true
	if code, err := Execute(daily, handler, options); code != 0 || err != nil {
		t.Fatal(code, err)
	}
	want := []string{"daily 2026-12-22T11:40Z", "start over", "daily 2026-12-22T11:40Z", "<nil>"}
	if !slices.Equal(said, want) {
		t.Errorf("got %q, want %q", said, want)
	}
}

func TestStartOverForgetsStepsAndFilesOnce(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	fail := true
	handler := func(run *Run) (map[string]any, error) {
		file := filepath.Join(run.Dir(), "snapshot")
		if _, err := Step(run, "snapshot", func(context.Context) (bool, error) {
			w.done = append(w.done, "snapshot")
			return true, os.WriteFile(file, []byte("x"), 0o600)
		}); err != nil {
			return nil, err
		}
		if _, err := os.Stat(file); err != nil {
			return nil, StartOver()
		}
		if fail {
			return nil, gojobkit.NewJobError("read_refused")
		}
		return nil, nil
	}
	w.look(daily, handler)
	work, _ := filepath.Glob(filepath.Join(w.dir, "work", "daily", "*"))
	expect(t, "work directories", len(work), 1)
	if err := os.RemoveAll(work[0]); err != nil {
		t.Fatal(err)
	}
	fail = false
	expect(t, "look", w.look(daily, handler)["state"], "done")
	w.want("snapshot", "snapshot")
	work, _ = filepath.Glob(filepath.Join(w.dir, "work", "daily", "*"))
	expect(t, "work directories", len(work), 0)

	w.now = at("2026-12-23T11:35:00Z")
	attempts := 0
	always := func(run *Run) (map[string]any, error) {
		attempts++
		scratch := filepath.Join(run.Dir(), "scratch")
		if _, err := os.Stat(scratch); !os.IsNotExist(err) {
			t.Errorf("leftover after restart: %v", err)
		}
		if err := os.WriteFile(scratch, []byte("part"), 0o600); err != nil {
			return nil, err
		}
		return nil, StartOver()
	}
	expect(t, "code", w.look(daily, always)["code"], "job_starts_over_twice")
	expect(t, "tries in one look", attempts, 2)
}

func TestForgottenRunStartsOver(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	stuck := func(run *Run) (map[string]any, error) {
		if err := w.step(run, "a"); err != nil {
			return nil, err
		}
		return Step(run, "b", func(context.Context) (map[string]any, error) {
			return nil, gojobkit.NewJobError("read_refused")
		})
	}
	expect(t, "failed step", w.look(daily, stuck)["step"], "b")
	if err := ForgetUnfinished(w.dir); err != nil {
		t.Fatal(err)
	}
	expect(t, "look", w.look(daily, w.steps("a", "b"))["state"], "done")
	w.want("12-22 a", "12-22 a", "12-22 b")
}

func TestStepNamesAreCheckedAndUsedOnce(t *testing.T) {
	w := newWorld(t, "2026-12-22T11:35:00Z")
	expect(t, "twice", w.look(daily, w.steps("a", "a"))["code"], "step_name_invalid")
	expect(t, "shape", w.look(daily, w.steps("Not A Name"))["code"], "step_name_invalid")
}

func TestReportSaysLateFromTheClockAlone(t *testing.T) {
	w := newWorld(t, "2026-12-22T14:04:00Z")
	late := func() bool {
		report, err := Report(w.dir, []Job{daily}, w.now, 5)
		if err != nil {
			t.Fatal(err)
		}
		return report[0].Late
	}
	expect(t, "a job that never started", late(), true)
	w.look(daily, w.steps("a"))
	expect(t, "done", late(), false)
	w.now = at("2026-12-23T14:04:00Z") // two and a half hours, less a minute
	expect(t, "not yet late", late(), false)
	w.now = at("2026-12-23T14:06:00Z")
	expect(t, "late", late(), true)
}

func TestScheduleIsReadInItsTimeZone(t *testing.T) {
	job := daily
	job.Schedule, job.TimeZone = "0 6 * * *", "America/Los_Angeles"
	schedule, err := job.schedule()
	if err != nil {
		t.Fatal(err)
	}
	found := slotsAfter(schedule, at("2027-03-12T20:00:00Z"), at("2027-03-15T20:00:00Z"))
	keys := make([]string, len(found))
	for i, slot := range found {
		keys[i] = slotKey(slot)
	}
	// The clocks change on 2027-03-14.
	expect(t, "slots", keys, []string{"2027-03-13T14:00Z", "2027-03-14T13:00Z", "2027-03-15T13:00Z"})
}

// The rest runs real processes: the child is this test binary (TestMain).

const childDir = "DURABLE_TEST_DIR"

func TestMain(m *testing.M) {
	if dir := os.Getenv(childDir); dir != "" {
		os.Exit(child(dir))
	}
	os.Exit(m.Run())
}

func child(dir string) int {
	killAt, _ := strconv.Atoi(os.Getenv("KILL_AT"))
	pause, _ := time.ParseDuration(os.Getenv("PAUSE"))
	outside, err := os.OpenFile(filepath.Join(dir, "outside"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return 2
	}
	code, err := Execute(daily, func(run *Run) (map[string]any, error) {
		for i := 1; i <= 5; i++ {
			if _, err := Step(run, fmt.Sprintf("chunk/%d", i), func(ctx context.Context) (int, error) {
				fmt.Fprintf(outside, "%d ", i)
				if i == killAt {
					_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
					select {}
				}
				select {
				case <-ctx.Done():
					return 0, ctx.Err()
				case <-time.After(pause):
					return i, nil
				}
			}); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}, Options{Dir: dir, LockWait: 50 * time.Millisecond, Now: func() time.Time { return at("2026-12-22T11:35:00Z") }})
	if err != nil {
		return 2
	}
	return code
}

func startChild(t *testing.T, dir string, env ...string) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()
	cmd := exec.Command(os.Args[0])
	cmd.Env = append(append(os.Environ(), childDir+"="+dir), env...)
	out := &bytes.Buffer{}
	cmd.Stdout = out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	return cmd, out
}

func outside(t *testing.T, dir string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, "outside"))
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(string(raw))
}

func TestKilledProcessCostsOnlyTheStepUnderWay(t *testing.T) {
	dir := t.TempDir()
	cmd, _ := startChild(t, dir, "KILL_AT=3")
	if err := cmd.Wait(); err == nil {
		t.Fatal("the child was not killed")
	}
	cmd, out := startChild(t, dir)
	if err := cmd.Wait(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	expect(t, "work outside", outside(t, dir), "1 2 3 3 4 5")
}

func TestTwoProcessesNeverRunTheSameJob(t *testing.T) {
	dir := t.TempDir()
	first, _ := startChild(t, dir, "PAUSE=100ms")
	waitFor(t, dir, "1")
	second, out := startChild(t, dir, "PAUSE=100ms")
	if err := errors.Join(second.Wait(), first.Wait()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), `"state":"busy"`) {
		t.Fatalf("the second process said %s", out)
	}
	expect(t, "work outside", outside(t, dir), "1 2 3 4 5")
}

func TestJobsThatNameTheSameThingNeverOverlap(t *testing.T) {
	w := newWorld(t, "2026-12-21T11:35:00Z")
	backup, clean, other := daily, daily, daily
	backup.ID, backup.Exclusive = "backup", "store"
	clean.ID, clean.Exclusive = "clean", "store"
	other.ID = "other"
	for _, job := range []Job{backup, clean, other} {
		w.look(job, w.steps())
	}
	w.now = at("2026-12-22T11:35:00Z")
	var beside []any
	w.look(backup, func(run *Run) (map[string]any, error) {
		for _, job := range []Job{clean, other} {
			beside = append(beside, w.look(job, w.steps(job.ID))["state"])
		}
		return nil, w.step(run, "backup")
	})
	expect(t, "beside the backup", beside, []any{stateBusy, StateDone})
	w.look(clean, w.steps("clean"))
	w.want("12-22 other", "12-22 backup", "12-22 clean")
}

func TestStoppedByAReleaseIsNoFailureAndIsResumed(t *testing.T) {
	dir := t.TempDir()
	cmd, out := startChild(t, dir, "PAUSE=60ms")
	waitFor(t, dir, "1 2")
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil || !strings.Contains(out.String(), `"state":"stopped"`) {
		t.Fatalf("stopped with %v: %s", err, out)
	}
	report, err := Report(dir, []Job{daily}, at("2026-12-22T11:36:00Z"), 1)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, "state", report[0].Recent[0].State, StateRunning)
	cmd, out = startChild(t, dir)
	if err := cmd.Wait(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if done := outside(t, dir); !strings.HasPrefix(done, "1 2 ") || strings.Count(done, "1") != 1 {
		t.Fatalf("work outside: %s", done)
	}
}

func TestAskedRunThatWasStoppedSaysSo(t *testing.T) {
	w := newWorld(t, "2026-12-22T15:02:00Z")
	var out bytes.Buffer
	asked := w.options(&out)
	asked.Extra = true
	code, err := Execute(daily, func(run *Run) (map[string]any, error) {
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			return nil, err
		}
		<-run.Context().Done()
		return nil, run.Context().Err()
	}, asked)
	if code == 0 || err != nil || !strings.Contains(out.String(), `"code":"deadline"`) {
		t.Fatalf("exit code %d, %v: %s", code, err, out.String())
	}
	expect(t, "states", w.states(daily), "12-22 running")
	w.look(daily, w.steps("a"))
	w.want("12-22 a")
}

func TestAskedRunThatWasStoppedBeforeItsOwnSlotSaysSo(t *testing.T) {
	job := daily
	job.CatchUp, job.GiveUpHours = CatchUpEach, 24*7
	w := newWorld(t, "2026-12-20T11:35:00Z")
	w.look(job, w.steps("a"))
	w.now = at("2026-12-21T15:02:00Z")
	var out bytes.Buffer
	asked := w.options(&out)
	asked.Extra = true
	code, err := Execute(job, func(run *Run) (map[string]any, error) { // the slot before it is done as the stop comes
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			return nil, err
		}
		<-run.Context().Done()
		return nil, nil
	}, asked)
	if code == 0 || err != nil || !strings.Contains(out.String(), `"code":"deadline"`) {
		t.Fatalf("exit code %d, %v: %s", code, err, out.String())
	}
	expect(t, "states", w.states(job), "12-20 done, 12-21 done, 12-21 owed")
}

func TestAReleaseStartsNoOtherSlot(t *testing.T) {
	job := daily
	job.CatchUp, job.GiveUpHours = CatchUpEach, 24*7
	w := newWorld(t, "2026-12-20T11:35:00Z")
	w.look(job, w.steps("a"))
	w.now = at("2026-12-22T11:35:00Z")
	w.look(job, func(run *Run) (map[string]any, error) {
		w.done = append(w.done, "started")
		if err := syscall.Kill(os.Getpid(), syscall.SIGTERM); err != nil {
			return nil, err
		}
		<-run.Context().Done()
		return nil, run.Context().Err()
	})
	expect(t, "states", w.states(job), "12-20 done, 12-21 running, 12-22 owed")
	w.look(job, w.steps("a"))
	w.want("12-20 a", "started", "12-21 a", "12-22 a")
}

func waitFor(t *testing.T, dir, prefix string) {
	t.Helper()
	for range 200 {
		if raw, _ := os.ReadFile(filepath.Join(dir, "outside")); strings.HasPrefix(string(raw), prefix+" ") {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the child did not get that far")
}
