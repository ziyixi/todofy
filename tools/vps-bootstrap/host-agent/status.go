package main

import "time"

// Publishing status/status.json (contract "Answers"; fixtures/status-*.json, status.schema.json).

// UpdatedFormat is the status's time format (UTC, whole seconds).
const UpdatedFormat = "2006-01-02T15:04:05Z"

// Publisher writes the status the daemon and the observer read.
type Publisher struct {
	Paths Paths
	IDs   IDs
	Clock Clock
}

// Publish completes st (protocol, updated, the state for a final code) and writes it atomically, root 0644 in the
// daemon's group.
func (p Publisher) Publish(st Status) error {
	// TODO(WP2): st.Protocol = Protocol; st.Updated = p.Clock.Now().UTC().Format(UpdatedFormat); if st.Code != ""
	// { st.State = StateOf(st.Code) }; WriteAtomic(p.Paths.Status, Encode(st), 0o644, p.IDs.Root, p.IDs.Daemon).
	return errNotImplemented
}

// StatusFor is the final status of an answer: its code, detail, lockout and what the run knew of the request.
func StatusFor(answer Answer, streak int) Status {
	// TODO(WP2)
	return Status{}
}

// Progress is an intermediate status (received, echoing, converging, confirming) for a request: no code.
func Progress(state string, answer Answer, nonce string) Status {
	// TODO(WP2)
	return Status{}
}

// FormatUpdated is t in UpdatedFormat.
func FormatUpdated(t time.Time) string { return t.UTC().Format(UpdatedFormat) }

// publishBestEffort publishes with the agent's dependencies, ignoring a failed write: the run's line in the journal
// still records the answer.
func (a Agent) publishBestEffort(st Status) {
	_ = Publisher{Paths: a.Paths, IDs: a.IDs, Clock: a.Clock}.Publish(st)
}
