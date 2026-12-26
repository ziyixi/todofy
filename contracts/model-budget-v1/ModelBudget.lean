/-!
# model-budget: when the Model Router may start a call

The owner's budget for every model call is one total per budget cycle, a month long, from the day the provider's credit
is refilled. The Router answers "may this caller start a call now?" before each call. This file states that answer's
contract and proves what it buys:

1. **The interface.** An ordinary call starts only while the caller's recorded spend in the cycle is below its cap and
   fewer than its in-flight limit of its ordinary calls are running (`AdmitOk`; `admitRule`). A reserved call (a
   batch, priced at its most before it is sent) starts only while spend plus its reservation stays below the cap
   (`ReserveOk`; `reserveRule`); its reservation counts as spend until it settles, so it takes no in-flight slot.
   `main` writes both answers out as cases, and the Router's admission test must give the same answer on each.
2. **One caller's bound** (`cycle_bound`): whatever order calls start and finish in, a caller whose admission keeps
   the contract, whose ordinary calls each cost at most `M` and whose reserved calls settle at or below their
   reservation ends the cycle at or below `cap + k × M`.
3. **The account** (`bill_within_budget`): when every caller keeps its contract, the declared bounds add up to at most
   the total, and the bill is at most the Router's own estimate (an external fact, checked against the invoice), the
   bill is at most the total.

`Gate.lean` checks the declarations (model-router/budget.json: total, caps, in-flight limits, per-call bounds) on
every check. Amounts are in micro-dollars, as the Router keeps them. Core library only.
-/
namespace Contracts.Budget

/-! ## 1. The interface -/

/-- One caller's cycle so far, as admission sees it: its recorded estimated spend (settled calls plus the
reservations still running), the part of it that is reservations, and its ordinary calls running now. -/
structure Ledger where
  spent : Nat
  reserved : Nat
  inflight : Nat
  deriving Repr, DecidableEq

/-- An admission rule for ordinary calls: given the ledger, may one start? The Router's code may look like anything. -/
abbrev Admit := Ledger → Bool

/-- An admission rule for reserved calls: given the ledger and the reservation, may it start? -/
abbrev Reserve := Ledger → Nat → Bool

/-- The contract for ordinary calls: one starts only while spend is below `cap` and fewer than `k` run. -/
def AdmitOk (cap k : Nat) (admit : Admit) : Prop :=
  ∀ l, admit l = true → l.spent < cap ∧ l.inflight < k

/-- The contract for reserved calls: one starts only while spend plus its reservation stays below `cap`. -/
def ReserveOk (cap : Nat) (reserve : Reserve) : Prop :=
  ∀ l r, reserve l r = true → l.spent + r < cap

/-- The Router's rules, as the exported cases state them. -/
def admitRule (cap k : Nat) : Admit := fun l => decide (l.spent < cap) && decide (l.inflight < k)

def reserveRule (cap : Nat) : Reserve := fun l r => decide (l.spent + r < cap)

theorem admitRule_ok (cap k : Nat) : AdmitOk cap k (admitRule cap k) := by
  intro l h
  simpa [admitRule] using h

theorem reserveRule_ok (cap : Nat) : ReserveOk cap (reserveRule cap) := by
  intro l r h
  simpa [reserveRule] using h

/-- What happens to the ledger: an ordinary call starts (if admitted) or finishes and records its estimated cost; a
reserved call starts (if admitted) with its reservation recorded, or settles, its cost replacing the reservation. -/
inductive Event where
  | start
  | finish (cost : Nat)
  | reserve (amount : Nat)
  | settle (amount cost : Nat)
  deriving Repr

def step (admit : Admit) (reserve : Reserve) (l : Ledger) : Event → Ledger
  | .start => if admit l = true then { l with inflight := l.inflight + 1 } else l
  | .finish c => if l.inflight = 0 then l else { l with spent := l.spent + c, inflight := l.inflight - 1 }
  | .reserve r => if reserve l r = true then { l with spent := l.spent + r, reserved := l.reserved + r } else l
  | .settle r c => if r ≤ l.reserved then { l with spent := l.spent - r + c, reserved := l.reserved - r } else l

