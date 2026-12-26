package durable

import (
	"context"
	"testing"
	"time"
)

func testLog(t *testing.T) *jobLog {
	t.Helper()
	log, err := openLog(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = log.db.Close() })
	return log
}

func TestStepResultsBelongToOneJobAndSlot(t *testing.T) {
	log := testLog(t)
	var syncMode int
	if err := log.db.QueryRow("PRAGMA synchronous").Scan(&syncMode); err != nil || syncMode != 2 {
		t.Fatalf("want FULL durability, got %d (%v)", syncMode, err)
	}
	now := at("2026-12-22T11:35:00Z")
	other := daily
	other.ID = "other"
	expect(t, "other owed", log.owe(other, now), nil)
	expect(t, "daily owed", log.owe(daily, now), nil)
	due, err := log.owed(daily, now)
	expect(t, "open slots", err, nil)
	expect(t, "due jobs", len(due), 1)
	expect(t, "due job", due[0].Job, daily.ID)
	pending, err := log.records("job = ?", other.ID)
	expect(t, "other record", err, nil)
	expect(t, "other state", pending[0].State, StateOwed)

	row := due[0]
	expect(t, "record", log.recordStep(row, "part", "saved"), nil)
	for _, different := range []Record{pending[0], {Job: daily.ID, Slot: slotKey(now.AddDate(0, 0, 1))}} {
		_, found, err := log.step(different, "part")
		expect(t, "lookup", err, nil)
		expect(t, "different step", found, false)
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	run := &Run{ctx: ctx, log: log, record: row, named: map[string]bool{}}
	_, err = Step(run, "next", func(context.Context) (string, error) {
		t.Error("started work after cancellation")
		return "", nil
	})
	expect(t, "cancelled step", err, context.Canceled)

	expect(t, "close", log.finish(row, StateDone, "", nil, now), nil)
	_, found, err := log.step(row, "part")
	expect(t, "lookup after close", err, nil)
	expect(t, "closed step", found, false)
}

func TestOnlyTheOldestClosedSlotsOfThisJobArePruned(t *testing.T) {
	log := testLog(t)
	start := at("2026-12-22T11:35:00Z")
	other := daily
	other.ID = "other"
	closeSlot := func(job Job, when time.Time) {
		t.Helper()
		expect(t, "owe", log.owe(job, when), nil)
		expect(t, "close", log.finish(Record{Job: job.ID, Slot: slotKey(when)}, StateDone, "", nil, when), nil)
	}
	closeSlot(other, start.AddDate(0, 0, -1))
	for i := range keptSlots + 1 {
		closeSlot(daily, start.AddDate(0, 0, i))
	}
	rows, err := log.records("job = ? ORDER BY slot", daily.ID)
	expect(t, "read", err, nil)
	expect(t, "kept", len(rows), keptSlots)
	expect(t, "first", rows[0].Slot, slotKey(start.AddDate(0, 0, 1)))
	expect(t, "last", rows[len(rows)-1].Slot, slotKey(start.AddDate(0, 0, keptSlots)))
	remaining, err := log.records("job = ?", other.ID)
	expect(t, "read other job", err, nil)
	expect(t, "unrelated slot", len(remaining), 1)
}
