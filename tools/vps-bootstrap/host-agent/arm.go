package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

// host-agent arm: arming a host from the bootstrap image (contract "Arm"; fixtures/arm-cases.json).

// Arm modes.
const (
	ArmModeFirst  = "first"
	ArmModeRepair = "repair"
)

// The arm's write steps, named as fixtures/arm-cases.json names them.
const (
	StepDirectories  = "directories"
	StepLock         = "lock"
	StepAgent        = "agent"
	StepPolicy       = "policy"
	StepUnits        = "units"
	StepInstalled    = "installed"
	StepArmed        = "armed"
	StepAgentState   = "agent_state"
	StepStage        = "stage"
	StepReload       = "reload"
	StepEnable       = "enable"
	StepStartPath    = "start_path"
	StepStartRecover = "start_recover"
	StepReport       = "report"
	StepProtocol     = "protocol"
	StepRefusal      = "refusal"
)

// armSystemdSteps are the steps that talk to systemd; a failure there is ARM_SYSTEMD_UNAVAILABLE.
var armSystemdSteps = map[string]bool{StepReload: true, StepEnable: true, StepStartPath: true, StepStartRecover: true}

// Armer arms one host from one image.
type Armer struct {
	Image   string // the bundle image's bundle/ directory (--bundle)
	Host    Paths  // the host's paths under --host-root
	IDs     IDs
	Clock   Clock
	Dial    SystemdDialer
	Socket  string // --systemd
	Scanner BundleScanner

	write hostWriter // every change on the host; nil is the host's file system as root
	lock  *armLock   // the host lock while the arm holds it
	now   time.Time  // the arm's one reading of the clock
}

// ArmOutcome is what an arm did: its code, the steps it ran in order, and the report or refusal it wrote.
type ArmOutcome struct {
	Code    string
	Detail  string // the check, step or rule behind a code other than ARMED and REARMED
	Mode    string
	Steps   []string
	Report  *ArmReport
	Refusal *ArmRefusal
}

// armLine is the arm's one output line: no path or file content.
type armLine struct {
	Code          string `json:"code"`
	Detail        string `json:"detail"`
	Event         string `json:"event"`
	FloorEpoch    int64  `json:"floor_epoch"`
	FloorSequence int64  `json:"floor_sequence"`
	Mode          string `json:"mode"`
	Sequence      int64  `json:"sequence"`
}

// ArmEvent names the arm's output line.
const ArmEvent = "host_arm"

