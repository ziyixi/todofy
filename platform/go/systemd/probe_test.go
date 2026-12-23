package systemd

import (
	"bufio"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"path/filepath"
	"strings"
	"testing"

	"github.com/godbus/dbus/v5"
)

const unitPath = dbus.ObjectPath(unitPrefix + "k3s_2eservice")

// answer is what the test's bus replies to one method: a body, an error name with a text, or silence.
type answer struct {
	body  []any
	fails string
	text  any
	hangs bool
	quits bool
}

func reply(body ...any) answer { return answer{body: body} }

type verdict struct {
	Authorized, Challenge bool
	Details               map[string]string
}

// host is a bus whose systemd runs k3s and whose polkit allows nothing.
func host() map[string]answer {
	return map[string]answer{
		"Hello":              reply(":1.42"),
		"CheckAuthorization": reply(verdict{Challenge: true}),
		"GetUnit":            reply(unitPath),
		"LoadState":          reply(dbus.MakeVariant("loaded")),
		"ActiveState":        reply(dbus.MakeVariant("active")),
	}
}

// serveBus answers one connection after another as the system bus would, and records the calls. refuse turns the
// identity away.
func serveBus(t *testing.T, answers map[string]answer, refuse bool) (socket string, calls *[]string) {
	t.Helper()
	// A long host temporary path can exceed the Unix socket limit. Each listener keeps its own subdirectory.
	dir := t.TempDir()
	t.Chdir(filepath.Dir(dir))
	socket = filepath.Join(filepath.Base(dir), "bus")
	listener, err := new(net.ListenConfig).Listen(t.Context(), "unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	calls = new([]string)
	go func() {
		for {
			stream, err := listener.Accept()
			if err != nil {
				return
			}
			reader := bufio.NewReader(stream)
			if !handshake(stream, reader, refuse) {
				_ = stream.Close()
				continue
			}
			for {
				message, err := dbus.DecodeMessage(reader)
				if err != nil || !respond(stream, message, answers, calls) {
					break
				}
			}
			_ = stream.Close()
		}
	}()
	return socket, calls
}

func handshake(stream net.Conn, reader *bufio.Reader, refuse bool) bool {
	if _, err := reader.ReadByte(); err != nil {
		return false
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return false
		}
		says := "ERROR"
		switch line = strings.TrimSpace(line); {
		case line == "BEGIN":
			return true
		case line == "AUTH", refuse:
			says = "REJECTED EXTERNAL"
		case strings.HasPrefix(line, "AUTH EXTERNAL"):
			says = "DATA"
		case strings.HasPrefix(line, "DATA"):
			says = "OK 0123456789abcdef0123456789abcdef"
		}
		if _, err := fmt.Fprint(stream, says+"\r\n"); err != nil {
			return false
		}
	}
}

func respond(stream net.Conn, message *dbus.Message, answers map[string]answer, calls *[]string) bool {
	method, _ := message.Headers[dbus.FieldMember].Value().(string)
	if method == "Get" {
		method, _ = message.Body[1].(string)
	}
	*calls = append(*calls, fmt.Sprint(method, message.Body))
	answer := answers[method]
	if answer.hangs || answer.quits {
		return answer.hangs
	}
	response := &dbus.Message{Type: dbus.TypeMethodReply, Body: answer.body, Headers: map[dbus.HeaderField]dbus.Variant{
		dbus.FieldReplySerial: dbus.MakeVariant(message.Serial()),
		dbus.FieldSender:      dbus.MakeVariant("org.freedesktop.DBus"),
	}}
	if answer.fails != "" {
		response.Type, response.Body = dbus.TypeError, []any{answer.text}
		response.Headers[dbus.FieldErrorName] = dbus.MakeVariant(answer.fails)
	}
	response.Headers[dbus.FieldSignature] = dbus.MakeVariant(dbus.SignatureOf(response.Body...))
	return response.EncodeTo(stream, binary.LittleEndian) == nil
}

func TestReadsOneServiceAfterProvingItMayManageNone(t *testing.T) {
	socket, calls := serveBus(t, host(), false)
	reading, err := Read(t.Context(), socket, "k3s")
	if want := (Reading{Unit: "k3s", State: "active", Stage: "ACTIVE_STATE", Code: "OK"}); err != nil || reading != want {
		t.Fatalf("read %+v (%v), want %+v", reading, err, want)
	}
	want := []string{"Hello[]"}
	for _, action := range management {
		want = append(want, fmt.Sprintf(`CheckAuthorization[[system-bus-name map[name:":1.42"]] %s.%s map[] 0 ]`, busName, action))
	}
	want = append(want, "GetUnit[k3s.service]", "LoadState["+unitInterface+" LoadState]", "ActiveState["+unitInterface+" ActiveState]")
	if got := strings.Join(*calls, "\n"); got != strings.Join(want, "\n") {
		t.Errorf("calls\n%s\nwant\n%s", got, strings.Join(want, "\n"))
	}
}

