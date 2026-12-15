package main

import (
	"context"
	"reflect"
	"testing"
)

func TestChildrenRunSystemctlByItsPathWithAFixedEnvironment(t *testing.T) {
	command := systemctlCommand(context.Background(), "is-active", "cloudflared-platform@a.service")
	want := []string{"/usr/bin/systemctl", "is-active", "cloudflared-platform@a.service"}
	if command.Path != "/usr/bin/systemctl" || !reflect.DeepEqual(command.Args, want) {
		t.Fatalf("command %s %q", command.Path, command.Args)
	}
	if !reflect.DeepEqual(command.Env, []string{"PATH=/usr/sbin:/usr/bin:/sbin:/bin"}) {
		t.Fatalf("environment %q", command.Env)
	}
}

func TestTheFixedConfigurationNamesTheHostLockAndConvergesDirectory(t *testing.T) {
	config, origin, err := configFromEnv(func(string) string { return "" })
	if err != nil || origin != "" {
		t.Fatalf("config %v %q", err, origin)
	}
	got := []any{config.HostLock, config.LockUID, config.ConvergeState}
	want := []any{"/var/lib/personal-cloud/host.lock", 0, "/var/lib/personal-cloud/converge"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("host lock %v", got)
	}
}
