package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/observer"
	"github.com/ziyixi/todofy/platform/go/systemd"
)

// terminationLog is what Kubernetes keeps of a finished container (the CronJob's terminationMessagePath): it is where to
// look when no report arrives. It holds fixed words only.
const (
	terminationLog = "/dev/termination-log"
	maxTermination = 1024
)

type termination struct {
	Version  int               `json:"version"`
	Code     string            `json:"code"`
	Units    []systemd.Reading `json:"units,omitempty"`
	Snapshot systemd.ReadCode  `json:"snapshot,omitempty"`
}

func (t termination) write() {
	t.Version = 1
	raw, err := json.Marshal(t)
	if err != nil || len(raw) > maxTermination {
		raw = []byte(`{"version":1,"code":"DIAGNOSTIC_TOO_LARGE"}`)
	}
	// Outside a Pod there is no such file, and none is made.
	if file, err := os.OpenFile(terminationLog, os.O_WRONLY|os.O_TRUNC, 0); err == nil {
		_, _ = file.Write(raw)
		_ = file.Close()
	}
}

// report writes how a command ended. An error's own text is never written: it could quote an answer.
func report(event, ended string, err error) error {
	fields := map[string]any{"status": ended}
	if errors.Is(err, systemd.ErrUnsafe) {
		fields["code"] = "UNSAFE_SYSTEM_BUS_AUTHORIZATION"
	}
	if written := gojobkit.Emit(os.Stdout, event, fields); err == nil {
		return written
	}
	return errors.New(ended)
}

// observe sends one report to Fleet.
func observe([]string) error {
	defer record()()
	var snapshot systemd.ReadCode
	err := tracing.Step(context.Background(), "observer.report", nil, func(ctx context.Context) (err error) {
		snapshot, err = observer.Run(ctx)
		return err
	})
	if err != nil {
		termination{Code: "OBSERVER_FAILED", Snapshot: snapshot}.write()
		return report("fleet_observer", "failed", err)
	}
	termination{Code: "OBSERVER_ACCEPTED", Snapshot: snapshot}.write()
	return report("fleet_observer", "accepted", nil)
}

// probeSystemd asks the host's service manager, in a container of its own that holds nothing else.
func probeSystemd([]string) error {
	expected, err := systemd.Expected(os.Getenv("FLEET_EXPECTED_DAEMONS"))
	var readings []systemd.Reading
	if err == nil {
		readings, err = systemd.Observe(context.Background(), systemd.BusSocket, systemd.SnapshotFile, expected, time.Now())
	}
	if err != nil {
		termination{Code: "SYSTEMD_FAILED", Units: readings}.write()
		return report("systemd_observer", "failed", err)
	}
	termination{Code: "SYSTEMD_COMPLETE", Units: readings}.write()
	return report("systemd_observer", "complete", nil)
}
