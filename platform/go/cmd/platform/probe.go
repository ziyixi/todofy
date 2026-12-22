package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	"github.com/ziyixi/todofy/platform/go/ops"
	"github.com/ziyixi/todofy/platform/go/status"
	"github.com/ziyixi/todofy/platform/go/systemd"
)

// probeImage runs in the finished image, without a network, a cluster or a credential (tools/service-kit/image.bzl): the
// daemon answers its health page over a new ledger, and a host whose service manager says nothing is unknown.
func probeImage([]string) error {
	directory, err := os.MkdirTemp("", "platform-probe-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(directory) }()
	node, err := nodeOfOne(filepath.Join(directory, "runtime.json"))
	if err != nil {
		return err
	}
	commands, err := ops.Open(directory)
	if err != nil {
		return err
	}
	defer commands.Close()
	if err := goservice.Probe(routes(node, commands)); err != nil {
		return err
	}
	return silentHost(directory)
}

func nodeOfOne(config string) (*status.Service, error) {
	const one = `{"version":1,"repository":"example/probe","node_key":"probe","namespace":"probe","expected_daemons":["k3s","ssh"],` +
		`"workloads":[{"workload_key":"probe","deployment":"probe","container":"probe","release_configmap":"probe","adapter":"deployment"}]}`
	const mode = 0o600
	if err := errors.Join(
		os.WriteFile(config, []byte(one), mode),
		os.Setenv("PLATFORM_RUNTIME_CONFIG", config),
		os.Setenv("KUBERNETES_API_ORIGIN", "https://kubernetes.example.com"),
	); err != nil {
		return nil, err
	}
	return status.Open()
}

func silentHost(directory string) error {
	file, now := filepath.Join(directory, "snapshot.json"), time.Now()
	expected, err := systemd.Expected("")
	if err != nil {
		return err
	}
	if _, err := systemd.Observe(context.Background(), filepath.Join(directory, "no-bus"), file, expected, now); err != nil {
		return err
	}
	daemons, code := systemd.ReadSnapshot(file, expected, now)
	for alias, daemon := range daemons {
		if code != systemd.ReadOK || daemon.GetState() != "unknown" {
			return errors.New("the snapshot of " + alias + " is " + string(code) + " " + daemon.GetState())
		}
	}
	return nil
}
