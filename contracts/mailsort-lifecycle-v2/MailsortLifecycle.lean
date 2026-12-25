/-!
# mailsort-lifecycle v2: one mail from its classification to the owner's last word

Mailsort (`mailsort/worker/src`) gives each mail one of four priority labels. A pass of the alarm (`pipeline.ts`)
classifies it and, in live mode, writes the label through the ledger (`writes.ts`: a row `intended`, then `applied`;
an undo `undone`; a write refused for good `failed`). After that the owner has the last word, two ways: they move or
remove the label in Gmail, which the next pass reads from the history as a verdict (`feedback.ts`); or they undo a
ledger entry (`api.ts` UndoLedgerEntry). Every API call carries a request ID: a repeat of an answered one gives the
first answer and does nothing.
This file states, once, what each of those does to one mail, and proves what that buys:

1. **The interface** (`step`): for each event, the answer and the mail after it: the decision's outcome and verdict,
   the ledger rows, the mail's priority labels and Inbox position in Gmail, and mailsort's own record of them
   (`current_labels`). The Worker's test replays the exported traces (`cases.json`, written by `main` below) in
   workerd and must match all of it after every event.
2. **The guarantees**: a refused call changes nothing (`refused_changes_nothing`); a pass in shadow mode never touches
   Gmail (`shadow_pass_never_writes_gmail`); every `intended` row is settled by a pass (`pass_clears_intended`); an
   accepted undo marks the row `undone`, removes its label and restores archived P2–P4 mail to the Inbox
   (`undo_restores_mail`); a write replaced by the owner in Gmail is refused and changes nothing
   (`superseded_not_undoable`).
3. **Teeth**: `main` refuses to write the cases unless each broken Worker in `flaws` answers differently on one.

Times are the order of events: the test advances its clock before every call, so no two ledger rows share a time.
The mail arrives in the Inbox with no user label; the Gmail write grant and the four linked labels are given. Not
modelled: label merges and aliases, spam rescue, the unread batch, write limits, and a Gmail failure other than the
first write's. Core library only.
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

/-- A ledger row: its label, its state, and whether the owner has replaced its label in Gmail since (`superseded`).
Every row is automatic (`origin = auto`) and recorded the mail in the Inbox with no user label. -/
structure Row where
  label : P
  state : RowState
  superseded : Bool
  deriving DecidableEq, Repr

/-- The owner's Gmail verdict: `confirmed` when the chosen label is the decided one; `label` none is "none of them". -/
structure Verdict where
  confirmed : Bool
  label : Option P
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
  | some _ => { (m.update i fun r => { r with state := .failed }) with applied := false }
  | none => m

/-- `feedback.ts` setVerdict for a Gmail verdict. -/
def setVerdict (m : Mail) (chosen : Option P) : Mail :=
  { m with verdict := some { confirmed := chosen == some m.decided, label := chosen } }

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
  if m.current == base then
    let m := m.withdraw
    match ledger with
    | some i => m.update i fun r => { r with superseded := false }
    | none => m
  else
    let others := m.current.filter fun l => some l != applied
    if !standing && others.isEmpty then m.withdraw
    else
      let chosen := others.head?
      let m := if (m.verdict.map (·.label == chosen)).getD false then m else m.setVerdict chosen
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

/-- The alarm's retry of an `intended` row: checked against the mail, then the gate. -/
def retry (m : Mail) (i : Nat) : Mail :=
  match m.rows[i]? with
  | some r =>
    if r.state != .intended then m
    else if m.changed r then m.fail i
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

end Mail

inductive Event where
  | pass
  | move (c : Option P)
  | mode (x : Mode)
  | undo (row : Nat)
  | again
  deriving DecidableEq, Repr

inductive Answer where
  | ok
  | notFound
  | notUndoable
  deriving DecidableEq, Repr

def Answer.name : Answer → String
  | .ok => "ok"
  | .notFound => "NOT_FOUND"
  | .notUndoable => "NOT_UNDOABLE"

/-- What one event does to the mail. `again` (a repeated request ID) is the trace's: see `run`. -/
def step (m : Mail) : Event → Answer × Mail
  | .pass => (.ok, m.pass)
  | .move c => (.ok, m.move c)
  | .mode x => (.ok, { m with mode := x })
  | .undo k => match m.rows[k]? with
    | none => (.notFound, m)
    | some r => if r.state == .applied && !r.superseded then (.ok, m.unwrite k) else (.notUndoable, m)
  | .again => (.ok, m)