/-- A cycle from zero, events in order. -/
def run (admit : Admit) (reserve : Reserve) (evs : List Event) : Ledger :=
  evs.foldl (step admit reserve) ⟨0, 0, 0⟩

/-- Every ordinary call's estimated cost is at most `M`, and every reserved call settles at or below its reservation
(the Router prices a batch at its most; both are premises the Router checks as calls settle). -/
def CallsBounded (M : Nat) (evs : List Event) : Prop :=
  (∀ c, Event.finish c ∈ evs → c ≤ M) ∧ (∀ r c, Event.settle r c ∈ evs → c ≤ r)

/-! ## 2. One caller: a bound for every order of calls -/

/-- The invariant: reservations are part of spend, at most `k` ordinary calls run, and spend plus what the running
ordinary calls can still add is at most `cap + k × M`. -/
def Inv (cap k M : Nat) (l : Ledger) : Prop :=
  l.reserved ≤ l.spent ∧ l.inflight ≤ k ∧ l.spent + l.inflight * M ≤ cap + k * M

theorem inv_step (cap k M : Nat) (admit : Admit) (reserve : Reserve) (h : AdmitOk cap k admit)
    (hr : ReserveOk cap reserve) (l : Ledger) (e : Event) (hcost : ∀ c, e = .finish c → c ≤ M)
    (hset : ∀ r c, e = .settle r c → c ≤ r) (hl : Inv cap k M l) : Inv cap k M (step admit reserve l e) := by
  obtain ⟨hres, hk, hb⟩ := hl
  cases e with
  | start =>
    simp only [step]
    split
    · rename_i ha
      obtain ⟨hs, hi⟩ := h l ha
      refine ⟨by simp; omega, by simp; omega, ?_⟩
      show l.spent + (l.inflight + 1) * M ≤ cap + k * M
      have : (l.inflight + 1) * M ≤ k * M := Nat.mul_le_mul_right M (by omega)
      omega
    · exact ⟨hres, hk, hb⟩
  | finish c =>
    have hc := hcost c rfl
    simp only [step]
    split
    · exact ⟨hres, hk, hb⟩
    · rename_i h0
      obtain ⟨n, hn⟩ : ∃ n, l.inflight = n + 1 := ⟨l.inflight - 1, by omega⟩
      refine ⟨by simp; omega, by simp; omega, ?_⟩
      show l.spent + c + (l.inflight - 1) * M ≤ cap + k * M
      rw [hn] at hb ⊢
      rw [Nat.succ_mul] at hb
      simp only [Nat.add_sub_cancel]
      omega
  | reserve r =>
    simp only [step]
    split
    · rename_i ha
      have hs := hr l r ha
      refine ⟨by simp; omega, by simp; omega, ?_⟩
      show l.spent + r + l.inflight * M ≤ cap + k * M
      have : l.inflight * M ≤ k * M := Nat.mul_le_mul_right M hk
      omega
    · exact ⟨hres, hk, hb⟩
  | settle r c =>
    have hc := hset r c rfl
    simp only [step]
    split
    · rename_i hle
      refine ⟨by simp; omega, by simp; omega, ?_⟩
      show l.spent - r + c + l.inflight * M ≤ cap + k * M
      omega
    · exact ⟨hres, hk, hb⟩

theorem inv_run (cap k M : Nat) (admit : Admit) (reserve : Reserve) (h : AdmitOk cap k admit)
    (hr : ReserveOk cap reserve) :
    ∀ (evs : List Event) (l : Ledger), CallsBounded M evs → Inv cap k M l →
      Inv cap k M (evs.foldl (step admit reserve) l) := by
  intro evs
  induction evs with
  | nil => intro l _ hl; exact hl
  | cons e evs ih =>
    intro l hb hl
    simp only [List.foldl]
    apply ih
    · exact ⟨fun c hc => hb.1 c (List.mem_cons_of_mem _ hc), fun r c hc => hb.2 r c (List.mem_cons_of_mem _ hc)⟩
    · apply inv_step cap k M admit reserve h hr l e _ _ hl
      · intro c hc; subst hc; exact hb.1 c (List.mem_cons_self ..)
      · intro r c hc; subst hc; exact hb.2 r c (List.mem_cons_self ..)

