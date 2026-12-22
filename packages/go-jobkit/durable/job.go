// Package durable runs a scheduled job so that a crash, a release or a refused request costs at most the step under way.
//
// A job's schedule says which slots exist ("2026-12-22T11:35Z"). The process is started more often than that (hourly),
// and each start is one look: what is owed is run, resumed or given up, and nothing else happens. The code only writes
// steps; which slot runs, what is already done, who may run, how long it may take and what is recorded are decided here.
package durable

import (
	"errors"
	"time"
	_ "time/tzdata" // the images carry no time zones

	"github.com/robfig/cron/v3"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	// CatchUpLatest runs only the newest slot: a backup of today covers yesterday's.
	CatchUpLatest = "latest"
	// CatchUpEach runs every slot that was not done, oldest first: each day is its own work.
	CatchUpEach = "each"

	slotLayout = "2006-01-02T15:04Z"
	// lateAfter is how long after its time (and one full run) a slot that is not done counts as late: two looks.
	lateAfter = 2 * time.Hour
	keptSlots = 100
)

func init() {
	if err := gojobkit.DeclareCodes(map[string]string{
		"job_busy":              "a run on demand could not start: another run has what it must have to itself",
		"job_invalid":           "a job's declaration cannot be read",
		"job_late":              "a slot was not done in time, and no try of this look says why",
		"job_log_unavailable":   "the job log could not be read or written",
		"job_timeout":           "one run of the job took longer than its declaration allows",
		"job_too_late":          "a slot was not done before its job gives up on it",
		codeFirstSeen:           "the slot was already past when its job was first started",
		"job_superseded":        "a newer slot took the place of one that was not done",
		"job_starts_over_twice": "a run asked to start over again right after it had",
		"step_name_invalid":     "a step's name is not one, or was used twice in one run",
		"step_result_too_large": "a step's result is over 1 MiB",
	}); err != nil {
		panic(err)
	}
}

// Job is one [[jobs]] declaration of an app.toml.
type Job struct {
	ID string
	// Schedule is a five-field cron expression, read in TimeZone.
	Schedule string
	TimeZone string
	CatchUp  string
	// TimeoutMinutes ends one run; GiveUpHours after its time a slot is not tried again.
	TimeoutMinutes int
	GiveUpHours    int
	// Exclusive names what the job must have to itself: jobs of one service that name the same thing never overlap.
	Exclusive string
}

func (j Job) schedule() (cron.Schedule, error) {
	schedule, err := cron.ParseStandard("CRON_TZ=" + j.TimeZone + " " + j.Schedule)
	if err != nil || j.ID == "" || j.TimeoutMinutes <= 0 || j.GiveUpHours <= 0 ||
		(j.CatchUp != CatchUpLatest && j.CatchUp != CatchUpEach) {
		return nil, gojobkit.NewJobError("job_invalid")
	}
	return schedule, nil
}

func (j Job) timeout() time.Duration { return time.Duration(j.TimeoutMinutes) * time.Minute }

func (j Job) scope() string {
	if j.Exclusive != "" {
		return j.Exclusive
	}
	return j.ID
}

// slotsAfter lists the scheduled times in (after, now], oldest first and at most the newest keptSlots of them.
func slotsAfter(schedule cron.Schedule, after, now time.Time) []time.Time {
	var out []time.Time
	for at := schedule.Next(after); !at.IsZero() && !at.After(now); at = schedule.Next(at) {
		if len(out) == keptSlots {
			out = out[1:]
		}
		out = append(out, at.UTC())
	}
	return out
}

// newestSlot is the last scheduled time up to now; false when there is none in the last year.
func newestSlot(schedule cron.Schedule, now time.Time) (time.Time, bool) {
	const day = 24 * time.Hour
	for _, window := range []time.Duration{time.Hour, day, 8 * day, 32 * day, 367 * day} {
		if found := slotsAfter(schedule, now.Add(-window), now); len(found) > 0 {
			return found[len(found)-1], true
		}
	}
	return time.Time{}, false
}

func slotKey(at time.Time) string { return at.UTC().Format(slotLayout) }

func slotTime(key string) (time.Time, error) {
	at, err := time.Parse(slotLayout, key)
	if err != nil {
		return time.Time{}, errors.Join(gojobkit.NewJobError("job_log_unavailable"), err)
	}
	return at, nil
}