/-- The first pass: the model answers `b`. In live mode the write goes out, unless Gmail answers it with a 503
(`fails`), which leaves the row `intended` for the next pass. -/
def start (mode : Mode) (b : P) (fails : Bool) : Mail :=
  let m : Mail := { mode, decided := b, applied := mode == .live, verdict := none, rows := [],
                    gmail := [], inbox := true, current := [], events := [] }
  if mode == .shadow then m
  else
    let m := { m with rows := [{ label := b, state := .intended, superseded := false }] }
    if fails then m else m.write 0

/-- The API calls carry request IDs. -/
def Event.api : Event → Bool
  | .undo _ => true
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
  | again => exact absurd rfl h
  | undo k =>
    cases hk : m.rows[k]? with
    | none => simp [step, hk]
    | some r =>
      by_cases hr : r.state = .applied ∧ r.superseded = false
      · simp [step, hk, hr] at h
      · simp [step, hk, hr]

theorem update_gmail_inbox_mode (m : Mail) (i : Nat) (f : Row → Row) :
    (m.update i f).gmail = m.gmail ∧ (m.update i f).inbox = m.inbox ∧ (m.update i f).mode = m.mode := by
  unfold Mail.update; split <;> exact ⟨rfl, rfl, rfl⟩

theorem fail_gmail_inbox_mode (m : Mail) (i : Nat) :
    (m.fail i).gmail = m.gmail ∧ (m.fail i).inbox = m.inbox ∧ (m.fail i).mode = m.mode := by
  unfold Mail.fail; split
  · exact update_gmail_inbox_mode _ _ _
  · exact ⟨rfl, rfl, rfl⟩

theorem judge_gmail_inbox_mode (m : Mail) :
    m.judge.gmail = m.gmail ∧ m.judge.inbox = m.inbox ∧ m.judge.mode = m.mode := by
  unfold Mail.judge
  simp only
  repeat' split
  all_goals simp_all [Mail.withdraw, Mail.setVerdict, update_gmail_inbox_mode]

theorem feed_gmail_inbox_mode (m : Mail) :
    m.feed.gmail = m.gmail ∧ m.feed.inbox = m.inbox ∧ m.feed.mode = m.mode := by
  unfold Mail.feed
  split
  · exact ⟨rfl, rfl, rfl⟩
  · exact judge_gmail_inbox_mode _

theorem retry_shadow (m : Mail) (i : Nat) (h : m.mode = .shadow) :
    (m.retry i).gmail = m.gmail ∧ (m.retry i).inbox = m.inbox ∧ (m.retry i).mode = .shadow := by
  unfold Mail.retry
  split
  · split
    · exact ⟨rfl, rfl, h⟩
    · split
      · have hf := fail_gmail_inbox_mode m i; exact ⟨hf.1, hf.2.1, hf.2.2.trans h⟩
      · simp only [h, beq_self_eq_true, ite_true]
        have hf := fail_gmail_inbox_mode m i; exact ⟨hf.1, hf.2.1, hf.2.2.trans h⟩
  · exact ⟨rfl, rfl, h⟩

theorem foldl_retry_shadow : ∀ (is : List Nat) (m : Mail), m.mode = .shadow →
    (is.foldl Mail.retry m).gmail = m.gmail ∧ (is.foldl Mail.retry m).inbox = m.inbox := by
  intro is
  induction is with
  | nil => intro m _; exact ⟨rfl, rfl⟩
  | cons i rest ih =>
    intro m hm
    simp only [List.foldl]
    have hr := retry_shadow m i hm
    have hrest := ih (m.retry i) hr.2.2
    exact ⟨hrest.1.trans hr.1, hrest.2.trans hr.2.1⟩

/-- A pass in shadow mode never writes to Gmail or changes Inbox position. -/
theorem shadow_pass_never_writes_gmail (m : Mail) (h : m.mode = .shadow) :
    (step m .pass).2.gmail = m.gmail ∧ (step m .pass).2.inbox = m.inbox := by
  simp only [step, Mail.pass]
  have hf := feed_gmail_inbox_mode m
  have hr := foldl_retry_shadow (List.range m.feed.rows.length) m.feed (hf.2.2.trans h)
  exact ⟨hr.1.trans hf.1, hr.2.trans hf.2.1⟩

theorem update_length (m : Mail) (i : Nat) (f : Row → Row) : (m.update i f).rows.length = m.rows.length := by
  unfold Mail.update; split <;> simp

theorem add_rows (m : Mail) (l : P) : (m.add l).rows = m.rows := by
  unfold Mail.add; split <;> rfl

