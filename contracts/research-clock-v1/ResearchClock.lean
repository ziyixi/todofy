/-!
# research-clock-v1: when a research row may be used

The contract between the private application's collector (it writes SEC rows with their public instant) and the
research datasets SDK and its consumers (they decide which rows a signal session may read). Lean states the rules
and both sides' contracts once, proves that the two contracts together rule out lookahead, and `main` exports the
test cases that every hand-written implementation runs. Nothing here generates code: implementations stay
hand-written and are held to the contract by those cases.

Time. A day is a New York calendar date, counted from 1970-01-01. An instant is `day * 1440 + minute`, the New
York wall-clock minute of that day; converting to UTC is each implementation's own time-zone library. The exported
cases only use wall times from 06:00 on, which daylight saving never makes ambiguous.

Calendar. `calendar.txt` lists the weekdays without an NYSE session and the weekdays EDGAR is closed. Holidays are
external facts: Lean does not judge them, it requires every stage to read the same list.

Only Lean's core library.
-/
namespace ResearchClock

/-! ## 1. Time and calendar -/

def wall (d : Nat) (h m : Nat) : Nat := d * 1440 + h * 60 + m
def dayOf (t : Nat) : Nat := t / 1440
def minuteOf (t : Nat) : Nat := t % 1440

/-- Saturday or Sunday (1970-01-01 was a Thursday). -/
def weekend (d : Nat) : Bool := (d + 4) % 7 == 0 || (d + 4) % 7 == 6

/-- The weekday closures of `calendar.txt`: input data, never derived here. -/
structure Calendar where
  secClosed : List Nat
  nyseClosed : List Nat

/-- EDGAR assigns filings accepted that day (before the cutoff) that day's filing date. -/
def Calendar.secOpen (c : Calendar) (d : Nat) : Bool := !weekend d && !c.secClosed.contains d
/-- NYSE holds a session that day. -/
def Calendar.nyseOpen (c : Calendar) (d : Nat) : Bool := !weekend d && !c.nyseClosed.contains d

/-- The first day from `d` on that satisfies `p`, looking at most `fuel` days ahead. -/
def firstFrom (p : Nat → Bool) (d : Nat) : Nat → Nat
  | 0 => d
  | fuel + 1 => if p d then d else firstFrom p (d + 1) fuel

theorem firstFrom_ge (p : Nat → Bool) (d : Nat) (fuel : Nat) : d ≤ firstFrom p d fuel := by
  induction fuel generalizing d with
  | zero => simp [firstFrom]
  | succ n ih =>
    simp only [firstFrom]
    split
    · exact Nat.le_refl d
    · exact Nat.le_trans (Nat.le_succ d) (ih (d + 1))

theorem firstFrom_found (p : Nat → Bool) (d : Nat) (fuel : Nat) (h : p d = true) :
    firstFrom p d (fuel + 1) = d := by
  simp [firstFrom, h]

theorem firstFrom_skip (p : Nat → Bool) (d : Nat) (fuel : Nat) (h : p d = false) :
    firstFrom p d (fuel + 1) = firstFrom p (d + 1) fuel := by
  simp [firstFrom, h]

/-! ## 2. The rules -/

/-- EDGAR's acceptance cutoff: 17:30 New York. -/
def cutoff : Nat := 17 * 60 + 30

/-- The filing date EDGAR assigns a filing accepted at `acc` under its general rule: that day when EDGAR is open
and it was accepted before 17:30, otherwise the next day EDGAR is open. EDGAR's own filing date is authoritative and
may be earlier for the forms it accepts until 22:00 (Section 16 forms, for example), so implementations use this rule
only to infer a filing date a row lacks. -/
def secFilingDay (c : Calendar) (acc : Nat) : Nat :=
  if c.secOpen (dayOf acc) && decide (minuteOf acc < cutoff) then dayOf acc
  else firstFrom c.secOpen (dayOf acc + 1) 30

/-- SEC disseminates a filing from 06:00 New York on its filing date, never before its acceptance. -/
def secPublic (filingDate : Nat) (acc : Nat) : Nat := max acc (wall filingDate 6 0)

/-- The session after `T`. -/
def nextSession (c : Calendar) (T : Nat) : Nat := firstFrom c.nyseOpen (T + 1) 30

/-- The decision instant of signal session `T`: 06:00 New York on the next session. -/
def decisionAt (c : Calendar) (T : Nat) : Nat := wall (nextSession c T) 6 0

/-! ## 3. The two contracts and what they guarantee together -/

/-- An SEC row as the collector hands it on. -/
structure SecRow where
  acceptedAt : Nat
  filingDate : Nat
  publicAt : Nat
  deriving Repr, DecidableEq

