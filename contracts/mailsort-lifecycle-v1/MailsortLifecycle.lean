/-!
# mailsort-lifecycle: one mail from its classification to the owner's last word

Mailsort (`mailsort/worker/src`) gives each mail one of four priority labels. A pass of the alarm (`pipeline.ts`)
classifies it and, in live mode, writes the label through the ledger (`writes.ts`: a row `intended`, then `applied`;
an undo `undone`; a write refused for good `failed`). After that the owner has the last word, three ways: they move
or remove the label in Gmail, which the next pass reads from the history as a verdict (`feedback.ts`); they answer or
skip a legacy review item (`api.ts` resolveReviewItem, skipReviewItem); or they undo a ledger entry (UndoLedgerEntry).
Every API call carries a request ID: a repeat of an answered one gives the first answer and does nothing.
This file states, once, what each of those does to one mail, and proves what that buys:

1. **The interface** (`step`): for each event, the answer and the mail after it: the decision's outcome and verdict,
   the ledger rows, the review item, the mail's priority labels and Inbox position in Gmail, and mailsort's own
   record of them (`current_labels`). The Worker's test replays the exported traces (`cases.json`, written by `main`
   below) in workerd and must match all of it after every event.
2. **The guarantees**: a refused call changes nothing (`refused_changes_nothing`); a skip writes nothing
   (`skip_writes_nothing`); a review item answered, skipped or resolved by a Gmail change stays as it is
   (`settled_item_stays`), so an accepted answer is the only one (`answer_settles`); an owner's answer other than the
   automatic label leaves no automatic write waiting to go out (`answer_cancels_automatic`); a row undone or failed
   stays so, and in shadow mode only an undo reaches Gmail (`main` checks both on every exported step, with the rest
   of `invariantsHold`).
3. **Teeth**: `main` refuses to write the cases unless each broken Worker in `flaws` answers differently on one.

Times are the order of events: the test advances its clock before every call, so no two ledger rows share a time.
The mail arrives in the Inbox with no user label; the Gmail write grant and the four linked labels are given. Not
modelled: label merges and aliases, spam rescue, the unread batch, write limits, a Gmail failure other than the
first write's, and the flow counters. Core library only.
-/
namespace Contracts.MailsortLifecycle

/-! ## 1. The interface -/

inductive P where
  | p1
  | p2
  | p3
  | p4
  deriving DecidableEq, Repr

namespace P

def all : List P := [p1, p2, p3, p4]

/-- P1 keeps its mail in the Inbox; P2-P4 archive it. -/
def keeps : P → Bool
  | p1 => true
  | _ => false

def name : P → String
  | p1 => "p1"
  | p2 => "p2"
  | p3 => "p3"
  | p4 => "p4"

end P

/-- A set of priorities as mailsort stores it (`current_labels` is sorted, without repeats). -/
def norm (l : List P) : List P := P.all.filter (l.contains ·)

inductive Mode where
  | live
  | shadow
  deriving DecidableEq, Repr

inductive RowState where
  | intended
  | applied
  | undone
  | failed
  deriving DecidableEq, Repr

/-- A ledger row: its label, whether the owner's choice made it (`origin`), its state, and whether the owner has
replaced its label in Gmail since (`superseded`). Every row recorded the mail in the Inbox with no user label. -/
structure Row where
  label : P
  owner : Bool
  state : RowState
  superseded : Bool
  deriving DecidableEq, Repr

inductive ItemState where
  | pending
  | confirmed
  | corrected
  | skipped
  deriving DecidableEq, Repr

/-- A legacy review item of the mail: the label it suggested, its state, and the owner's choice. -/
structure Item where
  suggested : P
  state : ItemState
  resolved : Option P
  deriving DecidableEq, Repr

inductive Source where
  | review
  | gmail
  deriving DecidableEq, Repr

/-- The owner's verdict: `confirmed` when the chosen label is the decided one; `label` none is "none of them". -/
structure Verdict where
  confirmed : Bool
  label : Option P
  source : Source
  deriving DecidableEq, Repr

/-- One decided mail. `applied`: the decision's outcome is `applied` (else `suggested`). `gmail` and `inbox`: the mail
in Gmail. `current`: mailsort's record of its priority labels. `events`: Gmail's history of its priority labels that
no pass has read yet (added?, label). -/
structure Mail where
  mode : Mode
  decided : P
  applied : Bool
  verdict : Option Verdict
  rows : List Row
  item : Option Item
  gmail : List P
  inbox : Bool
  current : List P
  events : List (Bool × P)
  deriving DecidableEq, Repr

namespace Mail

/-- Gmail adds a label (a history record when it was not there). -/
def add (m : Mail) (l : P) : Mail :=
  if m.gmail.contains l then m else { m with gmail := norm (l :: m.gmail), events := m.events ++ [(true, l)] }

/-- Gmail removes a label (a history record when it was there). -/
def remove (m : Mail) (l : P) : Mail :=
  if m.gmail.contains l then { m with gmail := m.gmail.filter (· != l), events := m.events ++ [(false, l)] } else m

