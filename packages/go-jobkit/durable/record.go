package durable

import (
	"os"
	"slices"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	jobsv1 "github.com/ziyixi/todofy/proto/common/jobs/v1"
	operationsv1 "github.com/ziyixi/todofy/proto/common/operations/v1"
	"github.com/ziyixi/todofy/proto/go/wirejson"
)

const (
	// terminationLog is what Kubernetes keeps of a finished container, at most 4096 bytes. The platform's observer reads
	// it there, so a job's record reaches Home without a call, a volume or a credential.
	terminationLog = "/dev/termination-log"
	// recentSlots is what common.jobs.v1.Job.recent_runs holds; that many fit the termination log.
	recentSlots = 8
)

var operationStates = map[string]operationsv1.Operation_State{
	StateOwed:    operationsv1.Operation_STATE_QUEUED,
	StateRunning: operationsv1.Operation_STATE_RUNNING,
	StateFailed:  operationsv1.Operation_STATE_RUNNING, // another try follows until the slot is given up
	StateDone:    operationsv1.Operation_STATE_SUCCEEDED,
	StateMissed:  operationsv1.Operation_STATE_FAILED,
}

// leaveRecord writes the job's record where the cluster keeps it. Outside Kubernetes there is no such file, and a record
// that cannot be written costs the page a look, never the job its result.
func leaveRecord(path string, job Job, opts Options) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		return
	}
	defer func() { _ = file.Close() }()
	now := time.Now
	if opts.Now != nil {
		now = opts.Now
	}
	statuses, err := Report(opts.Dir, []Job{job}, now(), recentSlots)
	if err != nil {
		return
	}
	record, err := message(job, statuses[0], now())
	if err != nil {
		return
	}
	if raw, err := wirejson.Marshal(record, wirejson.WriteOptions{}); err == nil {
		_, _ = file.Write(raw)
	}
}

// message is the job as every service tells it (common.jobs.v1); packages/worker-jobs writes the same for a Worker. The
// cluster keeps 4 KiB of it, so what the declaration says already (each run's kind and its end) and what a run counted
// are left out.
func message(job Job, status Status, now time.Time) (*jobsv1.Job, error) {
	schedule, err := job.schedule()
	if err != nil {
		return nil, err
	}
	told := &jobsv1.Job{Name: "jobs/" + job.ID, Late: status.Late}
	if next := schedule.Next(now); !next.IsZero() {
		told.NextRunTime = timestamppb.New(next)
	}
	if status.Expected != "" {
		expected, err := slotTime(status.Expected)
		if err != nil {
			return nil, err
		}
		told.ExpectedRunTime = timestamppb.New(expected)
	}
	for _, slot := range status.Recent {
		run, err := operation(job, slot)
		if err != nil {
			return nil, err
		}
		told.RecentRuns = append(told.RecentRuns, run)
	}
	return told, nil
}

func operation(job Job, slot Record) (*operationsv1.Operation, error) {
	at, err := slotTime(slot.Slot)
	if err != nil {
		return nil, err
	}
	closed := slices.Contains([]string{StateDone, StateMissed}, slot.State)
	run := &operationsv1.Operation{
		Name:         "operations/" + job.ID + "-" + at.UTC().Format("20060102t1504"),
		State:        operationStates[slot.State],
		CreateTime:   timestamppb.New(at),
		StartTime:    milliseconds(slot.StartedMs),
		AttemptCount: int32(slot.Tries),
	}
	if closed {
		run.EndTime = milliseconds(slot.FinishedMs)
	}
	if slot.Code != "" {
		run.Error = &operationsv1.OperationError{Reason: slot.Code, Retryable: !closed}
	}
	return run, nil
}

// milliseconds is a time of the log; it writes 0 for one that did not come yet.
func milliseconds(at int64) *timestamppb.Timestamp {
	if at == 0 {
		return nil
	}
	return timestamppb.New(time.UnixMilli(at))
}
