/-!
# The gate: the Router's declared budget against model-budget-v1's account premise

`ModelBudget.lean`'s `bill_within_budget` needs every caller's declared bound (`cap + inflight × per_call`) to add up
to at most the owner's total. The declaration is the Router's `budget.json`, the one place a cap changes; on every
check `budget_gate.py` turns it into `Contracts.BudgetFacts` (`budget_facts.py`), appends it here, and appends
`budget_holds`: no finding below. A raised cap that breaks the total, a caller with no in-flight room, or a yield level
the provider stop makes moot fails the check the moment it lands. Amounts are micro-dollars. Core library only.
-/
namespace Contracts.BudgetGate

/-- One budget.json caller: its cap, in-flight limit, per-call bound and, if any, the account's Anthropic
estimate at which it yields to the others. -/
structure Caller where
  name : String
  cap : Nat
  inflight : Nat
  perCall : Nat
  yieldAnthropic : Option Nat
  deriving Repr

/-- One provider's stop. -/
structure Stop where
  provider : String
  amount : Nat
  deriving Repr

def Caller.bound (c : Caller) : Nat := c.cap + c.inflight * c.perCall

def sumBounds : List Caller → Nat
  | [] => 0
  | c :: cs => c.bound + sumBounds cs

structure Finding where
  rule : String
  text : String

def anthropicStop (stops : List Stop) : Option Nat := (stops.find? (·.provider == "anthropic")).map (·.amount)

def callerFindings (stops : List Stop) (c : Caller) : List Finding :=
  (if c.cap = 0 then [{ rule := "budget.cap", text := s!"{c.name}: a cap of nothing never admits a call" }] else []) ++
  (if c.inflight = 0 then
    [{ rule := "budget.inflight", text := s!"{c.name}: an in-flight limit of 0 never admits an ordinary call" }]
  else []) ++
  (match c.yieldAnthropic, anthropicStop stops with
    | some y, some s =>
      if y < s then [] else
        [{ rule := "budget.yield", text := s!"{c.name}: yields at {y}, at or above the Anthropic stop {s}, so never" }]
    | some _, none => [{ rule := "budget.yield", text := s!"{c.name}: yields on Anthropic, which has no stop" }]
    | none, _ => [])

def findings (total : Nat) (stops : List Stop) (callers : List Caller) : List Finding :=
  (if sumBounds callers ≤ total then [] else
    [{ rule := "budget.total",
       text := s!"the callers' bounds (cap + inflight × per_call) add up to {sumBounds callers}, " ++
         s!"above the total {total}" }]) ++
  (stops.filterMap fun s =>
    if s.amount = 0 ∨ total < s.amount then
      some { rule := "budget.stop", text := s!"{s.provider}: a stop of {s.amount} is not within (0, {total}]" }
    else none) ++
  callers.flatMap (callerFindings stops)

def gate (total : Nat) (stops : List Stop) (callers : List Caller) : Bool := (findings total stops callers).isEmpty

/-- A passing gate is `bill_within_budget`'s `hfit`: the declared bounds add up to at most the total. -/
theorem gate_fits (total : Nat) (stops : List Stop) (callers : List Caller) (h : gate total stops callers = true) :
    sumBounds callers ≤ total := by
  unfold gate findings at h
  by_cases hs : sumBounds callers ≤ total
  · exact hs
  · simp [hs] at h

/-- One whole budget: the base declaration, or a cycle (named by the date it starts on) that sets its own total, stops,
caps or yield levels for that cycle alone. Each is held to its own total. -/
structure Config where
  label : String
  total : Nat
  stops : List Stop
  callers : List Caller

def gateAll (configs : List Config) : Bool := configs.all fun c => gate c.total c.stops c.callers

/-- A passing `gateAll` is `hfit` for every budget it holds: the base one and each cycle's own. -/
theorem gateAll_fits (configs : List Config) (h : gateAll configs = true) :
    ∀ c ∈ configs, sumBounds c.callers ≤ c.total := by
  intro c hc
  unfold gateAll at h
  exact gate_fits c.total c.stops c.callers (List.all_eq_true.mp h c hc)

/-- The findings in plain words, before the gate's theorem says the same: 0 when there are none. -/
def report (configs : List Config) : IO UInt32 := do
  let found := configs.flatMap fun c => (findings c.total c.stops c.callers).map (c.label, ·)
  for (label, f) in found do IO.println s!"{label}: {f.rule}: {f.text}"
  return if found.isEmpty then 0 else 1

end Contracts.BudgetGate