/-- However calls interleave, the cycle ends at or below `cap + k × M`. -/
theorem cycle_bound (cap k M : Nat) (admit : Admit) (reserve : Reserve) (h : AdmitOk cap k admit)
    (hr : ReserveOk cap reserve) (evs : List Event) (hb : CallsBounded M evs) :
    (run admit reserve evs).spent ≤ cap + k * M := by
  have := inv_run cap k M admit reserve h hr evs ⟨0, 0, 0⟩ hb ⟨Nat.le_refl _, Nat.zero_le _, by simp⟩
  have := this.2.2
  have : (run admit reserve evs).spent ≤ (run admit reserve evs).spent + (run admit reserve evs).inflight * M :=
    Nat.le_add_right _ _
  unfold run at *
  omega

/-- Why the in-flight limit: a rule that checks spend only lets a burst of ordinary calls overshoot any bound. -/
def noInflightCap (cap : Nat) : Admit := fun l => decide (l.spent < cap)

theorem no_inflight_cap_overshoots :
    (run (noInflightCap 10) (reserveRule 10)
      (List.replicate 20 .start ++ List.replicate 20 (.finish 1))).spent = 20 := by
  decide

/-- Why a reservation is checked whole: a rule that checks spend alone lets one large batch overshoot the cap. -/
def reserveSpentOnly (cap : Nat) : Reserve := fun l _ => decide (l.spent < cap)

theorem spent_only_reserve_overshoots : (run (admitRule 10 1) (reserveSpentOnly 10) [.reserve 1000]).spent = 1000 := by
  decide

/-! ## 3. The account -/

/-- What one caller declares: its cap, its in-flight limit and its per-call bound. -/
structure Declared where
  name : String
  cap : Nat
  inflight : Nat
  perCall : Nat
  deriving Repr, DecidableEq

def Declared.bound (d : Declared) : Nat := d.cap + d.inflight * d.perCall

def sumBy (f : Declared → Nat) : List Declared → Nat
  | [] => 0
  | d :: ds => f d + sumBy f ds

theorem sumBy_le (f g : Declared → Nat) :
    ∀ ds : List Declared, (∀ d ∈ ds, f d ≤ g d) → sumBy f ds ≤ sumBy g ds := by
  intro ds
  induction ds with
  | nil => intro _; simp [sumBy]
  | cons d ds ih =>
    intro h
    simp only [sumBy]
    have := h d (List.mem_cons_self ..)
    have := ih (fun x hx => h x (List.mem_cons_of_mem _ hx))
    omega

/-- The account's guarantee: each caller's spend is within its declared bound (`cycle_bound`), the bounds add up to
at most the total, and the bill is at most the estimates' sum (external), so the bill is at most the total. -/
theorem bill_within_budget (ds : List Declared) (spent : Declared → Nat) (total bill : Nat)
    (hcaller : ∀ d ∈ ds, spent d ≤ d.bound) (hfit : sumBy Declared.bound ds ≤ total)
    (hbill : bill ≤ sumBy spent ds) : bill ≤ total := by
  have := sumBy_le spent Declared.bound ds hcaller
  omega

/-! ## 4. The cases -/

namespace Cases

/-- One admission question: an ordinary call (`reservation = none`) or a reserved one. -/
structure Case where
  cap : Nat
  k : Nat
  spent : Nat
  inflight : Nat
  reservation : Option Nat

def answer (c : Case) : Bool :=
  match c.reservation with
  | none => admitRule c.cap c.k ⟨c.spent, 0, c.inflight⟩
  | some r => reserveRule c.cap ⟨c.spent, 0, c.inflight⟩ r

/-- Values around `x`: below, at and above it, never negative. -/
def around (x : Nat) : List Nat := [0, x - 1, x, x + 1].eraseDups

/-- Caps of nothing, one dollar and thirty dollars (micro-dollars); in-flight limits of one and twelve; spend and
in-flight counts below, at and above each; and reservations that leave room, exactly fill the cap and pass it. -/
def cases : List Case := Id.run do
  let mut out := #[]
  for cap in [0, 1000000, 30000000] do
    for k in [1, 12] do
      for spent in around cap do
        for inflight in around k do
          out := out.push { cap, k, spent, inflight, reservation := none }
    for spent in around cap do
      for r in ([0, 1, 250000, cap - spent - 1, cap - spent, cap - spent + 1].eraseDups) do
        for inflight in [0, 12] do
          out := out.push { cap, k := 1, spent, inflight, reservation := some r }
  return out.toList

