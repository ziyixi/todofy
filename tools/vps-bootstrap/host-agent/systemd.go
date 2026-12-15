package main

import (
	"context"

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

// DialSystemd connects to the manager at socket (a unix socket path, normally SystemdSocket) with EXTERNAL
// authentication as this process's uid and no Hello (a private socket has no bus).
func DialSystemd(ctx context.Context, socket string) (Systemd, error) {
	// TODO(WP4): sddbus.NewConnection(func() (*dbus.Conn, error) { conn, err := dbus.Dial("unix:path="+socket,
	// dbus.WithContext(ctx)); ...; conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))}) }).
	var _ func() (*dbus.Conn, error)
	return nil, refuse(CodeArmSystemd, "not_implemented")
}

// Reload is the manager's Reload.
func (s dbusSystemd) Reload(ctx context.Context) error {
	// TODO(WP4): s.conn.ReloadContext(ctx)
	return errNotImplemented
}

// Enable is EnableUnitFiles(units, runtime false, force false).
func (s dbusSystemd) Enable(ctx context.Context, units []string) error {
	// TODO(WP4)
	return errNotImplemented
}

// Start is StartUnit(unit, "replace") waiting for the job's result on a channel; anything but "done" is an error.
func (s dbusSystemd) Start(ctx context.Context, unit string) error {
	// TODO(WP4)
	return errNotImplemented
}

// ActiveState is the unit's ActiveState property.
func (s dbusSystemd) ActiveState(ctx context.Context, unit string) (string, error) {
	// TODO(WP4)
	return "", errNotImplemented
}

// Close closes the connection.
func (s dbusSystemd) Close() {
	if s.conn != nil {
		s.conn.Close()
	}
}