/-- Row `i` changed by `f` (nothing when there is no such row). -/
def update (m : Mail) (i : Nat) (f : Row → Row) : Mail :=
  match m.rows[i]? with
  | some r => { m with rows := m.rows.set i (f r) }
  | none => m

/-- Row `i`'s write reaches Gmail (`gmail.classify`): its label added, the mail archived unless the label keeps it;
mailsort's record becomes that label. -/
def write (m : Mail) (i : Nat) : Mail :=
  match m.rows[i]? with
  | some r =>
    let m := m.add r.label
    { (m.update i fun r => { r with state := .applied }) with
      inbox := if r.label.keeps then m.inbox else false
      current := [r.label] }
  | none => m

/-- Row `i`'s undo reaches Gmail (`gmail.undo`): its label removed, the mail back in the Inbox it was recorded in. -/
def unwrite (m : Mail) (i : Nat) : Mail :=
  match m.rows[i]? with
  | some r =>
    let m := m.remove r.label
    { (m.update i fun r => { r with state := .undone }) with
      inbox := if r.label.keeps then m.inbox else true
      current := m.current.filter (· != r.label) }
  | none => m

/-- Row `i` fails for good (`writes.ts` fail): an automatic one leaves its decision only recorded. -/
def fail (m : Mail) (i : Nat) : Mail :=
  match m.rows[i]? with
  | some r => { (m.update i fun r => { r with state := .failed }) with applied := r.owner && m.applied }
  | none => m

/-- `feedback.ts` setVerdict: the verdict, and the pending review item resolved by its own suggestion. -/
def setVerdict (m : Mail) (chosen : Option P) (source : Source) : Mail :=
  { m with
    verdict := some { confirmed := chosen == some m.decided, label := chosen, source }
    item := m.item.map fun it =>
      if it.state = .pending then
        { it with state := if chosen == some it.suggested then .confirmed else .corrected, resolved := chosen }
      else it }

def withdraw (m : Mail) : Mail := { m with verdict := none }

/-- The newest row that `ok` accepts. -/
def newest (m : Mail) (ok : Row → Bool) : Option Nat :=
  (List.range m.rows.length).reverse.find? fun i => (m.rows[i]?.map ok).getD false

/-- `feedback.ts` judge: the verdict Gmail's labels say, after a pass read changes to them. -/
def judge (m : Mail) : Mail :=
  let applied := if m.applied then some m.decided else none
  let ledger := if m.applied then m.newest (·.label == m.decided) else none
  let standing := match ledger.bind (m.rows[·]?) with
    | some r => r.state == .applied || r.state == .intended
    | none => false
  let base := if standing then [m.decided] else []
  let fromGmail := (m.verdict.map (·.source == .gmail)).getD false
  if m.current == base then
    let m := if fromGmail then m.withdraw else m
    match ledger with
    | some i => m.update i fun r => { r with superseded := false }
    | none => m
  else
    let others := m.current.filter fun l => some l != applied
    if !standing && others.isEmpty then (if fromGmail then m.withdraw else m)
    else
      let chosen := others.head?
      let m := if (m.verdict.map (·.label == chosen)).getD false then m else m.setVerdict chosen .gmail
      match ledger with
      | some i => if standing && chosen != applied then m.update i fun r => { r with superseded := true } else m
      | none => m

/-- A pass reads Gmail's history into `current` and judges the mail when its priority labels changed. -/
def feed (m : Mail) : Mail :=
  if m.events.isEmpty then m
  else
    let current := m.events.foldl (fun c e => if e.1 then norm (e.2 :: c) else c.filter (· != e.2)) m.current
    judge { m with current, events := [] }

/-- `writes.ts` mailChanged, for a row that recorded the mail in the Inbox with no user label. -/
def changed (m : Mail) (r : Row) : Bool :=
  let own := m.gmail.contains r.label && m.inbox == r.label.keeps
  (!m.inbox && !own) || m.gmail.any (· != r.label)

/-- The alarm's retry of an `intended` row: an automatic one is first checked against the mail; then the gate. -/
def retry (m : Mail) (i : Nat) : Mail :=
  match m.rows[i]? with
  | some r =>
    if r.state != .intended then m
    else if !r.owner && m.changed r then m.fail i
    else if m.mode == .shadow then m.fail i
    else m.write i
  | none => m

/-- One pass of the alarm: feedback first, then the retries, oldest first. -/
def pass (m : Mail) : Mail :=
  let m := m.feed
  (List.range m.rows.length).foldl retry m

/-- The owner in Gmail: the mail's priority labels become exactly `c`. -/
def move (m : Mail) (c : Option P) : Mail :=
  let m := match c with
    | some x => m.add x
    | none => m
  (m.gmail.filter (some · != c)).foldl remove m

/-- The owner's answer cancels an automatic write still waiting for Gmail (the fix: before, a later pass made it). -/
def cancel (m : Mail) : Mail :=
  { m with
    rows := m.rows.map fun r => if !r.owner && r.state == .intended then { r with state := .failed } else r
    applied := m.applied && !m.rows.any fun r => !r.owner && r.state == .intended }