theorem remove_rows (m : Mail) (l : P) : (m.remove l).rows = m.rows := by
  unfold Mail.remove; split <;> rfl

theorem update_getElem (m : Mail) (i j : Nat) (f : Row → Row) :
    (m.update i f).rows[j]? = if j = i then m.rows[i]?.map f else m.rows[j]? := by
  unfold Mail.update
  cases hi : m.rows[i]? with
  | none =>
    simp only
    by_cases hji : j = i
    · subst hji; simp [hi]
    · simp [hji]
  | some r =>
    simp only
    by_cases hji : j = i
    · subst hji
      have hlt : j < m.rows.length := (List.getElem?_eq_some_iff.mp hi).1
      simp [hlt]
    · simp [hji, List.getElem?_set_ne (Ne.symm hji)]

theorem retry_length (m : Mail) (i : Nat) : (m.retry i).rows.length = m.rows.length := by
  unfold Mail.retry
  split
  · split
    · rfl
    · split
      · unfold Mail.fail; split <;> simp [update_length]
      · split
        · unfold Mail.fail; split <;> simp [update_length]
        · unfold Mail.write; split <;> simp [update_length, add_rows]
  · rfl

theorem retry_settles_and_keeps (m : Mail) (i j : Nat) :
    ((j = i → ∀ r, (m.retry i).rows[j]? = some r → r.state ≠ .intended) ∧
     (j ≠ i → (m.retry i).rows[j]? = m.rows[j]?)) := by
  unfold Mail.retry
  cases hi : m.rows[i]? with
  | none =>
    refine ⟨fun hji r hr => ?_, fun _ => rfl⟩
    subst hji; rw [hi] at hr; cases hr
  | some r0 =>
    simp only
    by_cases hs : r0.state = .intended
    · simp only [hs, bne_self_eq_false, Bool.false_eq_true, ite_false]
      split
      · unfold Mail.fail; simp only [hi]
        refine ⟨fun hji r hr => ?_, fun hji => ?_⟩
        · rw [update_getElem] at hr; simp [hji, hi] at hr; subst hr; simp
        · rw [update_getElem]; simp [hji]
      · split
        · unfold Mail.fail; simp only [hi]
          refine ⟨fun hji r hr => ?_, fun hji => ?_⟩
          · rw [update_getElem] at hr; simp [hji, hi] at hr; subst hr; simp
          · rw [update_getElem]; simp [hji]
        · unfold Mail.write; simp only [hi]
          refine ⟨fun hji r hr => ?_, fun hji => ?_⟩
          · rw [update_getElem, add_rows] at hr; simp [hji, hi] at hr; subst hr; simp
          · rw [update_getElem, add_rows]; simp [hji]
    · have hne : (r0.state != .intended) = true := by simp [hs]
      simp only [hne, ite_true]
      refine ⟨fun hji r hr => ?_, fun _ => trivial⟩
      subst hji; rw [hi] at hr; cases hr; exact hs

theorem foldl_retry_preserves_length : ∀ (is : List Nat) (m : Mail),
    (is.foldl Mail.retry m).rows.length = m.rows.length := by
  intro is
  induction is with
  | nil => intro m; rfl
  | cons i rest ih => intro m; simp only [List.foldl]; rw [ih, retry_length]

