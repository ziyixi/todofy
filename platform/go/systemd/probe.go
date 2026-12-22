// Package systemd reads the state of a few host services over the system bus, as a user who may change none of them.
package systemd

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	// BusSocket is the host's system bus, mounted into the probe's container alone.
	BusSocket   = "/host-system-bus/socket"
	callTimeout = 2 * time.Second

	busName       = "org.freedesktop.systemd1"
	unitInterface = busName + ".Unit"
	unitPrefix    = "/org/freedesktop/systemd1/unit/"
	polkitName    = "org.freedesktop.PolicyKit1"
	denied        = "org.freedesktop.DBus.Error.AccessDenied"
	// appArmorDenial begins the bus's own message when the sender's profile refuses a call (dbus, bus/apparmor.c).
	appArmorDenial = "An AppArmor policy prevents this sender from sending this message to this recipient;"
)

// Units are the services that may be read, by the alias they are reported under.
var Units = map[string]string{
	"k3s":         "k3s.service",
	"cloudflared": "cloudflared.service",
	"ssh":         "ssh.service",
}

var (
	activeStates = []string{"active", "inactive", "failed", "activating", "deactivating"}
	// management are the actions the probe must not be allowed.
	management = []string{"manage-units", "manage-unit-files", "set-environment", "reload-daemon"}

	errorCodes = map[string]string{
		denied:                                  "DBUS_DENIED",
		"org.freedesktop.DBus.Error.AuthFailed": "AUTH_FAILED",
		"org.freedesktop.DBus.Error.ServiceUnknown": "SERVICE_UNAVAILABLE",
		"org.freedesktop.DBus.Error.NameHasNoOwner": "SERVICE_UNAVAILABLE",
		"org.freedesktop.DBus.Error.NoReply":        "TIMEOUT",
		"org.freedesktop.DBus.Error.Timeout":        "TIMEOUT",
		polkitName + ".Error.Failed":                "POLKIT_FAILED",
		polkitName + ".Error.NotAuthorized":         "DBUS_DENIED",
		busName + ".NoSuchUnit":                     "NO_SUCH_UNIT",
	}
)

// ErrUnsafe is a probe that could manage the host's services: the host's policy is wrong, so nothing is reported.
var ErrUnsafe = errors.New("unsafe_system_bus_authorization")

var errReply = errors.New("the bus answered something else")

// Reading is one service's state and how far the probe got. Every field is one of a few fixed words.
type Reading struct {
	Unit  string `json:"unit"`
	State string `json:"state"`
	Stage string `json:"stage"`
	Code  string `json:"code"`
}

// Read asks the system bus at socket for one service. The error is ErrUnsafe or nil: anything else that goes wrong is an
// unknown state with its code.
func Read(ctx context.Context, socket, alias string) (Reading, error) {
	reading := Reading{Unit: alias, State: "unknown", Stage: "BUS"}
	err := reading.read(ctx, socket)
	reading.Code = codeOf(err)
	if errors.Is(err, ErrUnsafe) {
		return reading, ErrUnsafe
	}
	return reading, nil
}

func (r *Reading) read(ctx context.Context, socket string) error {
	bus, err := connect(ctx, socket)
	if err != nil {
		return err
	}
	defer func() { _ = bus.Close() }()
	r.Stage = "POLKIT"
	if err := mayNotManage(ctx, bus); err != nil {
		return err
	}
	r.Stage = "GET_UNIT"
	var unit dbus.ObjectPath
	manager := bus.Object(busName, "/org/freedesktop/systemd1")
	if err := call(ctx, manager, busName+".Manager.GetUnit", []any{Units[r.Unit]}, &unit); err != nil {
		return err
	}
	if !strings.HasPrefix(string(unit), unitPrefix) {
		return errReply
	}
	r.Stage = "LOAD_STATE"
	loaded, err := property(ctx, bus.Object(busName, unit), "LoadState")
	if err != nil {
		return err
	}
	if loaded == "not-found" {
		r.State = "missing"
		return nil
	}
	r.Stage = "ACTIVE_STATE"
	state, err := property(ctx, bus.Object(busName, unit), "ActiveState")
	if err != nil {
		return err
	}
	if !slices.Contains(activeStates, state) {
		return errState
	}
	r.State = state
	return nil
}