/-- `api.ts` standing: the row of mailsort's own label that still stands. -/
def standing (m : Mail) : Option Nat :=
  if m.applied then m.newest fun r => r.label == m.decided && r.state == .applied && !r.superseded else none

/-- `api.ts` choose, then flush: the verdict; in live mode the standing label undone and the chosen one written. -/
def answer (m0 : Mail) (c : Option P) : Mail :=
  let cur := m0.standing
  let m := m0.setVerdict c .review
  let m := if c == some m0.decided then m else m.cancel
  if m.mode == .shadow then m
  else
    let m := match cur with
      | some i => if c != some m0.decided then m.unwrite i else m
      | none => m
    match c with
    | some x =>
      if cur.isNone || x != m0.decided then
        let row : Row := { label := x, owner := true, state := .intended, superseded := false }
        let m := { m with rows := m.rows ++ [row] }
        m.write (m.rows.length - 1)
      else m
    | none => m

end Mail

inductive Event where
  | pass
  | move (c : Option P)
  | mode (x : Mode)
  | review (suggested : P)
  | answer (c : Option P)
  | skip
  | undo (row : Nat)
  | again
  deriving DecidableEq, Repr

inductive Answer where
  | ok
  | notFound
  | alreadyResolved
  | notUndoable
  deriving DecidableEq, Repr

def Answer.name : Answer → String
  | .ok => "ok"
  | .notFound => "NOT_FOUND"
  | .alreadyResolved => "ALREADY_RESOLVED"
  | .notUndoable => "NOT_UNDOABLE"

/-- What one event does to the mail. `again` (a repeated request ID) is the trace's: see `run`. -/
def step (m : Mail) : Event → Answer × Mail
  | .pass => (.ok, m.pass)
  | .move c => (.ok, m.move c)
  | .mode x => (.ok, { m with mode := x })
  | .review s => (.ok, if m.item.isNone then { m with item := some ⟨s, .pending, none⟩ } else m)
  | .answer c => match m.item with
    | none => (.notFound, m)
    | some it => if it.state != .pending then (.alreadyResolved, m) else (.ok, m.answer c)
  | .skip => match m.item with
    | none => (.notFound, m)
    | some it =>
      if it.state != .pending then (.alreadyResolved, m)
      else (.ok, { m with item := some ({ it with state := .skipped } : Item) })
  | .undo k => match m.rows[k]? with
    | none => (.notFound, m)
    | some r => if r.state == .applied && !r.superseded then (.ok, m.unwrite k) else (.notUndoable, m)
  | .again => (.ok, m)

/-- The first pass: the model answers `b`. In live mode the write goes out, unless Gmail answers it with a 503
(`fails`), which leaves the row `intended` for the next pass. -/
def start (mode : Mode) (b : P) (fails : Bool) : Mail :=
  let m : Mail := { mode, decided := b, applied := mode == .live, verdict := none, rows := [], item := none,
                    gmail := [], inbox := true, current := [], events := [] }
  if mode == .shadow then m
  else
    let m := { m with rows := [{ label := b, owner := false, state := .intended, superseded := false }] }
    if fails then m else m.write 0

/-- The API calls carry request IDs. -/
def Event.api : Event → Bool
  | .answer _ | .skip | .undo _ => true
  | _ => false

/-- A trace's state: the mail and the last API call with its answer. A repeat of an answered request answers the
same and does nothing; a refused one left no record, so its repeat runs again. -/
structure Run where
  mail : Mail
  last : Option (Event × Answer)

def run (r : Run) : Event → Answer × Run
  | .again => match r.last with
    | some (e, a) =>
      if a == .ok then (.ok, r)
      else let (a, m) := step r.mail e; (a, { mail := m, last := some (e, a) })
    | none => (.ok, r)
  | e => let (a, m) := step r.mail e; (a, { mail := m, last := if e.api then some (e, a) else r.last })

/-! ## 2. The guarantees -/

/-- A refused call changes nothing. -/
theorem refused_changes_nothing (m : Mail) (e : Event) (h : (step m e).1 ≠ .ok) : (step m e).2 = m := by
  cases e with
  | pass => exact absurd rfl h
  | move => exact absurd rfl h
  | mode => exact absurd rfl h
  | review => exact absurd rfl h
  | again => exact absurd rfl h
  | answer c =>
    cases hi : m.item with
    | none => simp [step, hi]
    | some it =>
      by_cases hp : it.state = .pending
      · simp [step, hi, hp] at h
      · simp [step, hi, hp]
  | skip =>
    cases hi : m.item with
    | none => simp [step, hi]
    | some it =>
      by_cases hp : it.state = .pending
      · simp [step, hi, hp] at h
      · simp [step, hi, hp]
  | undo k =>
    cases hk : m.rows[k]? with
    | none => simp [step, hk]
    | some r =>
      by_cases hr : r.state = .applied ∧ r.superseded = false
      · simp [step, hk, hr] at h
      · simp [step, hk, hr]

/-- A skip changes the item's state alone: no verdict, no ledger row, nothing in Gmail. -/
theorem skip_writes_nothing (m : Mail) :
    let m' := (step m .skip).2
    m'.rows = m.rows ∧ m'.gmail = m.gmail ∧ m'.inbox = m.inbox ∧ m'.verdict = m.verdict ∧
      m'.applied = m.applied := by
  simp only [step]
  split
  · simp
  · split <;> simp

