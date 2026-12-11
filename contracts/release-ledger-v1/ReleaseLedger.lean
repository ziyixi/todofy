/-!
# release-ledger: what the VPS release daemon's ledger may do

The release daemon (`platform/src/personal_cloud/deployment`) keeps every release in one SQLite ledger
(`store.py`'s `Store`) before it touches the cluster. The controller works on the ledger's active release one
checkpoint at a time; Actions creates and resumes releases; reconciliation repairs from the newest ready one. This
file states, once, what that ledger must do, and proves what it buys:

1. **The interface** (`step`): for each call (create, a controller checkpoint, hold, resume, reconcile) the answer
   and the ledger after it. Implementations replay the exported traces (`cases.json`, written by `main` below) and
   must give the same answer and the same ledger after every call.
2. **The guarantees**, for every sequence of calls from an empty ledger: every release but the newest is ready
   (`run_settled`), so at most one is ever unfinished (`run_one_outstanding`); a ready release stays ready with the
   body it was created with (`ready_stays`, `bodies_frozen`); the release a workload counts as deployed changes only
   when a release finishes (`accepted_stable`), and the release that finishes is the newest one (`finish_newest`),
   so the deployed release never moves back to an older one; a retried creation changes nothing (`create_replay`).
3. **Teeth**: `main` refuses to write the cases unless each broken ledger in `flaws` answers differently on one of
   them.

The premise the ledger cannot check itself: only the controller writes checkpoints, and only to `Store.active()`'s
release (`Controller.step`). Core library only.
-/
namespace Contracts.Release

/-! ## 1. The interface -/

inductive Phase where
  | accepted | draining | frozen | applying | verifying | ready | held | failed
  deriving DecidableEq, Repr

def Phase.name : Phase → String
  | .accepted => "accepted" | .draining => "draining" | .frozen => "frozen" | .applying => "applying"
  | .verifying => "verifying" | .ready => "ready" | .held => "held" | .failed => "failed"

/-- The controller is working on it: `Store.active()` is the first such release. -/
def Phase.working : Phase → Bool
  | .ready | .held | .failed => false
  | _ => true

/-- Stopped for an explicit resume. -/
def Phase.stopped : Phase → Bool
  | .held | .failed => true
  | _ => false

/-- The phases a controller checkpoint writes before `ready`. -/
inductive Work where
  | draining | frozen | applying | verifying
  deriving DecidableEq, Repr

def Work.phase : Work → Phase
  | .draining => .draining | .frozen => .frozen | .applying => .applying | .verifying => .verifying

/-- What a release deploys: its creation identity, its workloads (0 Newsletter, 1 the platform runtime, 2 the Codex
gateway) and one source. The ledger stores it frozen. -/
structure Body where
  req : Nat
  workloads : List Nat
  source : Nat
  deriving DecidableEq, Repr

structure Release where
  id : Nat
  body : Body
  phase : Phase
  checkpoint : String
  revision : Nat
  /-- The ready release a repair was planned from (`source_release`). -/
  base : Option Nat
  deriving DecidableEq, Repr

/-- The ledger: releases in insertion order and the receipts that make each call safe to retry. -/
structure Ledger where
  releases : List Release := []
  /-- Creation identity ↦ release. -/
  creates : List (Nat × Nat) := []
  /-- Continuation identity ↦ (release, revision it named). -/
  resumes : List (Nat × Nat × Nat) := []
  /-- Reconciliation identity ↦ ((release, revision) it named, release it answered). -/
  repairs : List (Nat × (Nat × Nat) × Nat) := []

inductive Event where
  /-- Actions asks for a new release `id` with creation identity `req`. -/
  | create (id req : Nat) (workloads : List Nat) (source : Nat)
  /-- The controller checkpoints the active release. -/
  | advance (w : Work) (checkpoint : String)
  /-- The controller's last checkpoint: verified, `ready`. -/
  | finish
  /-- The controller stops the active release, `failed` or `held`, at its checkpoint. -/
  | hold (failed : Bool)
  /-- Actions continues a stopped release, naming the revision it read (its etag). -/
  | resume (id revision req : Nat)
  /-- A reconciliation naming the newest release and its revision; `repair` is the plan's new targets, if any. -/
  | reconcile (req name revision : Nat) (repair : Option (List Nat × Nat))

inductive Outcome where
  | ok (id : Nat)
  | error (reason : String)
  deriving DecidableEq, Repr

namespace Ledger

def find (l : Ledger) (id : Nat) : Option Release := l.releases.find? (·.id == id)

/-- Some release is not ready: a new one must wait. -/
def outstanding (l : Ledger) : Bool := l.releases.any (·.phase != .ready)

def active (l : Ledger) : Option Release := l.releases.find? (·.phase.working)

def latest (l : Ledger) : Option Release := l.releases.getLast?

/-- The `UPDATE … WHERE identity = ?` the store runs, on the releases whose phase `ok` admits. -/
def change (l : Ledger) (id : Nat) (ok : Phase → Bool) (f : Release → Release) : Ledger :=
  { l with releases := l.releases.map fun r => if r.id == id && ok r.phase then f r else r }

/-- What a workload counts as deployed: the newest release, among those `done` admits, that names it
(`Store.accepted_targets` over ready releases). -/
def deployedBy (done : Release → Bool) (l : Ledger) (w : Nat) : Option Nat :=
  ((l.releases.filter fun r => done r && r.body.workloads.contains w).getLast?).map (·.body.source)

def accepted (l : Ledger) (w : Nat) : Option Nat := l.deployedBy (·.phase == .ready) w

/-- `Store.create`: a retry with the same body answers the same release; a different body, or a creation identity
already used, is a conflict; a new release waits until none is outstanding. -/
def create (l : Ledger) (id req : Nat) (ws : List Nat) (src : Nat) : Outcome × Ledger :=
  match l.find id with
  | some r => if r.body = ⟨req, ws, src⟩ then (.ok id, l) else (.error "RELEASE_CONFLICT", l)
  | none =>
    if l.creates.any (·.1 == req) then (.error "RELEASE_CONFLICT", l)
    else if l.outstanding then (.error "RELEASE_HELD", l)
    else (.ok id, { l with releases := l.releases ++ [⟨id, ⟨req, ws, src⟩, .accepted, "suspend", 1, none⟩],
                           creates := l.creates ++ [(req, id)] })

/-- `Store.checkpoint` on `Store.active()`'s release, as `Controller.step` calls it: a new phase, and a new
checkpoint unless it stops (`_hold` keeps the checkpoint it stopped at). -/
def checkpointed (l : Ledger) (phase : Phase) (cp : Option String) : Outcome × Ledger :=
  match l.active with
  | some a => (.ok a.id, l.change a.id Phase.working fun r =>
      { r with phase := phase, checkpoint := cp.getD r.checkpoint, revision := r.revision + 1 })
  | none => (.error "IDLE", l)

/-- `Store.resume`: a retried continuation answers the same; otherwise only a stopped release, at the revision the
caller read, goes back to `accepted` at the checkpoint it stopped at. -/
def resume (l : Ledger) (id rev req : Nat) : Outcome × Ledger :=
  match l.resumes.find? (·.1 == req) with
  | some (_, rid, rrev) => if rid == id && rrev == rev then (.ok id, l) else (.error "RESUME_CONFLICT", l)
  | none =>
    match l.find id with
    | none => (.error "RELEASE_NOT_FOUND", l)
    | some r =>
      if r.revision != rev then (.error "ETAG_MISMATCH", l)
      else if !r.phase.stopped then (.error "RELEASE_NOT_HELD", l)
      else (.ok id, { l.change id Phase.stopped (fun r => { r with phase := .accepted, revision := r.revision + 1 })
                      with resumes := l.resumes ++ [(req, id, rev)] })

/-- `Store.reconcile`: a retried reconciliation answers the same; otherwise it must name the newest release at its
current revision, that release must be ready and none outstanding (`held` says so; a broken ledger skips it), and a
repair appends a new release planned from it. -/
def reconcile (l : Ledger) (held : Bool) (req name rev : Nat) (repair : Option (List Nat × Nat)) :
    Outcome × Ledger :=
  match l.repairs.find? (·.1 == req) with
  | some (_, input, rid) => if input == (name, rev) then (.ok rid, l) else (.error "RECONCILE_CONFLICT", l)
  | none =>
    match l.latest with
    | none => (.error "RECONCILE_PLAN_CHANGED", l)
    | some s =>
      if s.id != name || s.revision != rev then (.error "RECONCILE_PLAN_CHANGED", l)
      else if held && (s.phase != .ready || l.outstanding) then (.error "RELEASE_HELD", l)
      else
        match repair with
        | none => (.ok s.id, { l with repairs := l.repairs ++ [(req, (name, rev), s.id)] })
        | some (ws, src) =>
          if (l.find req).isSome || l.creates.any (·.1 == req) then (.error "RECONCILE_CONFLICT", l)
          else (.ok req, { l with
            releases := l.releases ++ [⟨req, ⟨req, ws, src⟩, .accepted, "suspend", 1, some s.id⟩],
            creates := l.creates ++ [(req, req)],
            repairs := l.repairs ++ [(req, (name, rev), req)] })

end Ledger

/-- The ledger's answer to one call, and the ledger after it. -/
def step (l : Ledger) : Event → Outcome × Ledger
  | .create id req ws src => l.create id req ws src
  | .advance w cp => l.checkpointed w.phase (some cp)
  | .finish => l.checkpointed .ready (some "done")
  | .hold failed => l.checkpointed (if failed then .failed else .held) none
  | .resume id rev req => l.resume id rev req
  | .reconcile req name rev repair => l.reconcile true req name rev repair

def run (es : List Event) : Ledger := es.foldl (fun l e => (step l e).2) {}

/-! ## 2. The guarantees -/

/-- Every release but the newest is ready. -/
def Settled (rs : List Release) : Prop := ∀ r ∈ rs.dropLast, r.phase = .ready

/-- How one call may change the releases: not at all; by changing releases of one identity whose phase `ok` admits
(never a ready one), keeping identity and body, into `ready` only when `fin`; or by appending a new accepted release
while none is outstanding. -/
inductive Moves (l : Ledger) (fin : Bool) : List Release → Prop
  | same : Moves l fin l.releases
  | change (id : Nat) (ok : Phase → Bool) (f : Release → Release) :
      ok .ready = false → (∀ r, (f r).id = r.id ∧ (f r).body = r.body) →
      (∀ r, (f r).phase = .ready → fin = true) → Moves l fin (l.change id ok f).releases
  | append (x : Release) : l.outstanding = false → x.phase = .accepted → Moves l fin (l.releases ++ [x])

def Event.isFinish : Event → Bool
  | .finish => true
  | _ => false

theorem create_moves (l : Ledger) (id req : Nat) (ws : List Nat) (src : Nat) (fin : Bool) :
    Moves l fin (l.create id req ws src).2.releases := by
  unfold Ledger.create
  split
  · split <;> exact .same
  · split
    · exact .same
    · split
      · exact .same
      · rename_i h
        exact .append _ (by simpa using h) rfl

theorem checkpointed_moves (l : Ledger) (phase : Phase) (cp : Option String) (fin : Bool)
    (h : phase = .ready → fin = true) : Moves l fin (l.checkpointed phase cp).2.releases := by
  unfold Ledger.checkpointed
  split
  · exact .change _ _ _ rfl (fun _ => ⟨rfl, rfl⟩) (fun _ hr => h hr)
  · exact .same

theorem resume_moves (l : Ledger) (id rev req : Nat) (fin : Bool) : Moves l fin (l.resume id rev req).2.releases := by
  unfold Ledger.resume
  split
  · split <;> exact .same
  · split
    · exact .same
    · split
      · exact .same
      · split
        · exact .same
        · exact .change _ _ _ rfl (fun _ => ⟨rfl, rfl⟩) (fun _ h => by simp at h)

theorem reconcile_moves (l : Ledger) (req name rev : Nat) (repair : Option (List Nat × Nat)) (fin : Bool) :
    Moves l fin (l.reconcile true req name rev repair).2.releases := by
  unfold Ledger.reconcile
  split
  · split <;> exact .same
  · split
    · exact .same
    · split
      · exact .same
      · split
        · exact .same
        · rename_i h
          split
          · exact .same
          · split
            · exact .same
            · simp only [Bool.true_and, Bool.or_eq_true, bne_iff_ne, ne_eq, not_or, Decidable.not_not] at h
              exact .append _ (by simpa using h.2) rfl

theorem step_moves (l : Ledger) (e : Event) : Moves l e.isFinish (step l e).2.releases := by
  cases e with
  | create id req ws src => exact create_moves l id req ws src _
  | advance w cp => exact checkpointed_moves _ _ _ _ (by cases w <;> simp [Work.phase])
  | finish => exact checkpointed_moves _ _ _ _ (fun _ => rfl)
  | hold failed => exact checkpointed_moves _ _ _ _ (by cases failed <;> simp)
  | resume id rev req => exact resume_moves l id rev req _
  | reconcile req name rev repair => exact reconcile_moves l req name rev repair _

theorem change_fixes_ready (id : Nat) (ok : Phase → Bool) (f : Release → Release)
    (hok : ok .ready = false) (r : Release) (hr : r.phase = .ready) :
    (if r.id == id && ok r.phase then f r else r) = r := by
  simp [hr, hok]

theorem settled_moves (l : Ledger) (fin : Bool) (rs : List Release) (hs : Settled l.releases)
    (hm : Moves l fin rs) : Settled rs := by
  cases hm with
  | same => exact hs
  | change id ok f hok _ _ =>
    intro r hr
    simp only [Ledger.change, ← List.map_dropLast, List.mem_map] at hr
    obtain ⟨q, hq, rfl⟩ := hr
    rw [change_fixes_ready id ok f hok q (hs q hq)]
    exact hs q hq
  | append x hout _ =>
    intro r hr
    simp only [List.dropLast_concat] at hr
    simp only [Ledger.outstanding, List.any_eq_false] at hout
    simpa using hout r hr

/-- Every call keeps every release but the newest ready. -/
theorem step_settled (l : Ledger) (e : Event) (h : Settled l.releases) : Settled (step l e).2.releases :=
  settled_moves l _ _ h (step_moves l e)

theorem foldl_settled (es : List Event) (l : Ledger) (h : Settled l.releases) :
    Settled (es.foldl (fun l e => (step l e).2) l).releases := by
  induction es generalizing l with
  | nil => exact h
  | cons e es ih => exact ih _ (step_settled l e h)

/-- From an empty ledger, whatever the calls: every release but the newest is ready. -/
theorem run_settled (es : List Event) : Settled (run es).releases :=
  foldl_settled es {} (by simp [Settled])

theorem settled_tail (a b : Release) (rest : List Release) (h : Settled (a :: b :: rest)) :
    a.phase = .ready ∧ Settled (b :: rest) :=
  ⟨h a (by simp), fun r hr => h r (by rw [List.dropLast_cons_cons]; exact List.mem_cons_of_mem _ hr)⟩

theorem settled_outstanding (rs : List Release) (h : Settled rs) : (rs.filter (·.phase != .ready)).length ≤ 1 := by
  induction rs with
  | nil => simp
  | cons a rest ih =>
    cases rest with
    | nil => simp only [List.filter]; split <;> simp
    | cons b rest' =>
      obtain ⟨ha, hrest⟩ := settled_tail a b rest' h
      simpa [List.filter, ha] using ih hrest

/-- At most one release is ever unfinished: the daemon never runs two. -/
theorem run_one_outstanding (es : List Event) : ((run es).releases.filter (·.phase != .ready)).length ≤ 1 :=
  settled_outstanding _ (run_settled es)

/-- A ready release stays, still ready, through any call. -/
theorem ready_stays (l : Ledger) (e : Event) (r : Release) (hr : r ∈ l.releases) (hready : r.phase = .ready) :
    r ∈ (step l e).2.releases := by
  have hm := step_moves l e
  generalize (step l e).2.releases = rs at hm ⊢
  cases hm with
  | same => exact hr
  | change id ok f hok _ _ =>
    simp only [Ledger.change, List.mem_map]
    exact ⟨r, hr, change_fixes_ready id ok f hok r hready⟩
  | append x _ _ => exact List.mem_append_left _ hr

/-- No call removes a release or changes the identity or body it was created with. -/
theorem bodies_frozen (l : Ledger) (e : Event) (r : Release) (hr : r ∈ l.releases) :
    ∃ r' ∈ (step l e).2.releases, r'.id = r.id ∧ r'.body = r.body := by
  have hm := step_moves l e
  generalize (step l e).2.releases = rs at hm ⊢
  cases hm with
  | same => exact ⟨r, hr, rfl, rfl⟩
  | change id ok f _ hf _ =>
    refine ⟨_, List.mem_map_of_mem hr, ?_⟩
    by_cases h : (r.id == id && ok r.phase) = true
    · simp only [h, ite_true]; exact hf r
    · simp only [h]; exact ⟨rfl, rfl⟩
  | append x _ _ => exact ⟨r, List.mem_append_left _ hr, rfl, rfl⟩

theorem filter_map_same (p : Release → Bool) (g : Release → Release) (rs : List Release)
    (hfix : ∀ r, p r = true → g r = r) (hnew : ∀ r, p (g r) = true → p r = true) :
    (rs.map g).filter p = rs.filter p := by
  induction rs with
  | nil => rfl
  | cons a rest ih =>
    simp only [List.map, List.filter]
    cases hpa : p a with
    | true => simp [hfix a hpa, hpa, ih]
    | false =>
      have : p (g a) = false := by
        cases hg : p (g a) with
        | true => exact absurd (hnew a hg) (by simp [hpa])
        | false => rfl
      simp [this, ih]

/-- Only a finishing release changes what a workload counts as deployed. -/
theorem accepted_stable (l : Ledger) (e : Event) (he : e.isFinish = false) (w : Nat) :
    (step l e).2.accepted w = l.accepted w := by
  have hm := step_moves l e
  rw [he] at hm
  simp only [Ledger.accepted, Ledger.deployedBy]
  generalize (step l e).2.releases = rs at hm ⊢
  cases hm with
  | same => rfl
  | change id ok f hok _ hfin =>
    simp only [Ledger.change]
    rw [filter_map_same]
    · intro r hp
      simp only [Bool.and_eq_true, beq_iff_eq] at hp
      exact change_fixes_ready id ok f hok r hp.1
    · intro r hp
      by_cases h : (r.id == id && ok r.phase) = true
      · simp only [h, ite_true, Bool.and_eq_true, beq_iff_eq] at hp
        exact absurd (hfin r hp.1) (by simp)
      · simpa [h] using hp
  | append x _ hx => simp [List.filter_append, hx]

theorem find_last (rs : List Release) (p : Release → Bool) (hp : ∀ r, r.phase = .ready → p r = false)
    (h : Settled rs) (x : Release) (hx : rs.find? p = some x) : rs.getLast? = some x := by
  induction rs with
  | nil => simp at hx
  | cons a rest ih =>
    cases rest with
    | nil =>
      simp only [List.find?] at hx
      split at hx <;> simp_all
    | cons b rest' =>
      obtain ⟨ha, hrest⟩ := settled_tail a b rest' h
      simp only [List.find?, hp a ha] at hx
      rw [List.getLast?_cons_cons]
      exact ih hrest hx

/-- The release that finishes is the newest one: the deployed release only ever moves forward. -/
theorem finish_newest (l : Ledger) (h : Settled l.releases) (id : Nat) (hf : (step l .finish).1 = .ok id) :
    l.latest.map (·.id) = some id := by
  simp only [step, Ledger.checkpointed] at hf
  split at hf
  · rename_i a ha
    simp only [Outcome.ok.injEq] at hf
    subst hf
    have := find_last l.releases (·.phase.working) (fun r hr => by simp [hr, Phase.working]) h a ha
    simp [Ledger.latest, this]
  · simp at hf

/-- Retrying a creation that succeeded answers the same and changes nothing. -/
theorem create_replay (l : Ledger) (id req : Nat) (ws : List Nat) (src : Nat)
    (h : (l.create id req ws src).1 = .ok id) :
    (l.create id req ws src).2.create id req ws src = (.ok id, (l.create id req ws src).2) := by
  cases hf : l.find id with
  | some r =>
    by_cases hb : r.body = ⟨req, ws, src⟩
    · simp [Ledger.create, hf, hb]
    · simp [Ledger.create, hf, hb] at h
  | none =>
    by_cases hc : l.creates.any (·.1 == req) = true
    · simp [Ledger.create, hf, hc] at h
    · by_cases ho : l.outstanding = true
      · simp [Ledger.create, hf, hc, ho] at h
      · simp only [Ledger.find] at hf
        simp [Ledger.create, Ledger.find, hf, hc, ho, List.find?_append]

/-! ## 3. The cases -/

namespace Cases

def workloadNames : List String := ["newsletter", "platform-runtime", "codex-gateway"]

/-- The controller's checkpoints after `suspend` (`Controller._step`, `_gateway_step`); the last is `finish`'s. -/
def pairedPath : List (Work × String) :=
  [(.draining, "begin"), (.draining, "drain"), (.frozen, "freeze"), (.applying, "install_self"),
   (.applying, "apply"), (.applying, "self_apply"), (.verifying, "verify"), (.verifying, "activate"),
   (.verifying, "resume"), (.verifying, "unsuspend"), (.verifying, "finish")]

def gatewayPath : List (Work × String) :=
  [(.applying, "apply"), (.verifying, "verify"), (.verifying, "activate"), (.verifying, "finish")]

/-- The paired path freezes Newsletter's admission before it applies anything, and opens it again (admission and
cron) before it finishes. -/
theorem paired_gate_order :
    (pairedPath.map (·.2)).idxOf "freeze" < (pairedPath.map (·.2)).idxOf "apply" ∧
    (pairedPath.map (·.2)).idxOf "apply" < (pairedPath.map (·.2)).idxOf "resume" ∧
    (pairedPath.map (·.2)).idxOf "resume" < (pairedPath.map (·.2)).idxOf "unsuspend" ∧
    (pairedPath.map (·.2)).idxOf "unsuspend" < (pairedPath.map (·.2)).idxOf "finish" := by decide

