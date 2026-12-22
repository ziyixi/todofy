package durable

import (
	"errors"
	"fmt"
	"slices"
)

// Main is a service's `job` command, which a CronJob starts more often than the job is due: `<id>` is one look at the
// job, and `<id> --now` also owes a run at this minute. The job's record then lies where the cluster keeps what a
// container left (record.go). The caller exits with the code at once (Execute).
func Main(args []string, jobs []Job, handlers map[string]Handler, opts Options) (int, error) {
	if len(args) == 0 || len(args) > 2 || (len(args) == 2 && args[1] != "--now") {
		return 1, errors.New("usage: job <id> [--now]")
	}
	at := slices.IndexFunc(jobs, func(job Job) bool { return job.ID == args[0] })
	if at < 0 || handlers[args[0]] == nil {
		return 1, fmt.Errorf("unknown job: %s", args[0])
	}
	opts.Extra = len(args) == 2
	code, err := Execute(jobs[at], handlers[args[0]], opts)
	leaveRecord(terminationLog, jobs[at], opts)
	return code, err
}