/-- The collector's exit contract: the filing date is a day EDGAR is open, not before the acceptance day, and the
public instant follows SEC's rule. -/
def SecRow.ok (c : Calendar) (r : SecRow) : Prop :=
  c.secOpen r.filingDate = true ∧ dayOf r.acceptedAt ≤ r.filingDate ∧
    r.publicAt = secPublic r.filingDate r.acceptedAt

instance (c : Calendar) (r : SecRow) : Decidable (r.ok c) := by
  unfold SecRow.ok; infer_instance

/-- A consumer: does signal session `T` read row `r`? -/
abbrev Consumer := Nat → SecRow → Bool

/-- The consumer's entry contract: it reads a row only once the row is public at the session's decision. -/
def Consumer.ok (c : Calendar) (use : Consumer) : Prop :=
  ∀ T r, use T r = true → r.publicAt ≤ decisionAt c T

/-- No lookahead: every row a session reads was accepted, and past 06:00 of its filing date, at the decision. -/
def NoLookahead (c : Calendar) (rows : SecRow → Prop) (use : Consumer) : Prop :=
  ∀ T r, rows r → use T r = true →
    r.acceptedAt ≤ decisionAt c T ∧ wall r.filingDate 6 0 ≤ decisionAt c T

/-- The two contracts compose: a collector that keeps its exit contract and a consumer that keeps its entry contract
never look ahead. Changing one stage only needs that stage's contract kept. -/
theorem no_lookahead (c : Calendar) (rows : SecRow → Prop) (use : Consumer)
    (collector : ∀ r, rows r → r.ok c) (consumer : use.ok c) : NoLookahead c rows use := by
  intro T r hr hu
  have h := consumer T r hu
  rw [(collector r hr).2.2, secPublic, Nat.max_le] at h
  exact h

/-- The consumer that compares the public instant keeps the entry contract. -/
def publicConsumer (c : Calendar) : Consumer := fun T r => decide (r.publicAt ≤ decisionAt c T)

theorem publicConsumer_ok (c : Calendar) : (publicConsumer c).ok c := by
  intro T r h
  simpa [publicConsumer] using h

/-- The consumer that compares the acceptance instant alone. -/
def acceptanceConsumer (c : Calendar) : Consumer := fun T r => decide (r.acceptedAt ≤ decisionAt c T)

/-- It breaks the entry contract on every calendar with a weekday that NYSE trades and EDGAR is closed (Columbus
Day, Veterans Day, a closure by executive order): a filing accepted at 17:45 the evening before gets the next open
EDGAR day as its filing date under the general rule, yet the acceptance consumer reads it one session early. -/
theorem acceptanceConsumer_breaks (c : Calendar) (d : Nat) (nyse : c.nyseOpen (d + 1) = true)
    (edgarClosed : c.secOpen (d + 1) = false) (edgarOpen : c.secOpen (d + 2) = true) :
    ∃ r T, r.ok c ∧ r.filingDate = secFilingDay c r.acceptedAt ∧ acceptanceConsumer c T r = true ∧
      ¬ r.publicAt ≤ decisionAt c T := by
  have hday : dayOf (wall d 17 45) = d := by simp only [wall, dayOf]; omega
  have hmin : minuteOf (wall d 17 45) = 1065 := by simp only [wall, minuteOf]; omega
  have hfd : secFilingDay c (wall d 17 45) = d + 2 := by
    have late : (c.secOpen d && decide (1065 < cutoff)) = false := by simp [cutoff]
    unfold secFilingDay
    rw [hday, hmin, late]
    simp only [Bool.false_eq_true, ↓reduceIte]
    rw [firstFrom_skip _ _ _ edgarClosed]
    exact firstFrom_found _ _ _ edgarOpen
  have hdec : decisionAt c d = wall (d + 1) 6 0 := by
    simp only [decisionAt, nextSession]
    rw [firstFrom_found _ _ _ nyse]
  refine ⟨⟨wall d 17 45, d + 2, secPublic (d + 2) (wall d 17 45)⟩, d, ⟨edgarOpen, ?_, rfl⟩, hfd.symm, ?_, ?_⟩
  · simp only [hday]; omega
  · simp only [acceptanceConsumer, hdec, wall, decide_eq_true_eq]
    omega
  · simp only [hdec, secPublic, wall]
    rw [Nat.max_le]
    intro ⟨_, h⟩
    omega

/-! ## 4. More properties of the rules -/

theorem secPublic_after_acceptance (fd : Nat) (acc : Nat) : acc ≤ secPublic fd acc :=
  Nat.le_max_left _ _

theorem secPublic_after_floor (fd : Nat) (acc : Nat) : wall fd 6 0 ≤ secPublic fd acc :=
  Nat.le_max_right _ _

