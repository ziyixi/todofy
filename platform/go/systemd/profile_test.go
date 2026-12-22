package systemd

import (
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// objectPath is the bus object of a unit, as systemd's bus_label_escape names it: an ASCII letter, or a digit after the
// first character, stays, and all else is _xx.
func objectPath(unit string) string {
	path := strings.Builder{}
	for index, char := range []byte(unit) {
		letter := char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z'
		if letter || index > 0 && char >= '0' && char <= '9' {
			path.WriteByte(char)
		} else {
			fmt.Fprintf(&path, "_%02x", char)
		}
	}
	return unitPrefix + path.String()
}

// A unit without a grant is APPARMOR_DENIED on a real host, which the tests' bus cannot show. The profile is a host file
// that only an install changes, so it still grants the three units of the tunnel connector the host once ran.
func TestTheProfileGrantsEveryUnitTheProbeReadsAndNoOther(t *testing.T) {
	profile, err := os.ReadFile("../../apparmor/personal-cloud-systemd-observer-v1")
	if err != nil {
		t.Fatal(err)
	}
	grant := regexp.MustCompile(`dbus \(send\) bus=system path=(\S+)\s+interface=org\.freedesktop\.DBus\.Properties member=Get\s`)
	granted := []string{}
	for _, found := range grant.FindAllSubmatch(profile, -1) {
		granted = append(granted, string(found[1]))
	}
	expected := []string{}
	for _, unit := range Units {
		expected = append(expected, objectPath(unit))
	}
	for _, slot := range []string{"", "@a", "@b"} {
		expected = append(expected, objectPath("cloudflared-platform"+slot+".service"))
	}
	slices.Sort(granted)
	slices.Sort(expected)
	if !slices.Equal(granted, expected) {
		t.Errorf("granted %v, read %v", granted, expected)
	}
}
