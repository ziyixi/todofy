package durable

import "time"

// Status is one job as monitoring reads it.
type Status struct {
	Job string `json:"job"`
	// Expected is the newest slot that should be done by now; Late says that it is not. Both come from the clock and the
	// schedule, so a job that never started is late too.
	Expected string   `json:"expected"`
	Late     bool     `json:"late"`
	Recent   []Record `json:"recent"`
}

// Report reads a service's job log: each job's newest slots, and whether it did what it should have by now.
func Report(dir string, jobs []Job, now time.Time, recent int) ([]Status, error) {
	log, err := openLog(dir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = log.db.Close() }()
	out := make([]Status, 0, len(jobs))
	for _, job := range jobs {
		status := Status{Job: job.ID}
		status.Recent, err = log.records("job = ? ORDER BY slot DESC LIMIT ?", job.ID, recent)
		if err != nil {
			return nil, err
		}
		status.Expected, status.Late, err = log.late(job, now)
		if err != nil {
			return nil, err
		}
		out = append(out, status)
	}
	return out, nil
}

// late says which slot should be done by now, and whether it is not, by the clock and the schedule alone. A job with no
// slot at all never started; one whose first slot came after the expected one is only new.
func (l *jobLog) late(job Job, now time.Time) (string, bool, error) {
	schedule, err := job.schedule()
	if err != nil {
		return "", false, err
	}
	at, ok := newestSlot(schedule, now.Add(-lateAfter-job.timeout()))
	if !ok {
		return "", false, nil
	}
	expected := slotKey(at)
	var known, older, done int
	err = l.db.QueryRow("SELECT COUNT(*), COUNT(*) FILTER (WHERE slot <= ?1), "+
		"COUNT(*) FILTER (WHERE slot >= ?1 AND (state = ?2 OR code = ?3)) FROM job_slots WHERE job = ?4",
		expected, StateDone, codeFirstSeen, job.ID).Scan(&known, &older, &done)
	return expected, done == 0 && (known == 0 || older > 0), logError(err)
}