/-- Reading a public instant as an acceptance instant changes nothing. -/
theorem secPublic_idempotent (fd : Nat) (acc : Nat) : secPublic fd (secPublic fd acc) = secPublic fd acc := by
  simp only [secPublic, Nat.max_def]
  split <;> (try split) <;> omega

/-- A filing is never dated before the day it was accepted. -/
theorem filing_not_before_acceptance (c : Calendar) (acc : Nat) : dayOf acc ≤ secFilingDay c acc := by
  unfold secFilingDay
  split
  · exact Nat.le_refl _
  · exact Nat.le_trans (Nat.le_succ _) (firstFrom_ge _ _ _)

/-- A row that keeps the collector's contract becomes public on its filing date (New York), which is the check the
collector's quality summary runs. -/
theorem public_on_filing_date (c : Calendar) (r : SecRow) (h : r.ok c) : dayOf r.publicAt = r.filingDate := by
  obtain ⟨_, hge, hpub⟩ := h
  rw [hpub]
  simp only [secPublic, Nat.max_def, dayOf, wall] at *
  split <;> omega

/-- The general rule's filing date keeps the contract whenever it lands on an open EDGAR day (always, unless the
calendar has a closure longer than thirty days). -/
theorem secFilingDay_ok (c : Calendar) (acc : Nat) (h : c.secOpen (secFilingDay c acc) = true) :
    SecRow.ok c ⟨acc, secFilingDay c acc, secPublic (secFilingDay c acc) acc⟩ :=
  ⟨h, filing_not_before_acceptance c acc, rfl⟩

/-- A filing dated after the session whose decision falls on day `D` is not public at 06:00 on `D`. -/
theorem not_public_before_filing_date (fd D : Nat) (acc : Nat) (h : D < fd) :
    ¬ secPublic fd acc ≤ wall D 6 0 := by
  simp only [secPublic]
  rw [Nat.max_le]
  intro ⟨_, h2⟩
  have := Nat.mul_le_mul_right 1440 h
  simp only [wall] at h2
  omega

/-! ## 5. Dates -/