/-! ### What touches the review item

Only `setVerdict` and the calls on the item touch it, and `setVerdict` only a pending one. -/

/-- A settled item: answered, skipped or resolved by a Gmail change. -/
def settled (m : Mail) (it : Item) : Prop := m.item = some it ∧ it.state ≠ .pending

theorem setVerdict_settled {m : Mail} {it : Item} (h : settled m it) (c : Option P) (s : Source) :
    settled (m.setVerdict c s) it := by
  obtain ⟨hi, hp⟩ := h
  exact ⟨by simp [Mail.setVerdict, hi, hp], hp⟩

theorem add_item (m : Mail) (l : P) : (m.add l).item = m.item := by
  unfold Mail.add; split <;> rfl

theorem remove_item (m : Mail) (l : P) : (m.remove l).item = m.item := by
  unfold Mail.remove; split <;> rfl

theorem update_item (m : Mail) (i : Nat) (f : Row → Row) : (m.update i f).item = m.item := by
  unfold Mail.update; split <;> rfl

theorem write_item (m : Mail) (i : Nat) : (m.write i).item = m.item := by
  unfold Mail.write; split
  · simp [update_item, add_item]
  · rfl

theorem unwrite_item (m : Mail) (i : Nat) : (m.unwrite i).item = m.item := by
  unfold Mail.unwrite; split
  · simp [update_item, remove_item]
  · rfl

theorem fail_item (m : Mail) (i : Nat) : (m.fail i).item = m.item := by
  unfold Mail.fail; split
  · exact update_item _ _ _
  · rfl

theorem retry_item (m : Mail) (i : Nat) : (m.retry i).item = m.item := by
  unfold Mail.retry; split
  · split
    · rfl
    · split
      · exact fail_item _ _
      · split
        · exact fail_item _ _
        · exact write_item _ _
  · rfl

theorem foldl_item {α : Type} (f : Mail → α → Mail) (hf : ∀ m a, (f m a).item = m.item) :
    ∀ (l : List α) (m : Mail), (l.foldl f m).item = m.item := by
  intro l
  induction l with
  | nil => intro m; rfl
  | cons a l ih => intro m; simp only [List.foldl]; rw [ih, hf]

theorem judge_settled {m : Mail} {it : Item} (h : settled m it) : settled m.judge it := by
  obtain ⟨hi, hp⟩ := h
  refine ⟨?_, hp⟩
  unfold Mail.judge
  simp only
  repeat' split
  all_goals simp_all [update_item, Mail.withdraw, Mail.setVerdict]

theorem feed_settled {m : Mail} {it : Item} (h : settled m it) : settled m.feed it := by
  unfold Mail.feed
  split
  · exact h
  · exact judge_settled ⟨h.1, h.2⟩

theorem pass_settled {m : Mail} {it : Item} (h : settled m it) : settled m.pass it := by
  have hf := feed_settled h
  exact ⟨(foldl_item Mail.retry retry_item _ _).trans hf.1, hf.2⟩

theorem move_settled {m : Mail} {it : Item} (h : settled m it) (c : Option P) : settled (m.move c) it := by
  refine ⟨?_, h.2⟩
  unfold Mail.move
  rw [foldl_item Mail.remove remove_item]
  split
  · rw [add_item]; exact h.1
  · exact h.1

/-- An item once answered, skipped, or resolved by a Gmail change stays exactly as it is, whatever comes next. -/
theorem settled_item_stays {m : Mail} {it : Item} (h : settled m it) (e : Event) : settled (step m e).2 it := by
  obtain ⟨hi, hp⟩ := h
  cases e with
  | pass => exact pass_settled ⟨hi, hp⟩
  | move c => exact move_settled ⟨hi, hp⟩ c
  | mode => exact ⟨hi, hp⟩
  | review => simp only [step, hi]; exact ⟨by simp [hi], hp⟩
  | again => exact ⟨hi, hp⟩
  | answer c => simp only [step, hi]; exact ⟨by simp [hp, hi], hp⟩
  | skip => simp only [step, hi]; exact ⟨by simp [hp, hi], hp⟩
  | undo k =>
    simp only [step]
    split
    · exact ⟨hi, hp⟩
    · split
      · exact ⟨(unwrite_item _ _).trans hi, hp⟩
      · exact ⟨hi, hp⟩

theorem answer_item (m : Mail) (c : Option P) : (m.answer c).item = (m.setVerdict c .review).item := by
  unfold Mail.answer
  simp only
  split <;> split <;> (try split) <;> (try split) <;> (try split) <;>
    simp_all [write_item, unwrite_item, Mail.cancel, Mail.setVerdict]