// cmdArm parses --bundle, --host-root and --systemd, runs the arm and prints its outcome as one line (code, mode,
// sequence, floor; no file content). Exit 0 armed, 1 refused, 2 usage, 3 retryable.
func cmdArm(ctx context.Context, args []string, stdout io.Writer, getenv func(string) string) int {
	flags := flag.NewFlagSet("arm", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	bundle := flags.String("bundle", "", "the image's bundle/ directory")
	hostRoot := flags.String("host-root", "", "where the host's root is mounted")
	socket := flags.String("systemd", "", "the host manager's private socket")
	if flags.Parse(args) != nil || flags.NArg() != 0 || !filepath.IsAbs(*bundle) || !filepath.IsAbs(*hostRoot) ||
		!socketPathPattern.MatchString(*socket) {
		fmt.Fprintln(os.Stderr, usage)
		return exitUsage
	}
	armer := Armer{
		Image: *bundle, Host: PathsUnder(*hostRoot), IDs: HostIDs, Clock: realClock{}, Dial: DialSystemd,
		Socket: *socket, Scanner: tarScanner{CheckPolicy: CheckBundlePolicy},
	}
	outcome := armer.Arm(ctx)
	line := armLine{Code: outcome.Code, Detail: outcome.Detail, Event: ArmEvent, Mode: outcome.Mode}
	if report := outcome.Report; report != nil {
		line.Sequence, line.FloorEpoch, line.FloorSequence = report.Sequence, report.FloorEpoch, report.FloorSequence
	} else if outcome.Refusal != nil {
		line.Sequence = outcome.Refusal.Sequence
	}
	_, _ = stdout.Write(Encode(line))
	return armExit(outcome.Code)
}

// armExit is the exit status of an arm's code.
func armExit(code string) int {
	switch ClassOf(code) {
	case ClassSuccess:
		return exitOK
	case ClassRetryable:
		return exitRetryable
	}
	return exitRefused
}

// Arm runs the matrix: lock (taken before the checks when the lock file exists), mode from the marker, the first
// arm's checks, then the writes in order, each idempotent, never replacing what a higher (epoch, sequence) installed
// and never lowering the floor.
func (a Armer) Arm(ctx context.Context) ArmOutcome {
	a.now, a.lock = a.Clock.Now().UTC(), &armLock{}
	defer a.lock.release()
	outcome := ArmOutcome{Mode: ArmModeFirst, Steps: []string{}}
	if armExists(a.Host.Marker) {
		outcome.Mode = ArmModeRepair
	}
	if armExists(a.Host.HostLock) {
		if err := a.takeLock(); err != nil {
			return outcome.failed(err)
		}
	}
	image, facts, err := a.read()
	if err != nil {
		return outcome.failed(err)
	}
	if outcome.Mode == ArmModeFirst {
		if refusal := a.firstArmChecks(facts, image); refusal != nil {
			return a.refused(outcome, refusal)
		}
	}
	steps, err := a.writeArm(ctx, outcome.Mode, facts, image)
	outcome.Steps = steps
	if err != nil {
		return outcome.failed(err)
	}
	report := a.plan(outcome.Mode, facts, image).Report
	outcome.Code, outcome.Report = CodeArmed, &report
	if outcome.Mode == ArmModeRepair {
		outcome.Code = CodeRearmed
	}
	return outcome
}

// failed is the outcome for err; an error that is not one of the arm's codes is ARM_HOST_STATE_INVALID.
func (o ArmOutcome) failed(err error) ArmOutcome {
	o.Code, o.Detail = codeOf(err)
	if info, ok := Codes[o.Code]; !ok || info.Side != "arm" {
		o.Code, o.Detail = CodeArmHostStateInvalid, "unexpected"
	}
	return o
}

// read reads the image, then the host's facts with the image's state root; a marker that is not the protocol line,
// or a marker without root's arm records, is ARM_HOST_STATE_INVALID.
func (a Armer) read() (ArmImage, HostFacts, error) {
	scanner := a.Scanner
	if scanner == nil {
		scanner = tarScanner{CheckPolicy: CheckBundlePolicy}
	}
	image, err := readArmImage(a.Image, scanner)
	if err != nil {
		return image, HostFacts{}, err
	}
	facts, err := ReadHostFacts(a.Host, a.IDs, image.Config.StateRoot)
	switch {
	case err != nil:
		return image, facts, err
	case facts.Marker == MarkerInvalid:
		return image, facts, refuse(CodeArmHostStateInvalid, "marker")
	case facts.Marker == MarkerPresent && facts.Armed == nil:
		return image, facts, refuse(CodeArmHostStateInvalid, "armed")
	}
	return image, facts, checkInstalledPolicy(a.Host, a.IDs, image.Policy)
}

// checkInstalledPolicy keeps a host's trust policy kind and epoch: with a policy installed, the image's must be of
// its kind (else ARM_BUNDLE_INVALID, policy_kind) and not of a lower epoch (policy_epoch), so no arm turns a production
// host into one that trusts drill tokens, or the reverse. An installed policy that does not read as root's valid
// policy is ARM_HOST_STATE_INVALID (policy): the arm never guesses which kind a host trusts.
func checkInstalledPolicy(host Paths, ids IDs, image Policy) error {
	if !armExists(host.AgentPolicy) {
		return nil
	}
	installed, err := ReadInstalledPolicy(host, ids)
	switch {
	case err != nil:
		return refuse(CodeArmHostStateInvalid, DetailPolicy)
	case installed.Kind != image.Kind:
		return refuse(CodeArmBundleInvalid, DetailPolicyKind)
	case image.Epoch < installed.Epoch:
		return refuse(CodeArmBundleInvalid, DetailPolicyEpoch)
	}
	return nil
}

// armLock is the host lock while the arm holds it.
type armLock struct{ file *os.File }

// release lets the lock go (closing its descriptor); a lock not held is left alone.
func (l *armLock) release() {
	if l.file != nil {
		l.file.Close()
		l.file = nil
	}
}

// takeLock takes the host lock: held elsewhere is ARM_HOST_BUSY, anything else wrong ARM_HOST_LOCK_INVALID.
func (a Armer) takeLock() error {
	file, err := LockHost(a.Host.HostLock, a.IDs)
	if err != nil {
		if code, _ := codeOf(err); code == CodeHostBusy {
			return refuse(CodeArmHostBusy, "lock")
		}
		return refuse(CodeArmHostLockInvalid, "lock")
	}
	a.lock.file = file
	return nil
}

// refused writes a first arm's refusal, and nothing else.
func (a Armer) refused(outcome ArmOutcome, refusal *ArmRefusal) ArmOutcome {
	outcome.Code, outcome.Refusal = refusal.Code, refusal
	w, layout := a.writer(), a.Host.Layout(a.IDs)
	err := a.ensureParent(a.Host.Control)
	for _, spec := range layout {
		if err == nil && (spec.Path == a.Host.Control || spec.Path == a.Host.StatusDir) {
			err = w.Dir(spec)
		}
	}
	if err == nil {
		err = w.File(a.Host.ArmRefusal, Encode(*refusal), 0o644, a.IDs.Root, a.IDs.DaemonGroup)
	}
	if err != nil {
		return outcome.failed(refuse(CodeArmWriteFailed, StepRefusal))
	}
	outcome.Steps = []string{StepRefusal}
	return outcome
}

// firstArmChecks are the first arm's checks in the contract's order; the first failing one is the refusal, with
// every unknown file of its category listed (ARM_BASELINE_UNKNOWN before ARM_NODE_ADDRESS_REVIEW_REQUIRED).
func (a Armer) firstArmChecks(facts HostFacts, image ArmImage) *ArmRefusal {
	code := ""
	switch {
	case facts.OSRelease != SupportedOS:
		code = CodeArmOS
	case facts.NodeName == "" || facts.NodeName != image.Config.NodeKey:
		code = CodeArmNode
	case !facts.CompletionValid:
		code = CodeArmCompletion
	case !facts.BootstrapValid:
		code = CodeArmBootstrapState
	case facts.ConvergeState:
		code = CodeArmConvergeState
	case facts.Config != image.Config:
		code = CodeArmConfig
	}
	if code != "" {
		return a.refusal(code, nil, image)
	}
	if refused := baselineRefused(facts, image); len(refused) > 0 {
		return a.refusal(CodeArmBaselineUnknown, refused, image)
	}
	if refused := nodeAddressRefused(facts, image); len(refused) > 0 {
		return a.refusal(CodeArmNodeAddress, refused, image)
	}
	return nil
}

// refusal is status/arm-refusal.json for code: the refused files sorted by category.
func (a Armer) refusal(code string, refused []RefusedFile, image ArmImage) *ArmRefusal {
	sort.Slice(refused, func(i, j int) bool { return refused[i].Category < refused[j].Category })
	if refused == nil {
		refused = []RefusedFile{}
	}
	return &ArmRefusal{
		Code: code, Protocol: Protocol, Refused: refused, Sequence: image.Sequence, SourceSHA: image.SourceSHA,
		Updated: FormatUpdated(a.now),
	}
}

// refusedFile names one refused file; a digest that is not public, or that the arm could not take, is left empty.
func refusedFile(category, digest string) RefusedFile {
	if !armCategories[category].Public || digest == digestUnreadable {
		digest = ""
	}
	return RefusedFile{Category: category, SHA256: digest}
}

// nodeAddressCategories are the files a first arm checks as renderings after the baseline.
var nodeAddressCategories = map[string]bool{CategoryK3sConfig: true, CategoryK3sUnit: true}

// baselineRefused are the files no baseline accepts: a required file that is missing, one the baseline does not
// list, no connector unit in either form, and an agent that is neither the image's bytes nor those installed.json
// records.
func baselineRefused(facts HostFacts, image ArmImage) []RefusedFile {
	var refused []RefusedFile
	for category, spec := range armCategories {
		digest := facts.Files[category]
		switch {
		case category == CategoryAgentBinary:
		case digest == "":
			if spec.Required {
				refused = append(refused, refusedFile(category, ""))
			}
		case nodeAddressCategories[category]:
		case !slices.Contains(image.Baseline.Accepted[category], digest):
			refused = append(refused, refusedFile(category, digest))
		}
	}
	if facts.Files[CategoryLegacyUnit] == "" && facts.Files[CategorySlotUnit] == "" {
		refused = append(refused, refusedFile(CategoryLegacyUnit, ""), refusedFile(CategorySlotUnit, ""))
	}
	if agentUnknown(facts, image) {
		refused = append(refused, refusedFile(CategoryAgentBinary, facts.Agent))
	}
	return refused
}

// agentUnknown is an agent in place that is neither the image's bytes nor the bytes installed.json records.
func agentUnknown(facts HostFacts, image ArmImage) bool {
	switch {
	case facts.Agent == "", facts.Agent == image.Agent:
		return false
	case facts.Installed != nil && facts.Agent == facts.Installed.Files["agent"]:
		return false
	}
	return true
}

// nodeAddressRefused are K3s's unit and configuration when they are not an accepted rendering (the bundle's, or its
// form before the fixed node address).
func nodeAddressRefused(facts HostFacts, image ArmImage) []RefusedFile {
	var refused []RefusedFile
	for category := range nodeAddressCategories {
		digest := facts.Files[category]
		if digest != "" && !slices.Contains(image.Baseline.Accepted[category], digest) {
			refused = append(refused, refusedFile(category, digest))
		}
	}
	return refused
}

// ArmFloor is the floor an arm records: the largest of the image's, the agent's, the arm marker's and the converge
// marker's (epoch, sequence).
func ArmFloor(image Point, agent, armed, marker *Point) Point {
	floor := image
	for _, point := range []*Point{agent, armed, marker} {
		if point != nil && Less(floor.Epoch, floor.Sequence, point.Epoch, point.Sequence) {
			floor = *point
		}
	}
	return floor
}

// armPlan is everything one arm writes, decided before the first write.
type armPlan struct {
	Steps     []string
	Image     ArmImage
	Installed Installed
	Marker    ArmMarker
	State     AgentState // an armed host's agent.json
	Report    ArmReport
}

// plan decides the arm's writes from the mode, the host's facts and the image.
func (a Armer) plan(mode string, facts HostFacts, image ArmImage) armPlan {
	install := facts.Installed == nil ||
		!Less(image.Epoch, image.Sequence, facts.Installed.Epoch, facts.Installed.Sequence)
	floor := ArmFloor(Point{Epoch: image.Epoch, Sequence: image.Sequence, SourceSHA: image.SourceSHA},
		agentFloorPoint(facts), armedFloorPoint(facts), facts.ConvergeMarker)
	plan := armPlan{Image: image, Installed: imageInstalled(image), Marker: armMarker(mode, facts, image, floor)}
	cleared, stage := []string{}, false
	if mode == ArmModeRepair {
		plan.State, cleared, stage = repairState(facts, image, a.now)
	}
	plan.Steps = armSteps(mode, install, stage, mode == ArmModeRepair && facts.ConvergeState)
	plan.Report = ArmReport{
		Cleared: cleared, Epoch: image.Epoch, FloorEpoch: floor.Epoch, FloorSequence: floor.Sequence, Mode: mode,
		Protocol: Protocol, Sequence: image.Sequence, SourceSHA: image.SourceSHA, Unverified: plan.Marker.Unverified,
		Updated: FormatUpdated(a.now),
	}
	return plan
}

// armSteps are the write steps in the contract's order.
func armSteps(mode string, install, stage, recover bool) []string {
	steps := []string{StepDirectories, StepLock}
	if install {
		steps = append(steps, StepAgent, StepPolicy, StepUnits, StepInstalled)
	}
	steps = append(steps, StepArmed)
	if mode == ArmModeRepair {
		steps = append(steps, StepAgentState)
	}
	if stage {
		steps = append(steps, StepStage)
	}
	steps = append(steps, StepReload, StepEnable, StepStartPath)
	if recover {
		steps = append(steps, StepStartRecover)
	}
	return append(steps, StepReport, StepProtocol)
}

// agentFloorPoint is agent.json's floor, if it has one.
func agentFloorPoint(facts HostFacts) *Point {
	if facts.AgentState == nil || (facts.AgentState.Floor.Epoch == 0 && facts.AgentState.Floor.Sequence == 0) {
		return nil
	}
	floor := facts.AgentState.Floor
	return &Point{Epoch: floor.Epoch, Sequence: floor.Sequence, SourceSHA: floor.SourceSHA}
}

// armedFloorPoint is armed.json's floor, if there is one.
func armedFloorPoint(facts HostFacts) *Point {
	if facts.Armed == nil {
		return nil
	}
	return &Point{Epoch: facts.Armed.FloorEpoch, Sequence: facts.Armed.FloorSequence}
}

// imageInstalled is installed.json for the image's agent, policy and units.
func imageInstalled(image ArmImage) Installed {
	return Installed{
		Epoch: image.Epoch, Protocol: Protocol, Sequence: image.Sequence, SourceSHA: image.SourceSHA,
		Files: map[string]string{
			"agent": image.Agent, "policy": image.PolicySHA256, "path_unit": image.Units[PathUnit],
			"service_unit": image.Units[ServiceUnit], "recover_unit": image.Units[RecoverUnit],
		},
	}
}

// armMarker is armed.json: a first arm records the baseline it saw, an armed host keeps its first arm's records;
// both record the image and the floor.
func armMarker(mode string, facts HostFacts, image ArmImage, floor Point) ArmMarker {
	marker := ArmMarker{
		Baseline: map[string]string{}, CompletionMarkerSHA256: facts.CompletionSHA256, Config: image.Config,
		Epoch: image.Epoch, FloorEpoch: floor.Epoch, FloorSequence: floor.Sequence,
		InstallSourceSHA: facts.InstallSourceSHA, Mode: mode, Protocol: Protocol, Sequence: image.Sequence,
		SourceSHA: image.SourceSHA, Unverified: slices.Clone(armUnverified),
	}
	for category, digest := range facts.Files {
		if digest != "" && digest != digestUnreadable {
			marker.Baseline[category] = digest
		}
	}
	if armed := facts.Armed; mode == ArmModeRepair && armed != nil {
		marker.CompletionMarkerSHA256, marker.Config = armed.CompletionMarkerSHA256, armed.Config
		marker.InstallSourceSHA = armed.InstallSourceSHA
		if armed.Baseline != nil {
			marker.Baseline = armed.Baseline
		}
		if armed.Unverified != nil {
			marker.Unverified = armed.Unverified
		}
	}
	return marker
}

// repairState is an armed host's agent.json after the arm: rebuilt when it did not parse (its floor from the
// converge marker), budgets reset, and the lockouts an arm clears cleared, with what each needs to go on: one more
// retained-stage rollback, or the image's bundle staged for one rollback. STATE that no pending run of the agent's is
// left to roll back (a rebuilt state, or STATE a converge outside the agent left) has the image's bundle staged for
// the recovery's one rollback too. It gives the lockouts cleared and whether the image is staged.
func repairState(facts HostFacts, image ArmImage, now time.Time) (AgentState, []string, bool) {
	cleared, state := []string{}, NewAgentState()
	switch {
	case facts.AgentStateBad:
		cleared = append(cleared, CodeHostStateInvalid)
		if marker := facts.ConvergeMarker; marker != nil {
			state.Floor = Floor{Epoch: marker.Epoch, Sequence: marker.Sequence, SourceSHA: marker.SourceSHA}
		}
	case facts.AgentState != nil:
		state = *facts.AgentState
	}
	state.ResetBudgets()
	stage := false
	if slices.Contains(LockoutsArmClears, state.Lockout) {
		cleared = append(cleared, state.Lockout)
		switch {
		case state.Lockout == CodeRollbackIncomplete && state.Pending != nil:
			pending := *state.Pending
			pending.RollbackTried = false
			state.Pending = &pending
		case state.Lockout == CodeStageMissing && facts.ConvergeState:
			state.Pending, stage = armPending(state.Pending, image, now), true
		}
		state.Lockout = ""
	}
	if state.Lockout == "" && facts.ConvergeState && state.Pending == nil {
		state.Pending, stage = armPending(nil, image, now), true
	}
	sort.Strings(cleared)
	return state, cleared, stage
}

// armPending is the pending run whose stage the image's bundle replaces: the interrupted run's own request and
// place when the record names one.
func armPending(existing *PendingRun, image ArmImage, now time.Time) *PendingRun {
	pending := PendingRun{
		BundleSHA256: image.Intent.BundleSHA256, Epoch: image.Epoch, Sequence: image.Sequence,
		SourceSHA: image.SourceSHA, Started: FormatUpdated(now), Target: image.Bundle.Target,
	}
	if existing != nil {
		pending = *existing
	}
	pending.Stage, pending.ManifestSHA256, pending.RollbackTried = armStageName(image), image.ManifestSHA256, false
	return &pending
}

// armStageName is the stage the arm puts its image's bundle in.
func armStageName(image ArmImage) string { return "arm-" + strconv.FormatInt(image.Sequence, 10) }

// writeArm runs the write steps for mode and records each step's name; it stops at the first failure
// (ARM_WRITE_FAILED, or ARM_SYSTEMD_UNAVAILABLE for the systemd steps).
func (a Armer) writeArm(ctx context.Context, mode string, facts HostFacts, image ArmImage) ([]string, error) {
	plan := a.plan(mode, facts, image)
	session := &armSession{}
	defer session.close()
	steps := []string{}
	for _, step := range plan.Steps {
		if err := a.runStep(ctx, step, plan, session); err != nil {
			return steps, armStepFailure(step, err)
		}
		steps = append(steps, step)
	}
	return steps, nil
}

// armStepFailure is a failed step's code: the lock's and the image's own codes stand, systemd's steps are
// ARM_SYSTEMD_UNAVAILABLE, every other ARM_WRITE_FAILED; the detail names the step.
func armStepFailure(step string, err error) error {
	switch code, _ := codeOf(err); {
	case code == CodeArmHostBusy, code == CodeArmHostLockInvalid, code == CodeArmBundleInvalid:
		return err
	case armSystemdSteps[step]:
		return refuse(CodeArmSystemd, step)
	}
	return refuse(CodeArmWriteFailed, step)
}

// armSession is the arm's one systemd session, dialled at its first systemd step.
type armSession struct{ systemd Systemd }

func (s *armSession) close() {
	if s.systemd != nil {
		s.systemd.Close()
	}
}

// runStep runs one write step.
func (a Armer) runStep(ctx context.Context, step string, plan armPlan, session *armSession) error {
	w, root, rootGroup, daemonGroup := a.writer(), a.IDs.Root, a.IDs.RootGroup, a.IDs.DaemonGroup
	switch step {
	case StepDirectories:
		return a.writeDirectories()
	case StepLock:
		return a.writeLock()
	case StepAgent:
		return a.install(plan.Image, imageAgent, a.Host.AgentBinary, 0o755)
	case StepPolicy:
		return a.install(plan.Image, imagePolicy, a.Host.AgentPolicy, 0o644)
	case StepUnits:
		return a.installUnits(plan.Image)
	case StepInstalled:
		return w.File(a.Host.Installed, Encode(plan.Installed), 0o600, root, rootGroup)
	case StepArmed:
		return w.File(a.Host.Armed, Encode(plan.Marker), 0o600, root, rootGroup)
	case StepAgentState:
		return w.File(a.Host.AgentState, Encode(plan.State), 0o600, root, rootGroup)
	case StepStage:
		return a.stageImage(plan.Image)
	case StepReport:
		if err := w.File(a.Host.ArmReport, Encode(plan.Report), 0o644, root, daemonGroup); err != nil {
			return err
		}
		return w.Remove(a.Host.ArmRefusal) // an earlier refusal no longer stands
	case StepProtocol:
		return w.File(a.Host.Marker, []byte(Protocol+"\n"), 0o644, root, daemonGroup)
	}
	return a.systemdStep(ctx, step, session)
}

// systemdStep runs one systemd step on the session, dialling it first if needed. Before it queues the recovery, the
// arm lets the host lock go: the recovery takes it itself, and what the arm writes after it (arm.json, the marker)
// is nothing the recovery writes.
func (a Armer) systemdStep(ctx context.Context, step string, session *armSession) error {
	if session.systemd == nil {
		systemd, err := a.Dial(ctx, a.Socket)
		if err != nil {
			return err
		}
		session.systemd = systemd
	}
	systemd := session.systemd
	switch step {
	case StepReload:
		return systemd.Reload(ctx)
	case StepEnable:
		return systemd.Enable(ctx, []string{PathUnit, RecoverUnit})
	case StepStartPath:
		return systemd.Start(ctx, PathUnit)
	case StepStartRecover:
		a.lock.release() // the recovery oneshot runs as long as its rollback does and answers in status.json itself
		return systemd.Queue(ctx, RecoverUnit)
	}
	return refuse(CodeArmWriteFailed, "unknown_step")
}

// writeDirectories creates the host-converge directories with their owners and modes (and their parent when a host
// lacks it).
func (a Armer) writeDirectories() error {
	if err := a.ensureParent(a.Host.Control); err != nil {
		return err
	}
	for _, spec := range a.Host.Layout(a.IDs) {
		if err := a.writer().Dir(spec); err != nil {
			return err
		}
	}
	return nil
}

// writeLock creates the host lock (root's empty 0644 file) when it is missing and takes it if the arm does not
// hold it yet.
func (a Armer) writeLock() error {
	if a.lock.file != nil {
		return nil
	}
	if err := a.writer().Create(a.Host.HostLock, 0o644, a.IDs.Root, a.IDs.RootGroup); err != nil {
		return err
	}
	return a.takeLock()
}

// ensureParent creates path's parent, root's 0755, when it is missing; a deeper missing directory fails.
func (a Armer) ensureParent(path string) error {
	parent := filepath.Dir(path)
	if armExists(parent) {
		return nil
	}
	return a.writer().Dir(dirSpec{Path: parent, UID: a.IDs.Root, GID: a.IDs.RootGroup, Mode: 0o755})
}

// install writes one of the image's files to dest, root's, after checking its digest again.
func (a Armer) install(image ArmImage, rel, dest string, mode os.FileMode) error {
	data, _, err := verifiedImageFile(image, rel)
	if err != nil {
		return err
	}
	if err := a.ensureParent(dest); err != nil {
		return err
	}
	return a.writer().File(dest, data, mode, a.IDs.Root, a.IDs.RootGroup)
}

// installUnits writes the agent's three units.
func (a Armer) installUnits(image ArmImage) error {
	for _, unit := range []string{PathUnit, RecoverUnit, ServiceUnit} {
		if err := a.install(image, imageUnits[unit], filepath.Join(a.Host.SystemdDir, unit), 0o644); err != nil {
			return err
		}
	}
	return nil
}

// stageImage stages the image's bundle as the agent stages a request's (StageBundle, named arm-<sequence>), from the
// image's tar written to an unnamed file in state/stage/: the stage is checked against the same size and digest the
// scan saw, and a retained-stage rollback rehashes it like any other.
func (a Armer) stageImage(image ArmImage) error {
	stageDir := dirSpec{Path: a.Host.StageDir, UID: a.IDs.Root, GID: a.IDs.RootGroup, Mode: 0o700}
	if err := a.writer().Dir(stageDir); err != nil {
		return err
	}
	source, err := os.CreateTemp(a.Host.StageDir, ".arm-*.tar")
	if err != nil {
		return err
	}
	defer source.Close()
	if err := os.Remove(source.Name()); err != nil {
		return err
	}
	if err := writeImageTar(image.Dir, source); err != nil {
		return err
	}
	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return err
	}
	_, err = StageBundle(a.Host, a.IDs, StageRequest{
		Name: armStageName(image), Source: source, IntentRaw: CanonicalIntent(image.Intent), Intent: image.Intent,
		Installed: image.Policy, CheckPolicy: CheckBundlePolicy,
	})
	return err
}

