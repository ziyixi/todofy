// Package reach answers what the host's installer asks of the Pod network (tools/vps-bootstrap/node_address.py). It runs
// in the status daemon's own container: the same identity, names, Service address and firewall path as that program.
package reach

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"net"
	"strings"
	"time"

	"github.com/ziyixi/todofy/platform/go/kube"
)

const (
	// Silent is the exit code when a resolver never replied; any other failure means the question could not be asked.
	Silent = 3

	dnsPort     = "53"
	tries       = 3
	patience    = 2 * time.Second
	lookupLimit = 20 * time.Second
	identBytes  = 2
	headerBytes = 12
	maxReply    = 512
	isReply     = 0x80
	maxLabel    = 63
)

// Command does one check and prints nothing of an answer.
//
//	cluster NAMESPACE           the API server returns the release record that the daemon may read
//	name NAME                   the cluster's DNS knows a public name
//	resolvers NAME ADDRESS...   each resolver replies to a question sent straight to it
func Command(args []string) (int, error) {
	const wanted = 2
	switch {
	case len(args) == wanted && args[0] == "cluster":
		return 0, cluster(args[1])
	case len(args) == wanted && args[0] == "name":
		return 0, name(args[1])
	case len(args) > wanted && args[0] == "resolvers":
		return resolvers(args[1], args[wanted:])
	}
	return 1, errors.New("usage: platform reach cluster NAMESPACE | name NAME | resolvers NAME ADDRESS...")
}

func cluster(namespace string) error {
	client, err := kube.Open(namespace)
	if err != nil {
		return err
	}
	_, err = client.ConfigMap(context.Background(), "platform-release")
	return err
}

// absolute ends a name with its dot, so that only the upstreams answer and never a search domain.
func absolute(host string) string { return strings.TrimSuffix(host, ".") + "." }

func name(host string) error {
	ctx, stop := context.WithTimeout(context.Background(), lookupLimit)
	defer stop()
	_, err := net.DefaultResolver.LookupIP(ctx, "ip4", absolute(host))
	return err
}

func resolvers(host string, addresses []string) (int, error) {
	question, err := Question(host)
	if err != nil {
		return 1, err
	}
	for _, address := range addresses {
		if net.ParseIP(address) == nil {
			return 1, errors.New("a resolver is given by its address")
		}
		if !Replies(net.JoinHostPort(address, dnsPort), question) {
			return Silent, nil
		}
	}
	return 0, nil
}

// Question asks for the IPv4 addresses of a name, without the identifier in front.
func Question(host string) ([]byte, error) {
	question := []byte{1, 0, 0, 1, 0, 0, 0, 0, 0, 0}
	for _, label := range strings.Split(strings.TrimSuffix(host, "."), ".") {
		if label == "" || len(label) > maxLabel {
			return nil, errors.New("not a public name")
		}
		question = append(append(question, byte(len(label))), label...)
	}
	return append(question, 0, 0, 1, 0, 1), nil
}

// Replies sends the question over UDP, the forwarded path that CoreDNS uses, until one try gets a reply of its own.
func Replies(server string, question []byte) bool {
	for range tries {
		if replied(server, question) {
			return true
		}
	}
	return false
}

func replied(server string, question []byte) bool {
	connection, err := net.DialTimeout("udp", server, patience)
	if err != nil {
		return false
	}
	defer func() { _ = connection.Close() }()
	ident := make([]byte, identBytes)
	_, _ = rand.Read(ident)
	if err := errors.Join(connection.SetDeadline(time.Now().Add(patience)), send(connection, ident, question)); err != nil {
		return false
	}
	reply := make([]byte, maxReply)
	size, err := connection.Read(reply)
	return err == nil && size >= headerBytes && bytes.Equal(reply[:identBytes], ident) && reply[identBytes]&isReply != 0
}

func send(connection net.Conn, parts ...[]byte) error {
	_, err := connection.Write(bytes.Join(parts, nil))
	return err
}