/-- An accepted answer settles the item, so it is the only one: every later answer or skip is refused and writes
nothing (`settled_item_stays`, `refused_changes_nothing`). -/
theorem answer_settles (m : Mail) (c : Option P) (h : (step m (.answer c)).1 = .ok) :
    ∃ it, settled (step m (.answer c)).2 it := by
  cases hi : m.item with
  | none => simp [step, hi] at h
  | some it =>
    by_cases hp : it.state = .pending
    · simp only [step, hi, hp, bne_self_eq_false, Bool.false_eq_true, ite_false]
      refine ⟨{ it with state := if c == some it.suggested then .confirmed else .corrected, resolved := c }, ?_, ?_⟩
      · rw [answer_item]; simp [Mail.setVerdict, hi, hp]
      · simp only; split <;> simp
    · simp [step, hi, hp] at h

/-- No automatic row waits for Gmail. -/
def noAutomaticWaiting (rows : List Row) : Prop := ∀ r ∈ rows, r.owner = true ∨ r.state ≠ .intended

theorem update_keeps {m : Mail} {i : Nat} {f : Row → Row} (hm : noAutomaticWaiting m.rows)
    (hf : ∀ r, r.owner = true ∨ r.state ≠ .intended → (f r).owner = true ∨ (f r).state ≠ .intended) :
    noAutomaticWaiting (m.update i f).rows := by
  unfold Mail.update
  split
  · next r hr =>
    intro x hx
    rcases List.mem_or_eq_of_mem_set hx with h | h
    · exact hm x h
    · subst h; exact hf r (hm r (List.mem_of_getElem? hr))
  · exact hm

theorem add_rows (m : Mail) (l : P) : (m.add l).rows = m.rows := by
  unfold Mail.add; split <;> rfl

theorem remove_rows (m : Mail) (l : P) : (m.remove l).rows = m.rows := by
  unfold Mail.remove; split <;> rfl

theorem write_keeps {m : Mail} (hm : noAutomaticWaiting m.rows) (i : Nat) : noAutomaticWaiting (m.write i).rows := by
  unfold Mail.write
  split
  · exact update_keeps (by rw [add_rows]; exact hm) (fun _ _ => Or.inr (by simp))
  · exact hm

theorem unwrite_keeps {m : Mail} (hm : noAutomaticWaiting m.rows) (i : Nat) :
    noAutomaticWaiting (m.unwrite i).rows := by
  unfold Mail.unwrite
  split
  · exact update_keeps (by rw [remove_rows]; exact hm) (fun _ _ => Or.inr (by simp))
  · exact hm

theorem cancel_keeps (m : Mail) : noAutomaticWaiting m.cancel.rows := by
  intro r hr
  simp only [Mail.cancel, List.mem_map] at hr
  obtain ⟨r0, _, rfl⟩ := hr
  by_cases h : r0.owner = false ∧ r0.state = .intended
  · simp [h]
  · cases ho : r0.owner <;> cases hs : r0.state <;> simp_all

/-- The owner's answer, when it is not the automatic label, leaves no automatic write waiting to go out: a later pass
can never put back the label the owner turned down (before the fix, a "none of them" answer let the next pass write
the automatic label after all). -/
theorem answer_cancels_automatic (m : Mail) (c : Option P) (hc : c ≠ some m.decided)
    (h : (step m (.answer c)).1 = .ok) : noAutomaticWaiting (step m (.answer c)).2.rows := by
  cases hi : m.item with
  | none => simp [step, hi] at h
  | some it =>
    by_cases hp : it.state = .pending
    · simp only [step, hi, hp, bne_self_eq_false, Bool.false_eq_true, ite_false]
      have hne : (c == some m.decided) = false := by simp [hc]
      have base : noAutomaticWaiting (m.setVerdict c .review).cancel.rows := cancel_keeps _
      have mid : noAutomaticWaiting (match m.standing with
          | some i => if c != some m.decided then ((m.setVerdict c .review).cancel).unwrite i
              else (m.setVerdict c .review).cancel
          | none => (m.setVerdict c .review).cancel).rows := by
        split
        · split
          · exact unwrite_keeps base _
          · exact base
        · exact base
      unfold Mail.answer
      simp only [hne, Bool.false_eq_true, ite_false]
      split
      · exact base
      · split
        · split
          · apply write_keeps
            intro r hr
            simp only [List.mem_append, List.mem_singleton] at hr
            rcases hr with hr | rfl
            · exact mid r hr
            · exact Or.inl rfl
          · exact mid
        · exact mid
    · simp [step, hi, hp] at h

/-! ## 3. Cases and teeth -/

namespace Cases

open Mail

/-- Another label than `b`, keeping when `b` archives (and the reverse). -/
def o1 (b : P) : P := if b == .p1 then .p3 else .p1

/-- A third label, archiving. -/
def o2 (b : P) : P := if b == .p4 then .p2 else .p4

structure Trace where
  mode : Mode
  label : P
  fails : Bool
  events : List Event

