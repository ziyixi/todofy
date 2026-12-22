package observer

import (
	_ "embed"
	"encoding/json"
)

//go:embed versions.json
var versions []byte

// PinnedK3s is the K3s version that platform/versions.json named when the program was built; a test names another.
var PinnedK3s = pinned(versions)

func pinned(raw []byte) string {
	var pins struct {
		K3s struct {
			Version string `json:"version"`
		} `json:"k3s"`
	}
	if json.Unmarshal(raw, &pins) != nil {
		return ""
	}
	return pins.K3s.Version
}