// hostWriter makes every change the arm makes on the host, so the arm runs against a temporary root in tests.
type hostWriter interface {
	// Dir creates spec's directory when it is missing (never through a link) and gives it spec's owner and mode.
	Dir(spec dirSpec) error
	// File replaces path in one rename with data, owned uid:gid with mode.
	File(path string, data []byte, mode os.FileMode, uid, gid int) error
	// Create creates path empty, owned uid:gid with mode, unless something is there already.
	Create(path string, mode os.FileMode, uid, gid int) error
	// Remove removes path and anything below it; missing is fine.
	Remove(path string) error
}

// writer is the arm's hostWriter: the host's file system unless a test set one.
func (a Armer) writer() hostWriter {
	if a.write != nil {
		return a.write
	}
	return fsWriter{chown: (*os.File).Chown}
}

// fsWriter is hostWriter on the file system; chown sets an open file's owner (tests record it instead).
type fsWriter struct {
	chown func(file *os.File, uid, gid int) error
}

// armOpenDir opens a directory without following a link.
const armOpenDir = os.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

func (w fsWriter) Dir(spec dirSpec) error {
	if err := os.Mkdir(spec.Path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	dir, err := os.OpenFile(spec.Path, armOpenDir, 0)
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := w.chown(dir, spec.UID, spec.GID); err != nil {
		return err
	}
	return dir.Chmod(os.FileMode(spec.Mode))
}

func (w fsWriter) File(path string, data []byte, mode os.FileMode, uid, gid int) error {
	dir := filepath.Dir(path)
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(path)+".arm-*")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name) // nothing is left there after the rename
	err = w.fill(temporary, data, mode, uid, gid)
	if closeErr := temporary.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err != nil {
		return err
	}
	return armSyncDir(dir)
}

// fill writes a temporary file's content, owner and mode, and syncs it.
func (w fsWriter) fill(file *os.File, data []byte, mode os.FileMode, uid, gid int) error {
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := w.chown(file, uid, gid); err != nil {
		return err
	}
	if err := file.Chmod(mode); err != nil {
		return err
	}
	return file.Sync()
}

func (w fsWriter) Create(path string, mode os.FileMode, uid, gid int) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer file.Close()
	if err := w.chown(file, uid, gid); err != nil {
		return err
	}
	if err := file.Chmod(mode); err != nil {
		return err
	}
	return armSyncDir(filepath.Dir(path))
}

func (fsWriter) Remove(path string) error { return os.RemoveAll(path) }

// armSyncDir syncs a directory after a rename or a new entry in it.
func armSyncDir(path string) error {
	dir, err := os.OpenFile(path, armOpenDir, 0)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