/-- The scripts, each a story about one mail. -/
def scripts (b : P) : List (List Event) :=
  [ -- An answer, its repeat, and a second answer.
    [.review b, .answer (some (o2 b)), .again, .answer (some (o1 b)), .pass],
    -- A skip settles the item: the answer after it is refused.
    [.review (o1 b), .skip, .again, .answer (some b), .pass],
    -- A Gmail correction, then an answer to an item that came after it.
    [.pass, .move (some (o1 b)), .pass, .review b, .answer (some (o2 b)), .pass],
    -- A Gmail correction resolves the pending item; the answer after it is refused.
    [.review b, .move (some (o2 b)), .pass, .answer (some (o1 b)), .again],
    -- An undo, its repeat, a second undo; then an answer for the decided label.
    [.undo 0, .again, .undo 0, .review b, .answer (some b), .pass],
    -- "None of them".
    [.review b, .answer none, .pass, .pass],
    -- The owner changes the mail in Gmail before the retry; then an undo.
    [.move (some (o1 b)), .pass, .pass, .undo 0],
    -- An answer in shadow mode, then live again.
    [.mode .shadow, .review (o2 b), .answer (some (o1 b)), .mode .live, .pass, .pass],
    -- A pass and an undo in shadow mode.
    [.mode .shadow, .pass, .undo 0, .again, .pass],
    -- Removing the label is a correction to none; putting it back withdraws it.
    [.pass, .move none, .pass, .move (some b), .pass],
    -- The owner's own row undone.
    [.review b, .answer (some (o1 b)), .undo 1, .again, .pass],
    -- An answer after an undo writes the decided label as the owner's.
    [.undo 0, .pass, .review (o1 b), .answer (some b), .undo 1],
    -- An answer after a Gmail change no pass has read yet.
    [.move (some (o2 b)), .review b, .answer (some (o1 b)), .pass, .pass],
    -- A confirmation, then a Gmail correction and an undo of the replaced write.
    [.review b, .answer (some b), .pass, .move (some (o2 b)), .pass, .undo 0],
    -- "None of them" in shadow mode, then live.
    [.mode .shadow, .review b, .answer none, .mode .live, .pass],
    -- A refused undo leaves no record: its repeat runs again.
    [.undo 0, .pass, .again, .pass]]

def starts : List (Mode × P × Bool) :=
  [(.live, .p2, false), (.live, .p1, false), (.live, .p3, true), (.live, .p1, true), (.shadow, .p4, false)]

def traces : List Trace :=
  starts.flatMap fun (mode, label, fails) => (scripts label).map fun events => { mode, label, fails, events }

/-- Replays a trace with a Worker `w`: the mail after the first pass, then each event's answer and the mail after it. -/
def replay (w : Mail → Event → Answer × Mail) (t : Trace) : Mail × List (Answer × Mail) := Id.run do
  let m0 := start t.mode t.label t.fails
  let mut r : Run := { mail := m0, last := none }
  let mut out := []
  for e in t.events do
    let (a, r') := match e with
      | .again => match r.last with
        | some (e', a') =>
          if a' == .ok then (Answer.ok, r)
          else let (a, m) := w r.mail e'; (a, { mail := m, last := some (e', a) })
        | none => (.ok, r)
      | e => let (a, m) := w r.mail e; (a, { mail := m, last := if e.api then some (e, a) else r.last })
    r := r'
    out := out ++ [(a, r.mail)]
  return (m0, out)

/-- The reference replay agrees with `run`, so the exported answers are `run`'s. -/
def agrees (t : Trace) : Bool :=
  let (m0, out) := replay step t
  let (_, r) := t.events.foldl (fun (acc : List (Answer × Run) × Run) e =>
    let (a, r') := run acc.2 e; (acc.1 ++ [(a, r')], r')) ([], { mail := m0, last := none })
  (out.getLast?.map (·.2)) == (if t.events.isEmpty then none else some r.mail)

def stateOk : RowState → RowState → Bool
  | .intended, .intended | .intended, .applied | .intended, .failed => true
  | .applied, .applied | .applied, .undone => true
  | .undone, .undone | .failed, .failed => true
  | _, _ => false