/-- The controller's next call on a release at checkpoint `cp`. -/
def nextCall (r : Release) : Event :=
  let path := if r.body.workloads == [2] then gatewayPath else pairedPath
  let rest := if r.checkpoint == "suspend" then path else (path.dropWhile (·.2 != r.checkpoint)).drop 1
  match rest with
  | (w, cp) :: _ => .advance w cp
  | [] => .finish

def lcg (s : Nat) : Nat := (s * 1103515245 + 12345) % 2147483648

/-- A trace generator: `seed` picks each call from what the ledger holds, so retries, stale etags, reused identities
and stopped releases all come up. -/
structure Gen where
  seed : Nat
  fresh : Nat
  ledger : Ledger
  events : List Event

def Gen.roll (g : Gen) (n : Nat) : Nat × Gen :=
  let s := lcg g.seed
  ((s / 65536) % n, { g with seed := s })

def Gen.new (g : Gen) : Nat × Gen := (g.fresh, { g with fresh := g.fresh + 1 })

def pick (rs : List Release) (i : Nat) : Option Release := rs[i % (max rs.length 1)]?

def Gen.call (g : Gen) (steady : Bool) : Event × Gen := Id.run do
  let (kind, g) := g.roll 12
  -- A steady trace mostly lets the controller work, so releases finish one after another.
  let (calm, g) := g.roll 5
  let kind := if steady && calm != 0 then 11 else kind
  let (r, g) := g.roll 1000
  let (bit, g) := g.roll 2
  let l := g.ledger
  match kind, l.active with
  | 0, _ | 1, none | 2, none =>
    let (id, g) := g.new
    let (req, g) := g.new
    let (src, g) := g.new
    return (.create id req (if bit == 0 then [0, 1] else [2]) src, g)
  | 3, _ =>
    match pick l.releases r with
    | some x =>
      return (.create x.id x.body.req x.body.workloads (if bit == 0 then x.body.source else x.body.source + 1), g)
    | none => return (.create 7 8 [0, 1] 9, g)
  | 4, _ =>
    let (id, g) := g.new
    match pick l.releases r with
    | some x => return (.create id x.body.req [0, 1] x.body.source, g)
    | none => return (.create id 8 [2] 9, g)
  | 1, some a | 2, some a | 5, some a | 6, some a => return (nextCall a, g)
  | 7, some _ => return (.hold (bit == 0), g)
  | 8, _ | 7, none =>
    let (req, g) := g.new
    let reqUsed := (l.resumes.map (·.1))[r % (max l.resumes.length 1)]?
    match pick l.releases (r / 7) with
    | some x =>
      let rev := if r % 5 == 0 then x.revision + 1 else if r % 5 == 1 then x.revision - 1 else x.revision
      return (.resume x.id rev (if bit == 0 then reqUsed.getD req else req), g)
    | none => return (.resume 3 1 req, g)
  | 9, _ =>
    let (req, g) := g.new
    let (src, g) := g.new
    let reqUsed := (l.repairs.map (·.1))[r % (max l.repairs.length 1)]?
    let req := if r % 6 == 0 then reqUsed.getD req else if r % 6 == 1 then (l.creates.map (·.1)).headD req else req
    match l.latest with
    | some s =>
      let rev := if r % 4 == 3 then s.revision + 1 else s.revision
      return (.reconcile req s.id rev (if bit == 0 then none else some ([0, 1], src)), g)
    | none => return (.reconcile req 1 1 none, g)
  | _, some a => return (nextCall a, g)
  | _, none =>
    let (id, g) := g.new
    let (req, g) := g.new
    -- Between releases: a reconciliation (a confirmation, a repair, or a retry of an earlier one) or a new release.
    match l.latest, r % 3 with
    | some s, 0 => return (.reconcile req s.id s.revision (if bit == 0 then none else some ([0, 1], id)), g)
    | some s, 1 =>
      match l.repairs.getLast? with
      | some (q, (n, v), _) => return (.reconcile q n (if bit == 0 then v else s.revision) none, g)
      | none => return (.reconcile req s.id s.revision (some ([0, 1], id)), g)
    | _, _ => return (.create id req (if bit == 0 then [0, 1] else [2]) id, g)

