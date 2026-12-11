/-!
# backup-retention: what a backup cleanup may delete

Every application that keeps its own backups deletes old ones after each new backup completes. Ten places in this
repository do that, each in its own language and layout. This file states, once, what any of them must hold, and
proves what holding it buys:

1. **The interface** (`Ok`): the four clauses a cleanup's deletion list keeps.
2. **What the tests check** (`mayDelete`): for each scene, the list of ids a cleanup may delete. `mayDelete_iff_ok`
   proves "every deleted id is on the list" says exactly what `Ok` says, so the exported cases (`cases.json`, written
   by `main` below) are the contract, not a copy of it.
3. **The guarantee** (`silent_safe`): when the application reports truthfully, its cleanup keeps the contract and
   Home alerts on its thresholds, a quiet Home means a fresh complete copy and a restore-proven copy exist.
4. **Why clause 4 exists** (`keep30_loses_proven_when_drill_fails`, `keep7_loses_proven_by_day8`): a cleanup that
   only counts copies deletes the one copy a drill proved.

Implementations import nothing from here. Their tests read the built `cases.json`, run their own cleanup on
each scene and check every id it deletes is on the scene's list. Core library only.
-/
namespace Contracts.Backup

/-! ## 1. The interface -/

/-- One backup in the bucket. A larger `id` is newer (backup names start with their job's time). -/
structure Copy where
  id : Nat
  /-- Its manifest (or complete marker) was written: the copy is whole. -/
  complete : Bool
  /-- The application's restore drill restored this copy and every check passed. -/
  proven : Bool
  /-- The UTC day its job started, for a cleanup that counts days (`Scene.byDay`). -/
  day : Nat := 0
  deriving Repr, DecidableEq

/-- One cleanup: the copy that just completed (`current`), the bucket's older copies, and the declared count: of copies,
or, with `byDay`, of days (the newest complete copy of a day stands for it). -/
structure Scene where
  current : Copy
  older : List Copy
  keep : Nat
  byDay : Bool := false
  deriving Repr

/-- A cleanup's answer: the ids it deletes. -/
abbrev Decision := List Nat

namespace Scene

def all (s : Scene) : List Copy := s.current :: s.older

/-- A well-formed scene: the current copy is complete and newer than every older one. -/
def wf (s : Scene) : Prop := s.current.complete = true ∧ ∀ c ∈ s.older, c.id < s.current.id

end Scene

/-- The newest `keep` complete copies' ids, newest first. -/
def newestCopies (s : Scene) : List Nat :=
  (((s.all.filter (·.complete)).map (·.id)).mergeSort (fun a b => decide (b ≤ a))).take s.keep

/-- The newest complete copy of each of the newest `keep` days that have one, newest first. -/
def newestDays (s : Scene) : List Nat :=
  let sorted := (s.all.filter (·.complete)).mergeSort (fun a b => decide (b.id ≤ a.id))
  let firsts := sorted.foldl (fun (acc : List Copy) c => if acc.any (·.day == c.day) then acc else acc ++ [c]) []
  (firsts.take s.keep).map (·.id)

/-- The copies clause 3 keeps: by count, or by day for a cleanup that counts days. -/
def newestComplete (s : Scene) : List Nat := if s.byDay then newestDays s else newestCopies s

/-- Folds in one copy, remembering the newest proven one. -/
def pickProven (acc : Option Copy) (c : Copy) : Option Copy :=
  if c.proven then
    match acc with
    | some a => if a.id < c.id then some c else some a
    | none => some c
  else acc

/-- The newest copy a drill proved. -/
def newestProven (cs : List Copy) : Option Copy := cs.foldl pickProven none

/-- Clause 1: the copy that just completed stays. -/
def KeepsCurrent (s : Scene) (d : Decision) : Prop := s.current.id ∉ d

/-- Clause 2: only copies that exist and are older than the current one are deleted. -/
def OnlyOlder (s : Scene) (d : Decision) : Prop := ∀ i ∈ d, ∃ c ∈ s.older, c.id = i

/-- Clause 3: the newest `keep` complete copies stay (all of them, when there are fewer); for a cleanup that counts
days, the newest complete copy of each of the newest `keep` days. Counting alone is not enough: a cleanup that kept the
oldest copies would hold `keep` copies and no recent history. -/
def KeepsNewest (s : Scene) (d : Decision) : Prop := ∀ i ∈ newestComplete s, i ∉ d

/-- Clause 4: the newest drill-proven copy stays: until the next drill passes it is the only copy known to restore. -/
def KeepsProven (s : Scene) (d : Decision) : Prop := ∀ p, newestProven s.all = some p → p.id ∉ d

/-- The contract: all four clauses. -/
def Ok (s : Scene) (d : Decision) : Prop := KeepsCurrent s d ∧ OnlyOlder s d ∧ KeepsNewest s d ∧ KeepsProven s d

/-- Clauses 1–3 only: what a cleanup must hold when its application is never drilled from these copies (its drill
restores a second copy that is never deleted). `Gate.lean` decides which applications may use it. -/
def OkUnpinned (s : Scene) (d : Decision) : Prop := KeepsCurrent s d ∧ OnlyOlder s d ∧ KeepsNewest s d

/-! ## 2. What the tests check -/

/-- The ids a cleanup may delete in a scene: older copies that are not the current one, not among the newest `keep`
complete ones, and, for a cleanup that pins, not the newest proven one. The exporter (`main`) writes this list for every
scene, and a cleanup's test checks only that each id it deletes is on it: `mayDelete_iff_ok` proves that is the
contract, word for word. -/
def mayDelete (s : Scene) (pinned : Bool) : List Nat :=
  (s.older.map (·.id)).filter fun i =>
    i != s.current.id && !(newestComplete s).contains i && !(pinned && (newestProven s.all).map (·.id) == some i)

set_option linter.unusedSimpArgs false in
theorem mem_mayDelete (s : Scene) (pinned : Bool) (i : Nat) :
    i ∈ mayDelete s pinned ↔ (∃ c ∈ s.older, c.id = i) ∧ i ≠ s.current.id ∧ i ∉ newestComplete s ∧
      (pinned = true → ∀ p, newestProven s.all = some p → p.id ≠ i) := by
  unfold mayDelete
  cases pinned <;> cases h : newestProven s.all <;> simp [h, List.mem_map, and_assoc]

theorem mayDelete_iff_okUnpinned (s : Scene) (d : Decision) :
    (∀ i ∈ d, i ∈ mayDelete s false) ↔ OkUnpinned s d := by
  simp only [mem_mayDelete]
  constructor
  · intro h
    exact ⟨fun hc => (h _ hc).2.1 rfl, fun i hi => (h i hi).1, fun i hi hd => (h i hd).2.2.1 hi⟩
  · rintro ⟨hc, ho, hn⟩ i hi
    exact ⟨ho i hi, fun he => hc (he ▸ hi), fun hm => hn i hm hi, fun h => nomatch h⟩

theorem mayDelete_iff_ok (s : Scene) (d : Decision) : (∀ i ∈ d, i ∈ mayDelete s true) ↔ Ok s d := by
  simp only [mem_mayDelete]
  constructor
  · intro h
    exact ⟨fun hc => (h _ hc).2.1 rfl, fun i hi => (h i hi).1, fun i hi hd => (h i hd).2.2.1 hi,
      fun p hp hd => (h _ hd).2.2.2 (by trivial) p hp rfl⟩
  · rintro ⟨hc, ho, hn, hp⟩ i hi
    exact ⟨ho i hi, fun he => hc (he ▸ hi), fun hm => hn i hm hi, fun _ p hq he => hp p hq (he ▸ hi)⟩

instance (s : Scene) (d : Decision) : Decidable (Ok s d) :=
  decidable_of_iff _ (mayDelete_iff_ok s d)

instance (s : Scene) (d : Decision) : Decidable (OkUnpinned s d) :=
  decidable_of_iff _ (mayDelete_iff_okUnpinned s d)

/-! ## A reference cleanup (only for checking the cases; never production code) -/

/-- Stays: a complete copy with fewer than `keep - 1` newer complete older copies (with the current one, `keep`
complete copies), or the newest proven copy. -/
def refKeeps (s : Scene) (c : Copy) : Bool :=
  (c.complete && decide ((s.older.filter (fun o => o.complete && decide (c.id < o.id))).length < s.keep - 1))
    || (newestProven s.all).map (·.id) == some c.id

def reference (s : Scene) : Decision := (s.older.filter (fun c => !refKeeps s c)).map (·.id)

theorem pickProven_mem (cs : List Copy) :
    ∀ acc p, cs.foldl pickProven acc = some p → acc = some p ∨ p ∈ cs := by
  induction cs with
  | nil => intro acc p h; exact .inl h
  | cons c cs ih =>
    intro acc p h
    simp only [List.foldl] at h
    rcases ih _ _ h with h' | h'
    · unfold pickProven at h'
      split at h'
      · split at h'
        · split at h' <;> simp_all
        · simp_all
      · exact .inl h'
    · exact .inr (List.mem_cons_of_mem _ h')

/-- The newest proven copy is one of the copies. -/
theorem newestProven_mem (cs : List Copy) (p : Copy) (h : newestProven cs = some p) : p ∈ cs := by
  rcases pickProven_mem cs none p h with h' | h'
  · cases h'
  · exact h'

theorem reference_onlyOlder (s : Scene) : OnlyOlder s (reference s) := by
  intro i hi
  simp only [reference, List.mem_map, List.mem_filter] at hi
  obtain ⟨c, ⟨hc, _⟩, rfl⟩ := hi
  exact ⟨c, hc, rfl⟩

theorem reference_keepsCurrent (s : Scene) (hwf : s.wf) : KeepsCurrent s (reference s) := by
  intro hm
  simp only [reference, List.mem_map, List.mem_filter] at hm
  obtain ⟨c, ⟨hc, _⟩, hid⟩ := hm
  have := hwf.2 c hc
  omega

theorem reference_keepsProven (s : Scene) : KeepsProven s (reference s) := by
  intro p hp hm
  simp only [reference, List.mem_map, List.mem_filter] at hm
  obtain ⟨c, ⟨_, hk⟩, hid⟩ := hm
  simp [refKeeps, hp, hid] at hk

/-! ## 3. The guarantee: what exists while Home is quiet -/

/-- One copy somewhere (R2 or the Dropbox second copy) at some moment; times in hours. -/
structure Held where
  id : Nat
  doneAt : Nat
  complete : Bool
  /-- When a drill restored this copy and passed. -/
  provenAt : Option Nat
  deriving Repr, DecidableEq

/-- One moment: the time, the copies that exist, and the two times the application reports to Home. -/
structure Snapshot where
  now : Nat
  held : List Held
  lastBackupAt : Option Nat
  lastDrillAt : Option Nat
  deriving Repr

/-- Home's two thresholds in hours (today backup_stale 72, restore_drill_stale 35 days). -/
structure Limits where
  backupStale : Nat
  drillStale : Nat
  deriving Repr

/-- The application's side: both reported times belong to copies that still exist. Clause 1 gives the first half,
clause 4 the second. -/
def Producer (s : Snapshot) : Prop :=
  (∀ t, s.lastBackupAt = some t → ∃ h ∈ s.held, h.complete = true ∧ h.doneAt = t) ∧
  (∀ t, s.lastDrillAt = some t → ∃ h ∈ s.held, h.provenAt = some t)

/-- Home's side: quiet only when both reports are within their thresholds; a missing report alerts. -/
def silent (lim : Limits) (s : Snapshot) : Bool :=
  match s.lastBackupAt, s.lastDrillAt with
  | some b, some d => decide (s.now ≤ b + lim.backupStale) && decide (s.now ≤ d + lim.drillStale)
  | _, _ => false

/-- What the owner cares about: a fresh complete copy and a copy known to restore. -/
def Safe (lim : Limits) (s : Snapshot) : Prop :=
  (∃ h ∈ s.held, h.complete = true ∧ s.now ≤ h.doneAt + lim.backupStale) ∧
  (∃ h ∈ s.held, h.provenAt.isSome = true)

theorem silent_safe (lim : Limits) (s : Snapshot) (hp : Producer s) (hs : silent lim s = true) :
    Safe lim s := by
  unfold silent at hs
  split at hs
  · rename_i b d hb hd
    simp only [Bool.and_eq_true, decide_eq_true_eq] at hs
    obtain ⟨h1, _⟩ := hs
    obtain ⟨h, hh, hc, ht⟩ := hp.1 b hb
    obtain ⟨g, hg, hgt⟩ := hp.2 d hd
    exact ⟨⟨h, hh, hc, by omega⟩, ⟨g, hg, by simp [hgt]⟩⟩
  · simp at hs

/-! ## 4. Why clause 4: a cleanup that only counts copies -/

/-- Keeping `days` daily copies is keeping the copies completed in the last `days` days. -/
def windowKeep (days now : Nat) (hs : List Held) : List Held :=
  hs.filter (fun h => decide (now < h.doneAt + days * 24))

/-- A copy a day; day 0's copy passed a drill at 02:00 that day, and no drill has passed since. -/
def dailyCopies (n : Nat) : List Held :=
  (List.range (n + 1)).map fun i =>
    { id := i, doneAt := i * 24, complete := true, provenAt := (if i = 0 then some 2 else none) }

/-- Day 30, 03:00: the next monthly drill is due and fails. A bucket that keeps 30 copies no longer has a proven one. -/
theorem keep30_loses_proven_when_drill_fails :
    ¬ ∃ h ∈ windowKeep 30 (30 * 24 + 3) (dailyCopies 30), h.provenAt.isSome = true := by
  decide

/-- A bucket that keeps 7 has none from day 8, three weeks before the next drill. -/
theorem keep7_loses_proven_by_day8 :
    ¬ ∃ h ∈ windowKeep 7 (8 * 24) (dailyCopies 8), h.provenAt.isSome = true := by
  decide

/-- A copy a day, and a drill every `k` days at 02:00 that restores that day's copy and passes. -/
def drilledEvery (k n : Nat) : List Held :=
  (List.range (n + 1)).map fun i =>
    { id := i, doneAt := i * 24, complete := true, provenAt := (if i % k = 0 then some (i * 24 + 2) else none) }

/-- Whether a copy kept at `now` was proven by then. -/
def provenBy (now : Nat) (h : Held) : Bool := h.provenAt.any (· ≤ now)

set_option maxRecDepth 20000 in
/-- The other way to meet rule 4 while drills pass, for a cleanup that may not pin (Model Router: pinning would hold
request bodies past the owner's fourteen days): drill every 6 days and keep 7. From the first drill on, through six
cycles of every hour, a kept copy is proven. -/
theorem keep7_drill6_keeps_proven :
    ∀ t, t < 37 * 24 → 2 ≤ t → (windowKeep 7 t (drilledEvery 6 (t / 24))).any (provenBy t) = true := by
  decide

/-- Pinning the proven copy: however many drills fail after it, it stays. -/
def pinKeep (days now : Nat) (hs : List Held) : List Held :=
  hs.filter (fun h => decide (now < h.doneAt + days * 24) || h.provenAt.isSome)

theorem pin_keeps_proven (days now : Nat) (hs : List Held) (g : Held) (hg : g ∈ hs)
    (hp : g.provenAt.isSome = true) : g ∈ pinKeep days now hs := by
  simp [pinKeep, hg, hp]

/-! ## 5. The cases -/

namespace Cases

/-- Whether day `d`'s backup never completed (a failed job), by failure pattern. -/
def incomplete (pattern n d : Nat) : Bool :=
  match pattern with
  | 0 => false
  | 1 => d % 3 == 1
  | 2 => n ≥ 3 && d + 3 ≥ n
  | 3 => d < n / 2
  | k => (d * 7919 + k * 104729) % 100 < 25

/-- One copy as the cases name it: its day and its run that day (0, or 1 for a second job the same day). -/
structure Day where
  day : Nat
  seq : Nat
  complete : Bool
  proven : Bool
  deriving BEq

def Day.toCopy (c : Day) : Copy := { id := c.day * 2 + c.seq, complete := c.complete, proven := c.proven, day := c.day }

/-- `n` days of older copies; `twice`: some days ran a second job; `provenDay`: the day whose copy a drill proved. -/
def mkDays (n pattern : Nat) (twice : Bool) (provenDay : Option Nat) : List Day :=
  let base := (List.range n).map fun d =>
    { day := d, seq := 0, complete := !incomplete pattern n d, proven := false : Day }
  let extra := if twice then
      (List.range n).filter (· % 5 == 2) |>.map fun d => { day := d, seq := 1, complete := true, proven := false : Day }
    else []
  (base ++ extra).map fun c => { c with proven := c.complete && c.seq == 0 && provenDay == some c.day }

structure Case where
  id : Nat
  older : List Day
  current : Day

/-- Histories around both keeps in use (7 and 30), every failure pattern, with and without second runs, and a
proven copy that is the oldest, about a week old or about a month old. -/
def cases : List Case := Id.run do
  let mut out : Array Case := #[]
  for n in [0, 1, 2, 5, 6, 7, 8, 9, 12, 29, 30, 31, 32, 40] do
    for pattern in [0, 1, 2, 3, 4, 5, 6] do
      for twice in [false, true] do
        let complete := (mkDays n pattern false none).filter (·.complete) |>.map (·.day)
        let provens : List (Option Nat) :=
          [none, complete.head?, (complete.filter (· + 8 ≥ n)).head?, (complete.filter (· + 31 ≥ n)).head?]
        for p in provens.eraseDups do
          let older := mkDays n pattern twice p
          -- Patterns coincide on short histories: each distinct scene once.
          if !out.any (fun c => c.current.day == n && c.older == older) then
            out := out.push { id := out.size, older,
                              current := { day := n, seq := 0, complete := true, proven := false } }
  return out.toList

/-- A keep in use: a count, of days when `byDay` (written `7d`). -/
structure Keep where
  count : Nat
  byDay : Bool := false

def Keep.name (k : Keep) : String := s!"{k.count}" ++ (if k.byDay then "d" else "")

def Case.scene (c : Case) (k : Keep) : Scene :=
  { current := c.current.toCopy, older := c.older.map Day.toCopy, keep := k.count, byDay := k.byDay }

/-! ### Broken cleanups the cases must catch -/

def unpinned (s : Scene) : Decision :=
  (s.older.filter (fun c => !(c.complete && decide
    ((s.older.filter (fun o => o.complete && decide (c.id < o.id))).length < s.keep - 1)))).map (·.id)

def mutants : List (String × Bool × (Scene → Decision)) :=
  [("deletes the current copy", false, fun s => s.current.id :: reference s),
   ("counts incomplete copies", false, fun s =>
      let keepIds := (s.older.map (·.id)).mergeSort (· ≥ ·) |>.take (s.keep - 1)
      (s.older.filter (fun c => !keepIds.contains c.id)).map (·.id)),
   ("keeps one fewer", false, fun s => reference { s with keep := s.keep - 1 }),
   ("keeps the oldest", false, fun s =>
      let keepIds := ((s.older.filter (·.complete)).map (·.id)).mergeSort (· ≤ ·) |>.take (s.keep - 1)
      (s.older.filter (fun c => !keepIds.contains c.id)).map (·.id)),
   ("deletes a copy that is not there", false, fun s => (s.current.id + 1) :: reference s),
   ("ignores the proven copy", true, unpinned)]

/-- Deletes every older copy but those `keep` names (and the proven one): by days or by copies, whichever `byDay` is
not. -/
def keepOnly (keep : Scene → List Nat) (s : Scene) : Decision :=
  (s.older.filter (fun c => !(keep s).contains c.id && (newestProven s.all).map (·.id) != some c.id)).map (·.id)

/-- Broken cleanups that count days: the cases for a `7d` keep must catch each. -/
def dayMutants : List (String × Bool × (Scene → Decision)) :=
  [("deletes the current copy", false, fun s => s.current.id :: keepOnly newestDays s),
   ("keeps one day fewer", false, keepOnly fun s => newestDays { s with keep := s.keep - 1 }),
   ("keeps copies, not days", false, keepOnly newestCopies),
   ("ignores the proven copy", true, fun s => (s.older.filter (fun c => !(newestDays s).contains c.id)).map (·.id))]

/-- Clauses 1–3, or all four for a cleanup that pins. -/
def judge (pinned : Bool) (s : Scene) (d : Decision) : Bool := d.all (mayDelete s pinned).contains

/-- Problems with the cases themselves: empty when they have teeth. -/
def problems (keeps : List Keep) : List String := Id.run do
  let mut out := []
  for keep in keeps do
    if keep.byDay then
      if !(cases.all fun c => judge true (c.scene keep) (keepOnly newestDays (c.scene keep))) then
        out := out ++ [s!"keep {keep.name}: the reference cleanup breaks the contract"]
      for (name, pinned, m) in dayMutants do
        if cases.all (fun c => judge pinned (c.scene keep) (m (c.scene keep))) then
          out := out ++ [s!"keep {keep.name}: no scene catches a cleanup that {name}"]
      continue
    let refFails := (cases.filter fun c => !judge true (c.scene keep) (reference (c.scene keep)))
    if !refFails.isEmpty then
      out := out ++ [s!"keep {keep.name}: the reference cleanup breaks the contract in {refFails.length} scenes"]
    if !(cases.all fun c => judge false (c.scene keep) (unpinned (c.scene keep))) then
      out := out ++ [s!"keep {keep.name}: the unpinned reference cleanup breaks clauses 1-3"]
    for (name, pinned, m) in mutants do
      if cases.all (fun c => judge pinned (c.scene keep) (m (c.scene keep))) then
        out := out ++ [s!"keep {keep.name}: no scene catches a cleanup that {name}"]
  return out

def nats (xs : List Nat) : String := "[" ++ ",".intercalate (xs.map toString) ++ "]"

def names (keeps : List Keep) : String := "[" ++ ",".intercalate (keeps.map fun k => s!"\"{k.name}\"") ++ "]"

def bit (b : Bool) : String := if b then "1" else "0"

/-- One scene: its copies (`[id, day, seq, complete, proven]`, the current one first) and, for each keep by name, the
ids a cleanup may delete (`mayDelete`): `may_delete` for one that does not pin, `may_delete_pinned` for one that does.
-/
def caseJson (keeps : List Keep) (c : Case) : String :=
  let all := c.current :: c.older
  let copies := ",".intercalate (all.map fun d =>
    s!"[{d.day * 2 + d.seq},{d.day},{d.seq},{bit d.complete},{bit d.proven}]")
  let lists (pinned : Bool) := "{" ++ ",".intercalate (keeps.map fun k =>
    s!"\"{k.name}\":{nats (mayDelete (c.scene k) pinned)}") ++ "}"
  -- The copy the cleanup's drill record names (its newest passed drill's), which a pinning cleanup keeps.
  let proven := match newestProven (c.scene {count := 1}).all with
    | some p => toString p.id
    | none => "null"
  "{" ++ s!"\"id\":{c.id},\"current\":{c.current.day * 2},\"copies\":[{copies}],\"proven\":{proven}," ++
    s!"\"may_delete\":{lists false},\"may_delete_pinned\":{lists true}" ++ "}"

def json (keeps : List Keep) : String :=
  "{\"contract\":\"backup-retention-v1\",\"keeps\":" ++ names keeps ++
    ",\"copy\":[\"id\",\"day\",\"seq\",\"complete\",\"proven\"],\"cases\":[\n" ++
    ",\n".intercalate (cases.map (caseJson keeps)) ++ "\n]}\n"

end Cases

end Contracts.Backup

/-! ## The exporter -/

open Contracts.Backup.Cases in
/-- `lean --run BackupRetention.lean OUT KEEP...`: writes the cases for each `keep` in use (`7`, or `7d` for a cleanup
that counts days), after checking they still catch every broken cleanup above. -/
def main (args : List String) : IO UInt32 := do
  let out :: keepArgs := args
    | IO.eprintln "usage: BackupRetention.lean <out.json> <keep>..."; return 2
  let keeps := keepArgs.filterMap fun a =>
    if a.endsWith "d" then ((a.dropEnd 1).toString.toNat?).map ({ count := ·, byDay := true : Keep })
    else a.toNat?.map ({ count := · : Keep })
  if keeps.isEmpty || keeps.length != keepArgs.length then
    IO.eprintln "backup-retention-v1: give each keep in use as a positive number, or one with d for days"; return 2
  let found := problems keeps
  if !found.isEmpty then
    for p in found do IO.eprintln s!"backup-retention-v1 cases: {p}"
    return 1
  IO.FS.writeFile out (json keeps)
  return 0
