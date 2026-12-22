package reach_test

import (
	"bytes"
	"net"
	"testing"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/reach"
)

// resolver answers every question it gets with what `answer` makes of it; nil is silence.
func resolver(t *testing.T, answer func(question []byte) []byte) (address string, asked *[]byte) {
	t.Helper()
	listener, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	asked = new([]byte)
	go func() {
		for {
			packet := make([]byte, 512)
			size, from, err := listener.ReadFrom(packet)
			if err != nil {
				return
			}
			*asked = packet[:size]
			if reply := answer(packet[:size]); reply != nil {
				_, _ = listener.WriteTo(reply, from)
			}
		}
	}()
	return listener.LocalAddr().String(), asked
}

func replyTo(question []byte) []byte {
	reply := bytes.Clone(question)
	reply[2] |= 0x80
	return reply
}

func TestAResolverThatRepliesIsReached(t *testing.T) {
	question, err := reach.Question("fleet.example.com.")
	if err != nil {
		t.Fatal(err)
	}
	address, asked := resolver(t, replyTo)
	if !reach.Replies(address, question) {
		t.Error("a reply was not taken")
	}
	want := "\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x05fleet\x07example\x03com\x00\x00\x01\x00\x01"
	if got := string((*asked)[2:]); got != want {
		t.Errorf("asked %q", got)
	}
}

func TestOnlyAReplyToTheQuestionCounts(t *testing.T) {
	t.Parallel()
	question, _ := reach.Question("fleet.example.com")
	for name, answer := range map[string]func([]byte) []byte{
		"another identifier": func(asked []byte) []byte {
			reply := replyTo(asked)
			reply[0]++
			return reply
		},
		"a question": bytes.Clone,
		"cut short":  func(asked []byte) []byte { return replyTo(asked)[:8] },
		"no reply":   func([]byte) []byte { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if address, _ := resolver(t, answer); reach.Replies(address, question) {
				t.Error("taken for a reply")
			}
		})
	}
}

func TestTheClusterAnswersWithTheReleaseRecord(t *testing.T) {
	const record = "kubernetes /api/v1/namespaces/personal-cloud/configmaps/platform-release"
	fakes.Serve(t, map[string]any{record: `{"data":{}}`})
	if code, err := reach.Command([]string{"cluster", "personal-cloud"}); code != 0 || err != nil {
		t.Errorf("%d, %v", code, err)
	}
	fakes.Serve(t, map[string]any{record: 403})
	if _, err := reach.Command([]string{"cluster", "personal-cloud"}); err == nil {
		t.Error("a refusal counts as an answer")
	}
}

func TestRefusesWhatItCannotAsk(t *testing.T) {
	for _, args := range [][]string{
		nil, {"cluster"}, {"cluster", "Not/A/Namespace"}, {"resolvers", "fleet.example.com"}, {"elsewhere", "x"},
		{"resolvers", "fleet..example.com", "127.0.0.1"}, {"resolvers", "fleet.example.com", "resolver.example.com"},
	} {
		if code, err := reach.Command(args); err == nil || code == reach.Silent {
			t.Errorf("%q: %d, %v", args, code, err)
		}
	}
}