/-- Rules the cases must tell apart from the contract's: each must answer some case differently, or the exporter
refuses to write them (a Router written like one of these would pass a weaker set). -/
def mutants : List (String × (Case → Bool)) :=
  [("spend at the cap admits", fun c => match c.reservation with
      | none => decide (c.spent ≤ c.cap) && decide (c.inflight < c.k)
      | some r => decide (c.spent + r < c.cap)),
   ("no in-flight limit", fun c => match c.reservation with
      | none => decide (c.spent < c.cap)
      | some r => decide (c.spent + r < c.cap)),
   ("in-flight at the limit admits", fun c => match c.reservation with
      | none => decide (c.spent < c.cap) && decide (c.inflight ≤ c.k)
      | some r => decide (c.spent + r < c.cap)),
   ("no spend check", fun c => match c.reservation with
      | none => decide (c.inflight < c.k)
      | some r => decide (c.spent + r < c.cap)),
   ("reservation ignored", fun c => match c.reservation with
      | none => admitRule c.cap c.k ⟨c.spent, 0, c.inflight⟩
      | some _ => decide (c.spent < c.cap)),
   ("reservation may fill the cap", fun c => match c.reservation with
      | none => admitRule c.cap c.k ⟨c.spent, 0, c.inflight⟩
      | some r => decide (c.spent + r ≤ c.cap)),
   ("reserved calls take an in-flight slot", fun c => match c.reservation with
      | none => admitRule c.cap c.k ⟨c.spent, 0, c.inflight⟩
      | some r => decide (c.spent + r < c.cap) && decide (c.inflight < c.k))]

def missed : List String :=
  mutants.filterMap fun (name, rule) => if cases.all (fun c => rule c == answer c) then some name else none

def caseJson (c : Case) : String :=
  let common := s!"\"cap\":{c.cap},\"inflight_limit\":{c.k},\"spent\":{c.spent},\"inflight\":{c.inflight}"
  let shape := match c.reservation with
    | none => "\"kind\":\"call\"," ++ common
    | some r => "\"kind\":\"reserved\"," ++ common ++ s!",\"reservation\":{r}"
  "{" ++ shape ++ s!",\"admit\":{if answer c then "true" else "false"}" ++ "}"

/-- One operation in a multi-step ledger trace: ordinary calls (`start`, `finish`, `abort`) and reserved batches
(`reserve`, `settle`). `abort` models an ordinary call that failed without charge (`.finish 0`). -/
inductive TraceOp where
  | start
  | finish (cost : Nat)
  | abort
  | reserve (amount : Nat)
  | settle (amount cost : Nat)
  deriving Repr

structure StepOutcome where
  admit : Bool
  ledger : Ledger
  deriving Repr, DecidableEq

/-- Exact ledger transition under the contract's `admitRule` and `reserveRule`. -/
def traceStep (cap k : Nat) (l : Ledger) : TraceOp → StepOutcome
  | .start =>
    let ok := admitRule cap k l
    { admit := ok, ledger := if ok then { l with inflight := l.inflight + 1 } else l }
  | .finish c =>
    { admit := true, ledger := step (admitRule cap k) (reserveRule cap) l (.finish c) }
  | .abort =>
    { admit := true, ledger := step (admitRule cap k) (reserveRule cap) l (.finish 0) }
  | .reserve r =>
    let ok := reserveRule cap l r
    { admit := ok, ledger := if ok then { l with spent := l.spent + r, reserved := l.reserved + r } else l }
  | .settle r c =>
    { admit := true, ledger := step (admitRule cap k) (reserveRule cap) l (.settle r c) }

structure Trace where
  id : Nat
  cap : Nat
  k : Nat
  perCall : Nat
  ordinaryOnly : Bool
  ops : List TraceOp

/-- Deterministic PRNG step (31-bit LCG). -/
def nextRand (seed : Nat) : Nat :=
  (seed * 1103515245 + 12345) % 2147483648

