package durable

import (
	"encoding/json"
	"os"
	"testing"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

// slotCases are the rules that this package shares with packages/worker-jobs.
type slotCases struct {
	Clock []struct {
		Name     string
		Schedule string
		TimeZone string `json:"time_zone"`
		Now      string
		Newest   string
		Next     string
	}
	Looks []struct {
		Name        string
		CatchUp     string `json:"catch_up"`
		GiveUpHours int    `json:"give_up_hours"`
		Looks       []struct {
			Now   string
			Work  string
			Slots [][]any
			Late  bool
		}
	}
}

func readSlotCases(t *testing.T) slotCases {
	t.Helper()
	raw, err := os.ReadFile("testdata/slots.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases slotCases
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

func minute(t *testing.T, key string) string {
	t.Helper()
	if _, err := slotTime(key); err != nil {
		t.Fatal(err)
	}
	return key[:len(key)-1] + ":00Z"
}

func TestClockFollowsTheSharedCases(t *testing.T) {
	for _, test := range readSlotCases(t).Clock {
		job := daily
		job.Schedule, job.TimeZone = test.Schedule, test.TimeZone
		schedule, err := job.schedule()
		if err != nil {
			t.Fatal(err)
		}
		now := at(minute(t, test.Now))
		newest, _ := newestSlot(schedule, now)
		expect(t, test.Name+", newest", slotKey(newest), test.Newest)
		expect(t, test.Name+", next", slotKey(schedule.Next(now)), test.Next)
	}
}

func TestLooksFollowTheSharedCases(t *testing.T) {
	for _, test := range readSlotCases(t).Looks {
		w := newWorld(t, "2026-12-01T00:00:00Z")
		job := daily
		job.CatchUp, job.GiveUpHours = test.CatchUp, test.GiveUpHours
		for _, step := range test.Looks {
			w.now = at(minute(t, step.Now))
			w.look(job, func(*Run) (map[string]any, error) {
				if step.Work == "unwanted" {
					t.Errorf("%s: the job ran at %s", test.Name, step.Now)
				}
				if step.Work != "done" {
					return nil, gojobkit.NewJobError(step.Work)
				}
				return nil, nil
			})
			report, err := Report(w.dir, []Job{job}, w.now, 100)
			if err != nil {
				t.Fatal(err)
			}
			var slots [][]any
			for _, record := range report[0].Recent {
				slots = append([][]any{{record.Slot, record.State, record.Code, record.Tries}}, slots...)
			}
			expect(t, test.Name+" at "+step.Now, slots, step.Slots)
			expect(t, test.Name+" at "+step.Now+", late", report[0].Late, step.Late)
		}
	}
}