var (
	errState = errors.New("systemd named a state this probe does not know")
	errAuth  = errors.New("the bus refused the probe's identity")
)

// connect opens a connection that never carries file descriptors.
func connect(ctx context.Context, socket string) (*dbus.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	stream, err := new(net.Dialer).DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	limit, _ := ctx.Deadline()
	bus, err := dbus.NewConn(stream)
	if err == nil {
		err = stream.SetDeadline(limit)
	}
	if err != nil {
		_ = stream.Close()
		return nil, err
	}
	if err = bus.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Geteuid()))}); err != nil {
		var network net.Error
		if !errors.As(err, &network) && !errors.Is(err, io.EOF) {
			err = errAuth
		}
	} else {
		err = bus.Hello()
	}
	if err == nil {
		err = stream.SetDeadline(time.Time{})
	}
	if err != nil {
		_ = bus.Close()
		return nil, err
	}
	return bus, nil
}

func call(ctx context.Context, object dbus.BusObject, method string, arguments []any, answer ...any) error {
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	reply := object.CallWithContext(ctx, method, 0, arguments...)
	if reply.Err != nil {
		return reply.Err
	}
	if len(reply.Body) != len(answer) || dbus.Store(reply.Body, answer...) != nil {
		return errReply
	}
	return nil
}

// mayNotManage asks polkit, without letting it prompt anyone, whether this connection may manage services.
func mayNotManage(ctx context.Context, bus *dbus.Conn) error {
	type subject struct {
		Kind    string
		Details map[string]dbus.Variant
	}
	type result struct {
		Authorized bool
		Challenge  bool
		Details    map[string]string
	}
	names := bus.Names()
	if len(names) == 0 {
		return errReply
	}
	self := subject{Kind: "system-bus-name", Details: map[string]dbus.Variant{"name": dbus.MakeVariant(names[0])}}
	authority := bus.Object(polkitName, "/org/freedesktop/PolicyKit1/Authority")
	for _, action := range management {
		var verdict result
		arguments := []any{self, busName + "." + action, map[string]string{}, uint32(0), ""}
		if err := call(ctx, authority, polkitName+".Authority.CheckAuthorization", arguments, &verdict); err != nil {
			return err
		}
		if verdict.Authorized {
			return ErrUnsafe
		}
	}
	return nil
}

func property(ctx context.Context, unit dbus.BusObject, name string) (string, error) {
	const longest = 64
	var value dbus.Variant
	if err := call(ctx, unit, "org.freedesktop.DBus.Properties.Get", []any{unitInterface, name}, &value); err != nil {
		return "", err
	}
	text, ok := value.Value().(string)
	if !ok || len(text) > longest {
		return "", errReply
	}
	return text, nil
}

// codeOf names an error with a fixed word; the bus's own text never leaves.
func codeOf(err error) string {
	var refused dbus.Error
	var network *net.OpError
	switch {
	case err == nil:
		return "OK"
	case errors.Is(err, ErrUnsafe):
		return "UNSAFE_AUTHORIZATION"
	case errors.Is(err, errReply):
		return "INVALID_REPLY"
	case errors.Is(err, errState):
		return "UNSUPPORTED_STATE"
	case errors.Is(err, errAuth):
		return "AUTH_FAILED"
	case errors.As(err, &refused):
		return refusalCode(refused)
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, os.ErrDeadlineExceeded):
		return "TIMEOUT"
	case errors.Is(err, io.EOF), errors.Is(err, dbus.ErrClosed):
		return "CONNECTION_CLOSED"
	case errors.As(err, &network):
		return "UNREADABLE"
	}
	return "ERROR"
}

func refusalCode(refused dbus.Error) string {
	if refused.Name == denied && len(refused.Body) == 1 {
		if text, ok := refused.Body[0].(string); ok && strings.HasPrefix(text, appArmorDenial) {
			return "APPARMOR_DENIED"
		}
	}
	if code, ok := errorCodes[refused.Name]; ok {
		return code
	}
	return "ERROR"
}