def Gen.trace (seed len : Nat) (steady : Bool) : List Event := Id.run do
  let mut g : Gen := { seed := seed, fresh := 1, ledger := {}, events := [] }
  for _ in [0:len] do
    let (e, g') := g.call steady
    g := { g' with ledger := (step g'.ledger e).2, events := g'.events ++ [e] }
  return g.events

/-- 300 traces: three in four of 6–29 calls with every kind of call, one in four of 30–59 calls that let releases
finish. -/
def traces : List (List Event) := (List.range 300).map fun i =>
  if i % 4 == 0 then Gen.trace (i * 7919 + 17) (30 + i % 30) true else Gen.trace (i * 7919 + 17) (6 + i % 24) false

/-- What the implementation must report after one call. -/
structure After where
  outcome : Outcome
  releases : List (Nat × Phase × String × Nat × Option Nat)
  active : Option Nat
  latest : Option Nat
  accepted : List (Nat × Nat)
  deriving DecidableEq

/-- A ledger to replay: the real one, or a broken one for the cases' teeth. -/
structure Ledgers where
  call : Ledger → Event → Outcome × Ledger := step
  done : Release → Bool := (·.phase == .ready)
  older : Bool := false

def Ledgers.deployed (b : Ledgers) (l : Ledger) (w : Nat) : Option Nat :=
  let done := l.releases.filter fun r => b.done r && r.body.workloads.contains w
  (if b.older then done.head? else done.getLast?).map (·.body.source)

def observe (b : Ledgers) (o : Outcome) (l : Ledger) : After :=
  { outcome := o,
    releases := l.releases.map fun r => (r.id, r.phase, r.checkpoint, r.revision, r.base),
    active := l.active.map (·.id),
    latest := l.latest.map (·.id),
    accepted := [0, 1, 2].filterMap fun w => (b.deployed l w).map (w, ·) }

def replay (b : Ledgers) (es : List Event) : List After := Id.run do
  let mut l : Ledger := {}
  let mut out := []
  for e in es do
    let (o, l') := b.call l e
    l := l'
    out := out ++ [observe b o l]
  return out

def broken : List (String × Ledgers) :=
  [("lets two releases run", { call := fun l e => match e with
      | .create id req ws src =>
        if (l.find id).isNone && !(l.creates.any (·.1 == req)) then
          (.ok id, { l with releases := l.releases ++ [⟨id, ⟨req, ws, src⟩, .accepted, "suspend", 1, none⟩],
                            creates := l.creates ++ [(req, id)] })
        else step l e
      | e => step l e }),
   ("lets a retried identity replace its body", { call := fun l e => match e with
      | .create id req ws src =>
        match l.find id with
        | some r =>
          if r.body = ⟨req, ws, src⟩ then (.ok id, l)
          else (.ok id, l.change id (fun _ => true) fun r => { r with body := ⟨req, ws, src⟩ })
        | none => step l e
      | e => step l e }),
   ("resumes a release that is not stopped", { call := fun l e => match e with
      | .resume id rev req =>
        match l.resumes.find? (·.1 == req), l.find id with
        | none, some r =>
          if r.revision == rev && !r.phase.stopped then
            (.ok id, { l.change id (fun _ => true) (fun r => { r with phase := .accepted, revision := r.revision + 1 })
                       with resumes := l.resumes ++ [(req, id, rev)] })
          else step l e
        | _, _ => step l e
      | e => step l e }),
   ("resumes from a stale etag", { call := fun l e => match e with
      | .resume id _ req =>
        match l.resumes.find? (·.1 == req), l.find id with
        | none, some r => l.resume id r.revision req
        | _, _ => step l e
      | e => step l e }),
   ("treats a reused continuation identity as new", { call := fun l e => match e with
      | .resume id rev req =>
        let (o, l') := ({ l with resumes := [] } : Ledger).resume id rev req
        (o, { l' with resumes := l.resumes ++ l'.resumes })
      | e => step l e }),
   ("never frees the slot when a release finishes", { call := fun l e => match e with
      | .finish => l.checkpointed .verifying (some "done")
      | e => step l e }),
   ("repairs while a release is unfinished", { call := fun l e => match e with
      | .reconcile req name rev repair => l.reconcile false req name rev repair
      | e => step l e }),
   ("counts a stopped release as deployed", { done := fun r => r.phase == .ready || r.phase.stopped }),
   ("deploys the oldest ready release", { older := true })]

/-- Problems with the cases themselves: empty when they have teeth. -/
def problems : List String := Id.run do
  let mut out := []
  let refs := traces.map fun t => (t, replay {} t)
  if refs.any (fun (_, as) => as.any (·.outcome == .error "IDLE")) then
    out := out ++ ["a trace checkpoints with no active release"]
  for (name, b) in broken do
    if refs.all (fun (t, as) => replay b t == as) then
      out := out ++ [s!"no trace catches a ledger that {name}"]
  return out

def opt (o : Option Nat) : String := match o with | some n => toString n | none => "null"

def nats (xs : List Nat) : String := "[" ++ ",".intercalate (xs.map toString) ++ "]"

def eventJson : Event → String
  | .create id req ws src =>
    s!"\"call\":\"create\",\"release\":{id},\"request\":{req},\"workloads\":{nats ws},\"source\":{src}"
  | .advance w cp => s!"\"call\":\"checkpoint\",\"phase\":\"{w.phase.name}\",\"checkpoint\":\"{cp}\""
  | .finish => "\"call\":\"checkpoint\",\"phase\":\"ready\",\"checkpoint\":\"done\""
  | .hold failed => s!"\"call\":\"hold\",\"phase\":\"{if failed then "failed" else "held"}\""
  | .resume id rev req => s!"\"call\":\"resume\",\"release\":{id},\"revision\":{rev},\"request\":{req}"
  | .reconcile req name rev repair =>
    let r := match repair with
      | some (ws, src) => s!"\{\"workloads\":{nats ws},\"source\":{src}}"
      | none => "null"
    s!"\"call\":\"reconcile\",\"request\":{req},\"release\":{name},\"revision\":{rev},\"repair\":{r}"

def afterJson (a : After) : String :=
  let outcome := match a.outcome with
    | .ok id => s!"\{\"ok\":{id}}"
    | .error reason => s!"\{\"error\":\"{reason}\"}"
  let rs := ",".intercalate (a.releases.map fun (id, p, cp, rev, base) =>
    s!"[{id},\"{p.name}\",\"{cp}\",{rev},{opt base}]")
  let acc := ",".intercalate (a.accepted.map fun (w, s) => s!"[{w},{s}]")
  s!"\"answer\":{outcome},\"releases\":[{rs}],\"active\":{opt a.active},\"latest\":{opt a.latest},\"accepted\":[{acc}]"

def caseJson (i : Nat) (t : List Event) : String :=
  let steps := ",\n  ".intercalate ((t.zip (replay {} t)).map fun (e, a) =>
    "{" ++ eventJson e ++ "," ++ afterJson a ++ "}")
  s!"\{\"id\":{i},\"steps\":[\n  {steps}]}"

def json : String :=
  let names := ",".intercalate (workloadNames.map (s!"\"{·}\""))
  "{\"contract\":\"release-ledger-v1\",\"workloads\":[" ++ names ++
    "],\"release\":[\"id\",\"phase\",\"checkpoint\",\"revision\",\"base\"],\"cases\":[\n" ++
    ",\n".intercalate ((List.range traces.length).zip traces |>.map fun (i, t) => caseJson i t) ++ "\n]}\n"

end Cases

end Contracts.Release

/-! ## The exporter -/

open Contracts.Release.Cases in
/-- `lean --run ReleaseLedger.lean OUT`: writes the traces, after checking they catch every broken ledger above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: ReleaseLedger.lean <out.json>"; return 2
  let found := problems
  if !found.isEmpty then
    for p in found do IO.eprintln s!"release-ledger-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
