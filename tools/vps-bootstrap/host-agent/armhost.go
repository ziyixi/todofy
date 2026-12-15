package main

// What the arm reads: the image's own files and the host's facts (contract "Arm").

// ArmImage is the image's bundle as the arm uses it.
type ArmImage struct {
	Bundle    Bundle      // the image's bundle, checked like a request's (ARM_BUNDLE_INVALID)
	Baseline  ArmBaseline // bundle/arm-baseline.json
	Policy    Policy      // bundle/trust-policy.json
	Agent     string      // SHA-256 of bundle/installer/host-agent
	Units     map[string]string
	Config    ArmConfig // from the manifest's profile
	SourceSHA string
	Epoch     int64
	Sequence  int64
}

// HostFacts are the host's state the arm decides on. Digests are "" for an absent file.
type HostFacts struct {
	Marker          string // "absent", "present" or "invalid"
	OSRelease       string // "ubuntu-24.04" or what the host says
	NodeName        string // the K3s configuration's node-name
	CompletionValid bool
	BootstrapValid  bool
	ConvergeState   bool
	Config          ArmConfig         // what the host shows
	Files           map[string]string // category → SHA-256
	Agent           string            // SHA-256 of the installed agent
	Installed       *Installed
	Armed           *ArmMarker
	AgentState      *AgentState // nil when absent or invalid
	AgentStateBad   bool
	ConvergeMarker  *Point
}

// ArmCategoryPaths maps each arm category to its file on the host.
func ArmCategoryPaths(host Paths) map[string]string {
	// TODO(WP4): k3s binary /usr/local/bin/k3s, connector copy under ConnectorBase, the units under SystemdDir, the
	// K3s configuration, the observer profile under AppArmorDir, the agent.
	return nil
}

// ReadArmImage reads and checks the image under dir: the bundle rules through a scan of its files (ARM_BUNDLE_INVALID),
// arm-baseline.json and the units.
func ReadArmImage(dir string) (ArmImage, error) {
	// TODO(WP4)
	return ArmImage{}, errNotImplemented
}

// ReadHostFacts reads the host's facts under host's root; stateRoot comes from the image's profile.
func ReadHostFacts(host Paths, ids IDs, stateRoot string) (HostFacts, error) {
	// TODO(WP4): os-release ID and VERSION_ID; node-name from config.yaml; the completion marker and
	// .bootstrap-state.json (root 0600, schema 1); STATE; the converge marker's (epoch, sequence); every category's
	// FileSHA256; the arm marker, installed.json and agent.json.
	return HostFacts{}, errNotImplemented
}