theorem foldl_retry_clears : ∀ (is : List Nat) (m : Mail) (j : Nat) (r : Row),
    j ∈ is → (is.foldl Mail.retry m).rows[j]? = some r → r.state ≠ .intended := by
  intro is
  induction is with
  | nil => intro _ _ _ h; cases h
  | cons i rest ih =>
    intro m j r hj hr
    simp only [List.foldl] at hr
    rcases List.mem_cons.mp hj with rfl | hrest
    · by_cases hmem : j ∈ rest
      · exact ih (m.retry j) j r hmem hr
      · have hstay : ∀ (ks : List Nat) (m0 : Mail), j ∉ ks → (ks.foldl Mail.retry m0).rows[j]? = m0.rows[j]? := by
          intro ks
          induction ks with
          | nil => intro _ _; rfl
          | cons k ks' ihk =>
            intro m0 hnotin
            simp only [List.foldl]
            have hjk : j ≠ k := fun heq => hnotin (by simp [heq])
            have hnot' : j ∉ ks' := fun hm => hnotin (List.mem_cons_of_mem k hm)
            rw [ihk (m0.retry k) hnot', (retry_settles_and_keeps m0 k j).2 hjk]
        rw [hstay rest (m.retry j) hmem] at hr
        exact (retry_settles_and_keeps m j j).1 rfl r hr
    · exact ih (m.retry i) j r hrest hr

/-- Every `intended` row is settled by a pass (written `applied` or failed). -/
theorem pass_clears_intended (m : Mail) : ∀ r ∈ (step m .pass).2.rows, r.state ≠ .intended := by
  intro r hr
  simp only [step, Mail.pass] at hr
  obtain ⟨j, hget⟩ := List.mem_iff_getElem?.mp hr
  have hlen : j < m.feed.rows.length := by
    have hlt := (List.getElem?_eq_some_iff.mp hget).1
    rwa [foldl_retry_preserves_length] at hlt
  exact foldl_retry_clears (List.range m.feed.rows.length) m.feed j r (List.mem_range.mpr hlen) hget

/-- An accepted undo marks the row `undone`, removes its Gmail label, and restores archived P2–P4 mail to Inbox. -/
theorem undo_restores_mail (m : Mail) (k : Nat) (r : Row) (hr : m.rows[k]? = some r)
    (h : (step m (.undo k)).1 = .ok) :
    (step m (.undo k)).2.rows[k]? = some { r with state := .undone } ∧
      !(step m (.undo k)).2.gmail.contains r.label ∧
      (r.label.keeps = false → (step m (.undo k)).2.inbox = true) := by
  by_cases hok : r.state = .applied ∧ r.superseded = false
  · simp only [step, hr, hok.1, hok.2, beq_self_eq_true, Bool.not_false, Bool.and_self, ite_true, Mail.unwrite]
    refine ⟨?_, ?_, ?_⟩
    · rw [update_getElem, remove_rows]; simp [hr, hok.2]
    · rw [(update_gmail_inbox_mode (m.remove r.label) k _).1]
      unfold Mail.remove
      split
      · simp
      · next hnot => cases hc : m.gmail.contains r.label <;> simp_all
    · intro hk; simp [hk]
  · simp [step, hr, hok] at h

/-- A write replaced by the owner in Gmail can never be undone and changes nothing. -/
theorem superseded_not_undoable (m : Mail) (k : Nat) (r : Row) (hr : m.rows[k]? = some r) (hs : r.superseded = true) :
    (step m (.undo k)).1 = .notUndoable ∧ (step m (.undo k)).2 = m := by
  simp [step, hr, hs]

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
  [ -- An undo, its repeat, and a second undo.
    [.undo 0, .again, .undo 0, .pass],
    -- Removing the label is a correction to none; putting it back withdraws it and clears superseded.
    [.pass, .move none, .pass, .undo 0, .move (some b), .pass, .undo 0],
    -- Moving to another label supersedes the write; undo is refused; moving back lets undo succeed.
    [.pass, .move (some (o1 b)), .pass, .undo 0, .move (some b), .pass, .undo 0],
    -- The owner changes the mail in Gmail before the retry; the retry fails (`mail_changed`), undo is refused.
    [.move (some (o1 b)), .pass, .pass, .undo 0],
    -- Switching to shadow before the retry fails the automatic write; switching back to live keeps it failed.
    [.mode .shadow, .pass, .mode .live, .pass, .undo 0],
    -- An undo in shadow mode succeeds and updates current_labels; a following pass stays clean.
    [.mode .shadow, .pass, .undo 0, .again, .pass],
    -- A refused undo leaves no record: after a pass applies the pending write, its repeat succeeds.
    [.undo 0, .pass, .again, .pass],
    -- Missing ledger row answers NOT_FOUND and changes nothing.
    [.undo 1, .again, .pass],
    -- Owner moves to another label in shadow mode, then moves to the decided label (confirms) and removes (withdraws).
    [.move (some (o2 b)), .pass, .move (some b), .pass, .move none, .pass],
    -- Undo followed by owner re-applying another label in Gmail is judged cleanly from updated current_labels.
    [.pass, .undo 0, .pass, .move (some (o2 b)), .pass],
    -- Undo followed by owner re-applying the decided label confirms it.
    [.pass, .undo 0, .pass, .move (some b), .pass]]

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
  -- Rows are only added, never change label, and leave `undone` or `failed` never.
  if !(before.rows.length ≤ after.rows.length &&
      (before.rows.zip after.rows).all fun (r, r') => r.label == r'.label && stateOk r.state r'.state)
  then out := out ++ ["a ledger row changed other than intended→applied/failed, applied→undone"]
  -- The verdict confirms exactly the decided label.
  match after.verdict with
  | some v => if v.confirmed != (v.label == some after.decided) then out := out ++ ["a verdict confirms another label"]
  | none => pure ()
  -- In shadow mode nothing is written to Gmail but an undo.
  if before.mode == .shadow &&
      (before.rows.zip after.rows).any (fun (r, r') => r.state != .applied && r'.state == .applied) then
    out := out ++ ["a write went out in shadow mode"]
  if before.mode == .shadow && after.rows.length > before.rows.length then out := out ++ ["a row in shadow mode"]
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
  [("retries an automatic write the owner has since changed in Gmail", fun m e => match e with
      | .pass => (.ok, (List.range m.feed.rows.length).foldl (fun m i => match m.rows[i]? with
          | some r => if r.state != .intended then m else if m.mode == .shadow then m.fail i else m.write i
          | none => m) m.feed)
      | e => step m e),
   ("undoes a write the owner has since replaced in Gmail", fun m e => match e with
      | .undo k => match m.rows[k]? with
        | some r => if r.state == .applied then (.ok, m.unwrite k) else (.notUndoable, m)
        | none => (.notFound, m)
      | e => step m e),
   ("refuses an undo in shadow mode", fun m e => match e with
      | .undo _ => if m.mode == .shadow then (.notUndoable, m) else step m e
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
   ("forgets mailsort's record of the labels on an undo", fun m e => match e with
      | .undo _ => match step m e with
        | (.ok, after) => (.ok, { after with current := m.current })
        | r => r
      | e => step m e),
   ("leaves the decision applied after its automatic write fails", fun m e => match e with
      | .pass => let after := m.pass
        (.ok, if !after.applied && m.applied then { after with applied := true } else after)
      | e => step m e),
   ("accepts a second undo of an undone row", fun m e => match e with
      | .undo k => match m.rows[k]? with
        | some r => if r.state == .undone then (.ok, m.unwrite k) else step m e
        | none => (.notFound, m)
      | e => step m e),
   ("keeps superseded set after the owner puts the label back", fun m e => match e with
      | .pass => let after := m.pass
        (.ok, { after with rows := (after.rows.zip m.rows).map fun (r', r) =>
            if r.superseded && !r'.superseded then { r' with superseded := true } else r' })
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
  for a in [Answer.ok, .notFound, .notUndoable] do
    if !all.contains a then out := out ++ [s!"no call answers {a.name}"]
  let mails := traces.flatMap fun t => (replay step t).2.map (·.2)
  if !mails.any (·.rows.any (·.superseded)) then out := out ++ ["no case supersedes a write"]
  if !mails.any (·.rows.any fun r => r.state == .failed) then out := out ++ ["no automatic write fails"]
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
  | .undo k => s!"\{\"event\":\"undo\",\"row\":{k}}"
  | .again => "{\"event\":\"again\"}"

def rowState : RowState → String
  | .intended => "intended"
  | .applied => "applied"
  | .undone => "undone"
  | .failed => "failed"

def labelsJson (l : List P) : String := "[" ++ ",".intercalate (l.map (str ·.name)) ++ "]"

def mailJson (m : Mail) : String :=
  let verdict := match m.verdict with
    | some v =>
      s!"\{\"verdict\":{str (if v.confirmed then "confirmed" else "corrected")},\"label\":{optJson v.label}," ++
        "\"source\":\"gmail\"}"
    | none => "null"
  let rows := ",".intercalate (m.rows.map fun r =>
    s!"\{\"label\":{str r.label.name},\"origin\":\"auto\"," ++
      s!"\"state\":{str (rowState r.state)},\"superseded\":{r.superseded}}")
  s!"\{\"outcome\":{str (if m.applied then "applied" else "suggested")},\"verdict\":{verdict},\"rows\":[{rows}]," ++
    s!"\"gmail\":{labelsJson m.gmail},\"inbox\":{m.inbox},\"current\":{labelsJson m.current}}"

def caseJson (t : Trace) : String :=
  let (m0, out) := replay step t
  s!"\{\"mode\":{str (modeName t.mode)},\"label\":{str t.label.name},\"fails\":{t.fails}," ++
    "\"events\":[" ++ ",".intercalate (t.events.map eventJson) ++ "],\"start\":" ++ mailJson m0 ++ ",\"after\":[\n" ++
    ",\n".intercalate (out.map fun (a, m) => s!"\{\"answer\":{str a.name},\"mail\":{mailJson m}}") ++ "]}"

def json : String :=
  "{\"contract\":\"mailsort-lifecycle-v2\",\"cases\":[\n" ++ ",\n".intercalate (traces.map caseJson) ++ "\n]}\n"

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
    for p in found do IO.eprintln s!"mailsort-lifecycle-v2 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