/-- What every step keeps, checked on every exported one. -/
def invariantsHold (t : Trace) (before : Mail) (e : Event) (a : Answer) (after : Mail) : List String := Id.run do
  let mut out := []
  -- Rows are only added, never change label or origin, and leave `undone` or `failed` never.
  if !(before.rows.length ≤ after.rows.length &&
      (before.rows.zip after.rows).all fun (r, r') =>
        r.label == r'.label && r.owner == r'.owner && stateOk r.state r'.state)
  then out := out ++ ["a ledger row changed other than intended→applied/failed, applied→undone"]
  -- A settled item never changes.
  match before.item with
  | some it => if it.state != .pending && after.item != before.item then out := out ++ ["a settled item changed"]
  | none => pure ()
  -- The verdict confirms exactly the decided label.
  match after.verdict with
  | some v => if v.confirmed != (v.label == some after.decided) then out := out ++ ["a verdict confirms another label"]
  | none => pure ()
  -- In shadow mode nothing is written to Gmail but an undo.
  if before.mode == .shadow &&
      (before.rows.zip after.rows).any (fun (r, r') => r.state != .applied && r'.state == .applied) then
    out := out ++ ["a write went out in shadow mode"]
  if before.mode == .shadow && after.rows.length > before.rows.length then out := out ++ ["a row in shadow mode"]
  -- The owner's review answer, once given, is never overridden by an automatic write.
  match before.verdict with
  | some v =>
    if v.source == .review && v.label != some before.decided &&
        (before.rows.zip after.rows).any (fun (r, r') => !r.owner && r.state != .applied && r'.state == .applied) then
      out := out ++ ["an automatic write went out after the owner chose otherwise"]
  | none => pure ()
  -- Without the owner's own changes in Gmail, a mail carries at most one priority label.
  if !(t.events.any fun e => match e with | .move _ => true | _ => false) && after.gmail.length > 1 then
    out := out ++ ["mailsort left two priority labels"]
  -- A refused call changes nothing.
  if a != .ok && e != .again && after != before then out := out ++ ["a refused call changed the mail"]
  return out

def problemsIn (t : Trace) : List String := Id.run do
  let (m0, out) := replay step t
  let mut problems := if agrees t then [] else ["the replay disagrees with run"]
  let mut before := m0
  for (e, (a, after)) in t.events.zip out do
    problems := problems ++ invariantsHold t before e a after
    before := after
  return problems

/-- Broken Workers: each must answer differently on some case. -/
def flaws : List (String × (Mail → Event → Answer × Mail)) :=
  [("accepts a second answer", fun m e => match e with
      | .answer c => match m.item with
        | some it => if it.state == .skipped then step m e else (.ok, m.answer c)
        | none => step m e
      | e => step m e),
   ("accepts an answer after a skip", fun m e => match e with
      | .answer c => match m.item with
        | some it => if it.state == .skipped then (.ok, m.answer c) else step m e
        | none => step m e
      | e => step m e),
   ("keeps the automatic label beside the owner's answer", fun m e => match e with
      | .answer c => match step m e with
        | (.ok, _) => (.ok, { ({ m with applied := false } : Mail).answer c with applied := m.applied })
        | r => r
      | e => step m e),
   ("lets a later pass write the automatic label the owner turned down", fun m e => match e with
      | .answer _ => match step m e with
        | (.ok, after) => (.ok, { after with
            rows := (after.rows.zip m.rows).map (fun (r, r0) => if !r.owner && r0.state == .intended then r0 else r) ++
              after.rows.drop m.rows.length
            applied := m.applied })
        | r => r
      | e => step m e),
   ("retries an automatic write the owner has since changed in Gmail", fun m e => match e with
      | .pass => (.ok, (List.range m.feed.rows.length).foldl (fun m i => match m.rows[i]? with
          | some r => if r.state != .intended then m else if m.mode == .shadow then m.fail i else m.write i
          | none => m) m.feed)
      | e => step m e),
   ("undoes a write the owner has since replaced in Gmail", fun m e => match e with
      | .undo k => match m.rows[k]? with
        | some r => if r.state == .applied then (.ok, m.unwrite k) else (.notUndoable, m)
        | none => (.notFound, m)
      | e => step m e),
   ("leaves the review item pending after a Gmail correction", fun m e => match e with
      | .pass => let after := m.pass; (.ok, { after with item := m.item })
      | e => step m e),
   ("writes the owner's answer in shadow mode", fun m e => match e with
      | .answer _ => if m.mode == .shadow then
          match step { m with mode := .live } e with
          | (a, after) => (a, { after with mode := .shadow })
        else step m e
      | e => step m e),
   ("refuses an undo in shadow mode", fun m e => match e with
      | .undo _ => if m.mode == .shadow then (.notUndoable, m) else step m e
      | e => step m e),
   ("archives a P1 answer", fun m e => match e with
      | .answer (some .p1) => match step m e with
        | (.ok, after) => (.ok, { after with inbox := false })
        | r => r
      | e => step m e),
   ("keeps a Gmail correction after the label is put back", fun m e => match e with
      | .pass => let after := m.pass
        (.ok, if after.verdict.isNone && m.verdict.isSome then { after with verdict := m.verdict } else after)
      | e => step m e),
   ("leaves an undone write's mail archived", fun m e => match e with
      | .undo _ => match step m e with
        | (.ok, after) => (.ok, { after with inbox := m.inbox })
        | r => r
      | e => step m e),
   ("retries an automatic write in shadow mode", fun m e => match e with
      | .pass => if m.mode == .shadow then
          match step { m with mode := .live } e with
          | (a, after) => (a, { after with mode := .shadow })
        else step m e
      | e => step m e),
   ("confirms by the item's suggestion, not the decided label", fun m e => match e with
      | .answer c => match step m e with
        | (.ok, after) => (.ok, { after with verdict := after.verdict.map fun v =>
            { v with confirmed := match m.item with | some it => c == some it.suggested | none => v.confirmed } })
        | r => r
      | e => step m e),
   ("forgets mailsort's record of the labels on an undo", fun m e => match e with
      | .undo _ => match step m e with
        | (.ok, after) => (.ok, { after with current := m.current })
        | r => r
      | e => step m e),
   ("answers a Gmail correction by the review's suggestion", fun m e => match e with
      | .move c => (.ok, { m.move c with item := m.item.map fun it =>
          if it.state == .pending then { it with state := .confirmed, resolved := some it.suggested } else it })
      | e => step m e)]

/-- A repeated answered request runs again, a broken Worker in `run` rather than `step`. -/
def rerunsRepeats (t : Trace) : Bool := Id.run do
  let m0 := start t.mode t.label t.fails
  let mut m := m0
  let mut last : Option Event := none
  let mut answers := []
  for e in t.events do
    let e' := if e == .again then last.getD .again else e
    let (a, m') := step m e'
    if e.api then last := some e
    answers := answers ++ [a]
    m := m'
  return answers != ((replay step t).2.map (·.1))

def problems : List String := Id.run do
  let mut out := []
  for t in traces do
    out := out ++ problemsIn t
  for (name, w) in flaws do
    if traces.all fun t => replay w t == replay step t then
      out := out ++ [s!"no case catches a Worker that {name}"]
  if !traces.any rerunsRepeats then out := out ++ ["no case catches a Worker that runs a repeated request again"]
  let all := traces.flatMap fun t => (replay step t).2.map (·.1)
  for a in [Answer.ok, .notFound, .alreadyResolved, .notUndoable] do
    if !all.contains a then out := out ++ [s!"no call answers {a.name}"]
  let mails := traces.flatMap fun t => (replay step t).2.map (·.2)
  if !mails.any (·.rows.any (·.superseded)) then out := out ++ ["no case supersedes a write"]
  if !mails.any (·.rows.any fun r => !r.owner && r.state == .failed) then out := out ++ ["no automatic write fails"]
  if !mails.any (·.gmail.length > 1) then out := out ++ ["no case reaches two priority labels"]
  return out

def str (s : String) : String := "\"" ++ s ++ "\""

def optJson (o : Option P) : String := match o with | some l => str l.name | none => "null"

def modeName : Mode → String
  | .live => "live"
  | .shadow => "shadow"

def eventJson : Event → String
  | .pass => "{\"event\":\"pass\"}"
  | .move c => s!"\{\"event\":\"move\",\"label\":{optJson c}}"
  | .mode x => s!"\{\"event\":\"mode\",\"mode\":{str (modeName x)}}"
  | .review s => s!"\{\"event\":\"review\",\"label\":{str s.name}}"
  | .answer c => s!"\{\"event\":\"answer\",\"label\":{optJson c}}"
  | .skip => "{\"event\":\"skip\"}"
  | .undo k => s!"\{\"event\":\"undo\",\"row\":{k}}"
  | .again => "{\"event\":\"again\"}"

def rowState : RowState → String
  | .intended => "intended"
  | .applied => "applied"
  | .undone => "undone"
  | .failed => "failed"

def itemState : ItemState → String
  | .pending => "pending"
  | .confirmed => "confirmed"
  | .corrected => "corrected"
  | .skipped => "skipped"

def labelsJson (l : List P) : String := "[" ++ ",".intercalate (l.map (str ·.name)) ++ "]"

def mailJson (m : Mail) : String :=
  let verdict := match m.verdict with
    | some v =>
      s!"\{\"verdict\":{str (if v.confirmed then "confirmed" else "corrected")},\"label\":{optJson v.label}," ++
        s!"\"source\":{str (match v.source with | .review => "review" | .gmail => "gmail")}}"
    | none => "null"
  let item := match m.item with
    | some it => s!"\{\"state\":{str (itemState it.state)},\"resolved\":{optJson it.resolved}}"
    | none => "null"
  let rows := ",".intercalate (m.rows.map fun r =>
    s!"\{\"label\":{str r.label.name},\"origin\":{str (if r.owner then "owner" else "auto")}," ++
      s!"\"state\":{str (rowState r.state)},\"superseded\":{r.superseded}}")
  s!"\{\"outcome\":{str (if m.applied then "applied" else "suggested")},\"verdict\":{verdict},\"rows\":[{rows}]," ++
    s!"\"item\":{item},\"gmail\":{labelsJson m.gmail},\"inbox\":{m.inbox},\"current\":{labelsJson m.current}}"

def caseJson (t : Trace) : String :=
  let (m0, out) := replay step t
  s!"\{\"mode\":{str (modeName t.mode)},\"label\":{str t.label.name},\"fails\":{t.fails}," ++
    "\"events\":[" ++ ",".intercalate (t.events.map eventJson) ++ "],\"start\":" ++ mailJson m0 ++ ",\"after\":[\n" ++
    ",\n".intercalate (out.map fun (a, m) => s!"\{\"answer\":{str a.name},\"mail\":{mailJson m}}") ++ "]}"

def json : String :=
  "{\"contract\":\"mailsort-lifecycle-v1\",\"cases\":[\n" ++ ",\n".intercalate (traces.map caseJson) ++ "\n]}\n"

end Cases

end Contracts.MailsortLifecycle

/-! ## The exporter -/

open Contracts.MailsortLifecycle.Cases in
/-- `lean --run MailsortLifecycle.lean OUT`: writes the cases, after checking the invariants on every step of them and
that they catch every broken Worker above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: MailsortLifecycle.lean <out.json>"; return 2
  let found := problems.eraseDups
  if !found.isEmpty then
    for p in found do IO.eprintln s!"mailsort-lifecycle-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
