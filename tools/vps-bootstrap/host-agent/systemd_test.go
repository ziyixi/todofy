package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	sddbus "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func TestDialSystemdUnavailable(t *testing.T) {
	dir, err := os.MkdirTemp("", "sd") // short: a socket path has a length limit
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, socket := range []string{filepath.Join(dir, "missing"), "relative/socket", "/run/sd;rm"} {
		systemd, err := DialSystemd(ctx, socket)
		if got := errorCode(err); got.Code != CodeArmSystemd || systemd != nil {
			t.Errorf("%s: %+v, %v", filepath.Base(socket), got, systemd)
		}
	}
}

// fakeSystemdConn is systemdConn: it records the calls and sends each started job the next result, then rest's.
type fakeSystemdConn struct {
	calls   []string
	results []string
	rest    string // every job's result once results is spent; "" sends none
	fail    string // the method that fails
	state   any
	closed  bool
}

var errFakeSystemd = errors.New("fake connection failure")

func (c *fakeSystemdConn) call(name string) error {
	c.calls = append(c.calls, name)
	if c.fail == name {
		return errFakeSystemd
	}
	return nil
}

func (c *fakeSystemdConn) ReloadContext(context.Context) error { return c.call("reload") }

func (c *fakeSystemdConn) EnableUnitFilesContext(_ context.Context, files []string, runtime, force bool) (bool,
	[]sddbus.EnableUnitFileChange, error,
) {
	if runtime || force {
		return false, nil, errors.New("runtime or force")
	}
	return false, nil, c.call("enable " + files[0] + " " + files[len(files)-1])
}

func (c *fakeSystemdConn) StartUnitContext(_ context.Context, name, mode string, ch chan<- string) (int, error) {
	if err := c.call("start " + name + " " + mode); err != nil {
		return 0, err
	}
	result := c.rest
	if len(c.results) > 0 {
		result, c.results = c.results[0], c.results[1:]
	}
	if ch != nil && result != "" {
		go func() { ch <- result }()
	}
	return 1, nil
}

func (c *fakeSystemdConn) GetUnitPropertyContext(_ context.Context, unit, property string) (*sddbus.Property, error) {
	if err := c.call("property " + unit + " " + property); err != nil {
		return nil, err
	}
	return &sddbus.Property{Name: property, Value: dbus.MakeVariant(c.state)}, nil
}

func (c *fakeSystemdConn) Close() { c.closed = true }

func TestDbusSystemd(t *testing.T) {
	type outcome struct {
		code  want
		state string
	}
	cases := []struct {
		name    string
		conn    fakeSystemdConn
		run     func(context.Context, dbusSystemd) (string, error)
		calls   []string
		want    outcome
		timeout bool
	}{
		{"reload", fakeSystemdConn{}, sdReload, []string{"reload"}, outcome{}, false},
		{"reload fails", fakeSystemdConn{fail: "reload"}, sdReload, []string{"reload"},
			outcome{code: want{Code: CodeArmSystemd, Detail: "reload"}}, false},
		{"enable", fakeSystemdConn{}, sdEnable, []string{"enable " + PathUnit + " " + RecoverUnit}, outcome{}, false},
		{"enable fails", fakeSystemdConn{fail: "enable " + PathUnit + " " + RecoverUnit}, sdEnable,
			[]string{"enable " + PathUnit + " " + RecoverUnit}, outcome{code: want{Code: CodeArmSystemd, Detail: "enable"}},
			false},
		{"start done", fakeSystemdConn{results: []string{"done"}}, sdStart, []string{"start " + PathUnit + " replace"},
			outcome{}, false},
		{"start failed", fakeSystemdConn{results: []string{"failed"}}, sdStart, []string{"start " + PathUnit + " replace"},
			outcome{code: want{Code: CodeArmSystemd, Detail: "job_failed"}}, false},
		{"start canceled", fakeSystemdConn{results: []string{"canceled"}}, sdStart,
			[]string{"start " + PathUnit + " replace"}, outcome{code: want{Code: CodeArmSystemd, Detail: "job_canceled"}},
			false},
		{"start strange result", fakeSystemdConn{results: []string{"odd"}}, sdStart,
			[]string{"start " + PathUnit + " replace"}, outcome{code: want{Code: CodeArmSystemd, Detail: "job_unknown"}},
			false},
		{"start refused", fakeSystemdConn{fail: "start " + PathUnit + " replace"}, sdStart,
			[]string{"start " + PathUnit + " replace"}, outcome{code: want{Code: CodeArmSystemd, Detail: "start"}}, false},
		{"start never answers", fakeSystemdConn{}, sdStart, []string{"start " + PathUnit + " replace"},
			outcome{code: want{Code: CodeArmSystemd, Detail: "job_wait"}}, true},
		{"queue", fakeSystemdConn{}, sdQueue, []string{"start " + RecoverUnit + " replace"}, outcome{}, false},
		{"active state", fakeSystemdConn{state: "active"}, sdActiveState,
			[]string{"property " + PathUnit + " ActiveState"}, outcome{state: "active"}, false},
		{"active state not a string", fakeSystemdConn{state: int32(1)}, sdActiveState,
			[]string{"property " + PathUnit + " ActiveState"},
			outcome{code: want{Code: CodeArmSystemd, Detail: "active_state"}}, false},
		{"active state fails", fakeSystemdConn{fail: "property " + PathUnit + " ActiveState"}, sdActiveState,
			[]string{"property " + PathUnit + " ActiveState"},
			outcome{code: want{Code: CodeArmSystemd, Detail: "active_state"}}, false},
		{"sub state", fakeSystemdConn{state: "auto-restart"}, sdSubState,
			[]string{"property " + PathUnit + " SubState"}, outcome{state: "auto-restart"}, false},
		{"sub state fails", fakeSystemdConn{fail: "property " + PathUnit + " SubState"}, sdSubState,
			[]string{"property " + PathUnit + " SubState"}, outcome{code: want{Code: CodeArmSystemd, Detail: "sub_state"}},
			false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wait := 5 * time.Second
			if tc.timeout {
				wait = 20 * time.Millisecond
			}
			ctx, cancel := context.WithTimeout(context.Background(), wait)
			defer cancel()
			conn := tc.conn
			state, err := tc.run(ctx, dbusSystemd{conn: &conn})
			if got := (outcome{code: errorCode(err), state: state}); got != tc.want {
				t.Errorf("got %+v, want %+v", got, tc.want)
			}
			if !slices.Equal(conn.calls, tc.calls) {
				t.Errorf("calls %q, want %q", conn.calls, tc.calls)
			}
			dbusSystemd{conn: &conn}.Close()
			if !conn.closed {
				t.Error("Close left the connection open")
			}
		})
	}
}

func sdReload(ctx context.Context, s dbusSystemd) (string, error) { return "", s.Reload(ctx) }

func sdEnable(ctx context.Context, s dbusSystemd) (string, error) {
	return "", s.Enable(ctx, []string{PathUnit, RecoverUnit})
}

func sdStart(ctx context.Context, s dbusSystemd) (string, error) { return "", s.Start(ctx, PathUnit) }

func sdQueue(ctx context.Context, s dbusSystemd) (string, error) {
	return "", s.Queue(ctx, RecoverUnit)
}

func sdActiveState(ctx context.Context, s dbusSystemd) (string, error) {
	return s.ActiveState(ctx, PathUnit)
}

func sdSubState(ctx context.Context, s dbusSystemd) (string, error) {
	return s.SubState(ctx, PathUnit)
}
