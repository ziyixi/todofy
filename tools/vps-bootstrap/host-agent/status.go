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
	return WriteAtomic(p.Paths.Status, Encode(p.complete(st)), 0o644, p.IDs.Root, p.IDs.DaemonGroup)
}

// complete is the status Publish writes: the protocol, the state a final code is published with, and the time unless
// st already has one. A stored answer keeps its time, so replaying it writes the same bytes again.
func (p Publisher) complete(st Status) Status {
	st.Protocol = Protocol
	if st.Updated == "" {
		clock := p.Clock
		if clock == nil {
			clock = realClock{}
		}
		st.Updated = FormatUpdated(clock.Now())
	}
	if st.Code != "" {
		st.State = StateOf(st.Code)
	}
	return st
}

// StatusFor is the final status of an answer: its code, detail, lockout and what the run knew of the request.
func StatusFor(answer Answer, streak int) Status {
	st := Progress(StateOf(answer.Code), answer, "")
	st.Code = answer.Code
	st.Detail = statusField(detailPattern.MatchString(answer.Detail), answer.Detail)
	st.Lockout = statusField(answer.Lockout == "" || ClassOf(answer.Lockout) == ClassLockout, answer.Lockout)
	st.RetryStreak = max(streak, 0)
	return st
}

// Progress is an intermediate status (received, echoing, converging, confirming) for a request: no code.
func Progress(state string, answer Answer, nonce string) Status {
	st := Status{
		Protocol:  Protocol,
		RequestID: statusField(requestIDPattern.MatchString(answer.RequestID), answer.RequestID),
		RootNonce: statusField(noncePattern.MatchString(nonce), nonce),
		State:     state,
		Target:    statusField(sha256Pattern.MatchString(answer.Target), answer.Target),
	}
	if intent := answer.Intent; intent != nil && statusCounter(intent.Epoch) && statusCounter(intent.Sequence) {
		st.Epoch, st.Sequence = intent.Epoch, intent.Sequence
		st.SourceSHA = statusField(sourcePattern.MatchString(intent.SourceSHA), intent.SourceSHA)
	}
	return st
}

// statusCounter is an epoch or sequence a status can carry: 0 to MaxSafeInteger.
func statusCounter(value int64) bool {
	return value >= 0 && value <= MaxSafeInteger
}

// statusField is value when it has its field's form, else "": a status never carries anything but the contract's forms.
func statusField(ok bool, value string) string {
	if ok {
		return value
	}
	return ""
}

// FormatUpdated is t in UpdatedFormat.
func FormatUpdated(t time.Time) string { return t.UTC().Format(UpdatedFormat) }

// publishBestEffort publishes with the agent's dependencies, ignoring a failed write: the run's line in the journal
// still records the answer.
func (a Agent) publishBestEffort(st Status) {
	_ = Publisher{Paths: a.Paths, IDs: a.IDs, Clock: a.Clock}.Publish(st)
}