/-- Generate one realizable multi-step trace where every `finish`/`abort` corresponds to an active ordinary call
and every `settle` corresponds to an active reservation with `cost ≤ amount` and `finish cost ≤ perCall`. -/
def genTrace (id cap k perCall : Nat) (ordinaryOnly : Bool) (steps seed0 : Nat) : Trace := Id.run do
  let mut seed := seed0
  let mut l : Ledger := ⟨0, 0, 0⟩
  let mut batches : List Nat := []
  let mut ops : Array TraceOp := #[]
  for _ in List.range steps do
    seed := nextRand seed
    let pick := seed % 100
    seed := nextRand seed
    let val := seed
    let op : TraceOp :=
      if ordinaryOnly then
        if l.inflight == 0 || pick < 50 then
          .start
        else if pick < 70 then
          .abort
        else
          let cost := if perCall == 0 then 0 else
            match val % 4 with
            | 0 => 0
            | 1 => perCall
            | 2 => perCall / 2
            | _ => (val % perCall) + 1
          .finish cost
      else if pick < 28 then
        .start
      else if pick < 45 && l.inflight > 0 then
        let cost := if perCall == 0 then 0 else
          match val % 4 with
          | 0 => 0
          | 1 => perCall
          | 2 => perCall / 2
          | _ => (val % perCall) + 1
        .finish cost
      else if pick < 55 && l.inflight > 0 then
        .abort
      else if pick < 78 then
        let amount :=
          match val % 5 with
          | 0 => 1
          | 1 => cap / 4 + 1
          | 2 => cap - l.spent
          | 3 => (cap - l.spent) / 2 + 1
          | _ => (val % (perCall + 1)) + 1
        .reserve amount
      else
        match batches with
        | r :: _ =>
          let cost :=
            match val % 4 with
            | 0 => 0
            | 1 => r
            | 2 => r / 2
            | _ => val % (r + 1)
          .settle r cost
        | [] => .start
    let outcome := traceStep cap k l op
    match op with
    | .reserve r =>
      if outcome.admit then batches := batches ++ [r]
    | .settle _ _ =>
      batches := batches.tailD []
    | _ => pure ()
    l := outcome.ledger
    ops := ops.push op
  return { id, cap, k, perCall, ordinaryOnly, ops := ops.toList }

/-- 150 deterministic multi-step traces across 6 budget regimes (30 ordinary-only, 120 interleaved with batches). -/
def traces : List Trace := Id.run do
  let regimes : Array (Nat × Nat × Nat) := #[
    (1000000, 1, 250000),
    (1000000, 3, 250000),
    (2000000, 2, 500000),
    (3000000, 4, 400000),
    (500000, 2, 200000),
    (0, 1, 100000)
  ]
  let mut out : Array Trace := #[]
  for idx in List.range 150 do
    let (cap, k, perCall) := regimes[idx % regimes.size]!
    let ordinaryOnly := idx < 30
    let steps := 12 + (idx % 9)
    out := out.push (genTrace idx cap k perCall ordinaryOnly steps (idx * 7919 + 424242))
  return out.toList

