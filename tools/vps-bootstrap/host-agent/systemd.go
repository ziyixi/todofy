package main

import (
	"context"
	"os"
	"regexp"
	"strconv"

	sddbus "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

// systemd over D-Bus through the manager's private socket (the arm Job mounts it; the agent uses the host's).

// systemdConn is the part of go-systemd's connection the agent calls; *sddbus.Conn has it, tests fake it.
type systemdConn interface {
	ReloadContext(ctx context.Context) error
	EnableUnitFilesContext(ctx context.Context, files []string, runtime, force bool) (bool,
		[]sddbus.EnableUnitFileChange, error)
	StartUnitContext(ctx context.Context, name, mode string, ch chan<- string) (int, error)
	GetUnitPropertyContext(ctx context.Context, unit, property string) (*sddbus.Property, error)
	Close()
}

var _ systemdConn = (*sddbus.Conn)(nil)

// dbusSystemd is Systemd on a go-systemd connection.
type dbusSystemd struct {
	conn systemdConn
}

// socketPathPattern is a socket path that needs no escaping in a D-Bus address.
var socketPathPattern = regexp.MustCompile(`^/[A-Za-z0-9/_.-]{1,200}$`)

// systemdJobResults are the job results systemd sends; any other reads as "unknown".
var systemdJobResults = map[string]bool{
	"done": true, "canceled": true, "timeout": true, "failed": true, "dependency": true, "skipped": true,
}

// DialSystemd connects to the manager at socket (a unix socket path, normally SystemdSocket) with EXTERNAL
// authentication as this process's uid and no Hello (a private socket has no bus).
func DialSystemd(ctx context.Context, socket string) (Systemd, error) {
	if !socketPathPattern.MatchString(socket) {
		return nil, refuse(CodeArmSystemd, "socket")
	}
	conn, err := sddbus.NewConnection(func() (*dbus.Conn, error) {
		bus, err := dbus.Dial("unix:path="+socket, dbus.WithContext(ctx))
		if err != nil {
			return nil, err
		}
		if err := bus.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))}); err != nil {
			bus.Close()
			return nil, err
		}
		return bus, nil
	})
	if err != nil {
		return nil, refuse(CodeArmSystemd, "dial")
	}
	return dbusSystemd{conn: conn}, nil
}

// Reload is the manager's Reload.
func (s dbusSystemd) Reload(ctx context.Context) error {
	if err := s.conn.ReloadContext(ctx); err != nil {
		return refuse(CodeArmSystemd, "reload")
	}
	return nil
}

// Enable is EnableUnitFiles(units, runtime false, force false).
func (s dbusSystemd) Enable(ctx context.Context, units []string) error {
	if _, _, err := s.conn.EnableUnitFilesContext(ctx, units, false, false); err != nil {
		return refuse(CodeArmSystemd, "enable")
	}
	return nil
}

// Start is StartUnit(unit, "replace") waiting for the job's result on a channel; anything but "done" is an error.
func (s dbusSystemd) Start(ctx context.Context, unit string) error {
	results := make(chan string, 1)
	if _, err := s.conn.StartUnitContext(ctx, unit, "replace", results); err != nil {
		return refuse(CodeArmSystemd, "start")
	}
	select {
	case result := <-results:
		if result == "done" {
			return nil
		}
		if !systemdJobResults[result] {
			result = "unknown"
		}
		return refuse(CodeArmSystemd, "job_"+result)
	case <-ctx.Done():
		return refuse(CodeArmSystemd, "job_wait")
	}
}

// Queue is StartUnit(unit, "replace") without waiting for the job: a oneshot's job ends only when its run does.
func (s dbusSystemd) Queue(ctx context.Context, unit string) error {
	if _, err := s.conn.StartUnitContext(ctx, unit, "replace", nil); err != nil {
		return refuse(CodeArmSystemd, "queue")
	}
	return nil
}

// ActiveState is the unit's ActiveState property.
func (s dbusSystemd) ActiveState(ctx context.Context, unit string) (string, error) {
	return s.stringProperty(ctx, unit, "ActiveState", "active_state")
}

// SubState is the unit's SubState property.
func (s dbusSystemd) SubState(ctx context.Context, unit string) (string, error) {
	return s.stringProperty(ctx, unit, "SubState", "sub_state")
}

// stringProperty reads one string property of a unit; any failure is ARM_SYSTEMD_UNAVAILABLE with detail.
func (s dbusSystemd) stringProperty(ctx context.Context, unit, name, detail string) (string, error) {
	property, err := s.conn.GetUnitPropertyContext(ctx, unit, name)
	if err != nil || property == nil {
		return "", refuse(CodeArmSystemd, detail)
	}
	value, ok := property.Value.Value().(string)
	if !ok {
		return "", refuse(CodeArmSystemd, detail)
	}
	return value, nil
}

// Close closes the connection.
func (s dbusSystemd) Close() {
	if s.conn != nil {
		s.conn.Close()
	}
}