func TestSaysWhatWentWrongInFixedWords(t *testing.T) {
	private := "private text of the host"
	for name, test := range map[string]struct {
		method string
		answer answer
		want   Reading
	}{
		"policy denies the hello":    {"Hello", answer{fails: denied, text: private}, Reading{Stage: "BUS", Code: "DBUS_DENIED"}},
		"apparmor denies the hello":  {"Hello", answer{fails: denied, text: appArmorDenial + private}, Reading{Stage: "BUS", Code: "APPARMOR_DENIED"}},
		"a denial without a text":    {"Hello", answer{fails: denied, text: int32(42)}, Reading{Stage: "BUS", Code: "DBUS_DENIED"}},
		"another error":              {"Hello", answer{fails: "private.Error", text: appArmorDenial}, Reading{Stage: "BUS", Code: "ERROR"}},
		"the bus hangs up":           {"Hello", answer{quits: true}, Reading{Stage: "BUS", Code: "CONNECTION_CLOSED"}},
		"no polkit":                  {"CheckAuthorization", answer{fails: "org.freedesktop.DBus.Error.ServiceUnknown", text: private}, Reading{Stage: "POLKIT", Code: "SERVICE_UNAVAILABLE"}},
		"polkit fails":               {"CheckAuthorization", answer{fails: polkitName + ".Error.Failed", text: private}, Reading{Stage: "POLKIT", Code: "POLKIT_FAILED"}},
		"polkit says something else": {"CheckAuthorization", reply("yes"), Reading{Stage: "POLKIT", Code: "INVALID_REPLY"}},
		"no such unit":               {"GetUnit", answer{fails: busName + ".NoSuchUnit", text: private}, Reading{Stage: "GET_UNIT", Code: "NO_SUCH_UNIT"}},
		"a unit elsewhere":           {"GetUnit", reply(dbus.ObjectPath("/private")), Reading{Stage: "GET_UNIT", Code: "INVALID_REPLY"}},
		"a unit that is not there":   {"LoadState", reply(dbus.MakeVariant("not-found")), Reading{State: "missing", Stage: "LOAD_STATE", Code: "OK"}},
		"a property denied":          {"LoadState", answer{fails: denied, text: private}, Reading{Stage: "LOAD_STATE", Code: "DBUS_DENIED"}},
		"a property of another type": {"ActiveState", reply(dbus.MakeVariant(int32(1))), Reading{Stage: "ACTIVE_STATE", Code: "INVALID_REPLY"}},
		"a new state":                {"ActiveState", reply(dbus.MakeVariant("private")), Reading{Stage: "ACTIVE_STATE", Code: "UNSUPPORTED_STATE"}},
	} {
		t.Run(name, func(t *testing.T) {
			answers := host()
			answers[test.method] = test.answer
			socket, _ := serveBus(t, answers, false)
			reading, err := Read(t.Context(), socket, "k3s")
			if test.want.Unit = "k3s"; test.want.State == "" {
				test.want.State = "unknown"
			}
			if err != nil || reading != test.want {
				t.Errorf("read %+v (%v), want %+v", reading, err, test.want)
			}
		})
	}
}

func TestRefusesToReportWhenItCouldManageServices(t *testing.T) {
	answers := host()
	answers["CheckAuthorization"] = reply(verdict{Authorized: true, Details: map[string]string{"private": "text"}})
	socket, calls := serveBus(t, answers, false)
	reading, err := Read(t.Context(), socket, "ssh")
	if want := (Reading{Unit: "ssh", State: "unknown", Stage: "POLKIT", Code: "UNSAFE_AUTHORIZATION"}); err != ErrUnsafe || reading != want {
		t.Errorf("read %+v (%v), want %+v", reading, err, want)
	}
	if len(*calls) != 2 {
		t.Errorf("it went on after the first grant: %v", *calls)
	}
}

func TestABusThatCannotBeUsedLeavesTheServiceUnknown(t *testing.T) {
	refusing, _ := serveBus(t, host(), true)
	answers := host()
	answers["GetUnit"] = answer{hangs: true}
	silent, _ := serveBus(t, answers, false)
	brief, cancel := context.WithTimeout(t.Context(), callTimeout/10)
	defer cancel()
	for _, test := range []struct {
		name, socket string
		ctx          context.Context
		want         Reading
	}{
		{"no socket", "none", t.Context(), Reading{Stage: "BUS", Code: "UNREADABLE"}},
		{"another identity", refusing, t.Context(), Reading{Stage: "BUS", Code: "AUTH_FAILED"}},
		{"no answer", silent, brief, Reading{Stage: "GET_UNIT", Code: "TIMEOUT"}},
	} {
		reading, err := Read(test.ctx, test.socket, "k3s")
		test.want.Unit, test.want.State = "k3s", "unknown"
		if err != nil || reading != test.want {
			t.Errorf("%s: read %+v (%v), want %+v", test.name, reading, err, test.want)
		}
	}
}