def evalTrace (stepFn : Nat → Nat → Ledger → TraceOp → StepOutcome) (t : Trace) : List StepOutcome :=
  (t.ops.foldl (fun (acc : Ledger × Array StepOutcome) op =>
    let res := stepFn t.cap t.k acc.1 op
    (res.ledger, acc.2.push res)) (⟨0, 0, 0⟩, #[])).2.toList

/-- Broken multi-step ledger implementations that the exported traces must distinguish from the contract. -/
def traceMutants : List (String × (Nat → Nat → Ledger → TraceOp → StepOutcome)) :=
  [("finish does not release inflight", fun cap k l op => match op with
      | .finish c => { admit := true, ledger := if l.inflight = 0 then l else { l with spent := l.spent + c } }
      | _ => traceStep cap k l op),
   ("abort leaks inflight slot", fun cap k l op => match op with
      | .abort => { admit := true, ledger := l }
      | _ => traceStep cap k l op),
   ("reserve does not add to spent", fun cap k l op => match op with
      | .reserve r =>
        let ok := reserveRule cap l r
        { admit := ok, ledger := if ok then { l with reserved := l.reserved + r } else l }
      | _ => traceStep cap k l op),
   ("settle double-counts reservation and cost", fun cap k l op => match op with
      | .settle r c =>
        { admit := true, ledger := if r ≤ l.reserved then { l with spent := l.spent + c, reserved := l.reserved - r } else l }
      | _ => traceStep cap k l op),
   ("settle drops settled cost", fun cap k l op => match op with
      | .settle r _ =>
        { admit := true, ledger := if r ≤ l.reserved then { l with spent := l.spent - r, reserved := l.reserved - r } else l }
      | _ => traceStep cap k l op),
   ("reserve consumes inflight slot", fun cap k l op => match op with
      | .reserve r =>
        let ok := reserveRule cap l r
        { admit := ok, ledger := if ok then { l with spent := l.spent + r, reserved := l.reserved + r, inflight := l.inflight + 1 } else l }
      | _ => traceStep cap k l op),
   ("start does not increment inflight", fun cap k l op => match op with
      | .start => { admit := admitRule cap k l, ledger := l }
      | _ => traceStep cap k l op)]

def missedTraces : List String :=
  traceMutants.filterMap fun (name, fn) =>
    if traces.all (fun t => evalTrace fn t == evalTrace traceStep t) then some name else none

def boundViolations : List Nat :=
  traces.filterMap fun t =>
    let final := (evalTrace traceStep t).getLastD { admit := true, ledger := ⟨0, 0, 0⟩ }
    if final.ledger.spent ≤ t.cap + t.k * t.perCall then none else some t.id

def traceStepJson (op : TraceOp) (out : StepOutcome) : String :=
  let opFields := match op with
    | .start => "\"op\":\"start\""
    | .finish c => s!"\"op\":\"finish\",\"cost\":{c}"
    | .abort => "\"op\":\"abort\""
    | .reserve r => s!"\"op\":\"reserve\",\"amount\":{r}"
    | .settle r c => s!"\"op\":\"settle\",\"amount\":{r},\"cost\":{c}"
  "{" ++ opFields ++
    s!",\"admit\":{if out.admit then "true" else "false"}" ++
    s!",\"spent\":{out.ledger.spent},\"reserved\":{out.ledger.reserved},\"inflight\":{out.ledger.inflight}" ++ "}"

def traceJson (t : Trace) : String :=
  let outs := evalTrace traceStep t
  let steps := (t.ops.zip outs).map fun (op, out) => traceStepJson op out
  let finalSpent := (outs.getLastD { admit := true, ledger := ⟨0, 0, 0⟩ }).ledger.spent
  "{" ++ s!"\"id\":{t.id},\"cap\":{t.cap},\"inflight_limit\":{t.k},\"per_call\":{t.perCall}," ++
    s!"\"ordinary_only\":{if t.ordinaryOnly then "true" else "false"}," ++
    s!"\"bound\":{t.cap + t.k * t.perCall},\"final_spent\":{finalSpent}," ++
    "\"steps\":[" ++ ",".intercalate steps ++ "]}"

def json : String :=
  "{\"contract\":\"model-budget-v1\",\"unit\":\"microusd\",\"cases\":[\n" ++
    ",\n".intercalate (cases.map caseJson) ++ "\n],\"traces\":[\n" ++
    ",\n".intercalate (traces.map traceJson) ++ "\n]}\n"

end Cases

end Contracts.Budget

/-- `lean --run ModelBudget.lean OUT`: writes the admission cases and multi-step ledger traces, once every planted
wrong rule and broken ledger mutant fails at least one. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: ModelBudget.lean <out.json>"; return 2
  let missed := Contracts.Budget.Cases.missed
  if !missed.isEmpty then
    IO.eprintln s!"the cases do not catch: {", ".intercalate missed}"
    return 1
  let missedTraces := Contracts.Budget.Cases.missedTraces
  if !missedTraces.isEmpty then
    IO.eprintln s!"the traces do not catch: {", ".intercalate missedTraces}"
    return 1
  let bad := Contracts.Budget.Cases.boundViolations
  if !bad.isEmpty then
    IO.eprintln s!"traces exceeded cycle_bound: {bad}"
    return 1
  IO.FS.writeFile out Contracts.Budget.Cases.json
  return 0