/-- Days since 1970-01-01 of a Gregorian date from 1970 on (Howard Hinnant's algorithm). -/
def civil (y m d : Nat) : Nat :=
  let y := if m ≤ 2 then y - 1 else y
  let era := y / 400
  let yoe := y - era * 400
  let mp := if m > 2 then m - 3 else m + 9
  let doy := (153 * mp + 2) / 5 + d - 1
  let doe := yoe * 365 + yoe / 4 - yoe / 100 + doy
  era * 146097 + doe - 719468

/-- The Gregorian date of a day. -/
def civilOf (z : Nat) : Nat × Nat × Nat :=
  let z := z + 719468
  let era := z / 146097
  let doe := z - era * 146097
  let yoe := (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365
  let doy := doe - (365 * yoe + yoe / 4 - yoe / 100)
  let mp := (5 * doy + 2) / 153
  let d := doy - (153 * mp + 2) / 5 + 1
  let m := if mp < 10 then mp + 3 else mp - 9
  (yoe + era * 400 + (if m ≤ 2 then 1 else 0), m, d)

/-- The case that motivated the contract: Friday 2025-10-10, 17:45, before Columbus Day. -/
example :
    let c : Calendar := { secClosed := [civil 2025 10 13], nyseClosed := [] }
    let acc := wall (civil 2025 10 10) 17 45
    secFilingDay c acc = civil 2025 10 14 ∧ decisionAt c (civil 2025 10 10) = wall (civil 2025 10 13) 6 0 ∧
      acceptanceConsumer c (civil 2025 10 10) ⟨acc, civil 2025 10 14, wall (civil 2025 10 14) 6 0⟩ = true := by
  decide

/-! ## 6. Exporting the cases -/

/-- The earliest session whose decision a row public at `pub` may feed, searched from ten days before. -/
def firstUsable (c : Calendar) (pub : Nat) : Nat :=
  firstFrom (fun T => c.nyseOpen T && decide (pub ≤ decisionAt c T)) (dayOf pub - 10) 40

def pad2 (n : Nat) : String := if n < 10 then "0" ++ toString n else toString n

def dateText (d : Nat) : String :=
  let (y, m, dd) := civilOf d
  toString y ++ "-" ++ pad2 m ++ "-" ++ pad2 dd

def instText (t : Nat) : String :=
  dateText (dayOf t) ++ "T" ++ pad2 (minuteOf t / 60) ++ ":" ++ pad2 (minuteOf t % 60)

def parseDate (s : String) : Option Nat :=
  match s.splitOn "-" with
  | [y, m, d] => do
    let (y, m, d) := (← y.toNat?, ← m.toNat?, ← d.toNat?)
    if 1970 ≤ y ∧ 1 ≤ m ∧ m ≤ 12 ∧ 1 ≤ d ∧ d ≤ 31 ∧ civilOf (civil y m d) = (y, m, d) then
      pure (civil y m d)
    else none
  | _ => none

/-- Acceptance minutes of every exported day: 06:00, 12:00, 17:29, 17:30, 17:31, 18:15, 21:59, 23:59. -/
def caseMinutes : List Nat := [360, 720, 1049, 1050, 1051, 1095, 1319, 1439]

def quote (s : String) : String := "\"" ++ s ++ "\""

def jsonList (items : List String) : String := "[" ++ ",".intercalate items ++ "]"

/-- One case, or an error when the exporter's own search disagrees with the contract. -/
def caseJson (c : Calendar) (acc : Nat) : Except String String := do
  let fd := secFilingDay c acc
  let pub := secPublic fd acc
  let T := firstUsable c pub
  -- `firstUsable` searches a bounded window: check its answer against the contract instead of trusting it.
  unless c.nyseOpen T && decide (pub ≤ decisionAt c T) do
    throw s!"no usable session found for {instText acc}"
  let before := (List.range 10).filterMap fun k =>
    let S := T - 1 - k
    if S < T ∧ c.nyseOpen S then some S else none
  if let some S := before.head? then
    if decide (pub ≤ decisionAt c S) then throw s!"session {dateText S} also reads {instText acc}"
  pure ("{\"accepted_at\":" ++ quote (instText acc) ++ ",\"filing_date\":" ++ quote (dateText fd)
    ++ ",\"public_at\":" ++ quote (instText pub) ++ ",\"first_usable_session\":" ++ quote (dateText T) ++ "}")

/-- Reads `calendar.txt`: `nyse <date>` or `sec <date>` per line, `#` starts a comment. -/
def readCalendar (lines : Array String) : Except String Calendar := do
  let mut sec : List Nat := []
  let mut nyse : List Nat := []
  for line in lines do
    let body := (line.splitOn "#").headD ""
    match (body.splitOn " ").filter (· ≠ "") with
    | [] => pure ()
    | ["sec", text] =>
      let some d := parseDate text | throw s!"bad date: {line}"
      if weekend d then throw s!"weekend closure: {line}"
      sec := d :: sec
    | ["nyse", text] =>
      let some d := parseDate text | throw s!"bad date: {line}"
      if weekend d then throw s!"weekend closure: {line}"
      nyse := d :: nyse
    | _ => throw s!"bad line: {line}"
  pure { secClosed := sec.reverse, nyseClosed := nyse.reverse }

def exportCases (lines : Array String) (startText endText : String) : Except String String := do
  let cal ← readCalendar lines
  let some start := parseDate startText | throw s!"bad start: {startText}"
  let some stop := parseDate endText | throw s!"bad end: {endText}"
  unless start ≤ stop do throw "start after end"
  let days := (List.range (stop + 1 - start)).map (· + start)
  -- Sessions reach two weeks before and after the range, so every case's sessions are listed.
  let sessionDays := ((List.range (stop + 29 - start)).map (· + (start - 14))).filter cal.nyseOpen
  let inRange (xs : List Nat) := (xs.filter fun d => start ≤ d ∧ d ≤ stop).map (quote ∘ dateText)
  let cases ← days.flatMap (fun d => caseMinutes.map (wall d 0 ·)) |>.mapM (caseJson cal)
  pure ("{\"contract\":\"research-clock-v1\",\"start\":" ++ quote startText ++ ",\"end\":" ++ quote endText
    ++ ",\n\"nyse_closures\":" ++ jsonList (inRange cal.nyseClosed)
    ++ ",\n\"sec_closures\":" ++ jsonList (inRange cal.secClosed)
    ++ ",\n\"nyse_sessions\":" ++ jsonList (sessionDays.map (quote ∘ dateText))
    ++ ",\n\"cases\":[\n" ++ ",\n".intercalate cases ++ "\n]}\n")

end ResearchClock

/-- `lean --run ResearchClock.lean <out.json> <calendar.txt> <first day> <last day>` -/
def main (args : List String) : IO UInt32 := do
  let [outPath, calendarPath, startText, endText] := args
    | IO.eprintln "usage: ResearchClock.lean <out.json> <calendar.txt> <first day> <last day>"; return 2
  match ResearchClock.exportCases (← IO.FS.lines calendarPath) startText endText with
  | Except.error message => IO.eprintln s!"research-clock-v1: {message}"; return 1
  | Except.ok body => IO.FS.writeFile outPath body; return 0
