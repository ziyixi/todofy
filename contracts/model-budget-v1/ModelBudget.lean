/-!
# model-budget: when the Model Router may start a call

The owner's budget for every model call is one monthly total. The Router answers "may this caller start a call
now?" before each call. This file states that answer's contract and proves what it buys:

1. **The interface** (`AdmitOk`): a call starts only while the caller's recorded spend is below its monthly cap and
   fewer than its in-flight limit are running. `admitRule` is that answer; `Export.lean` writes it out as cases, and
   the Router's admission test must give the same answer on each.
2. **One caller's bound** (`month_bound`): whatever order calls start and finish in, a caller whose admission keeps
   the contract and whose calls each cost at most `M` ends the month at or below `cap + k × M`.
3. **The account** (`bill_within_budget`): when every caller keeps its contract, the declared bounds add up to at most
   the total, and the bill is at most the Router's own estimate (an external fact, checked against the invoice), the
   bill is at most the total.

`Platform.lean` checks the declarations (total, caps, in-flight limits, per-call bounds) against generated facts.
Amounts are in micro-dollars, as the Router keeps them. Core library only.
-/
namespace Contracts.Budget

/-! ## 1. The interface -/

/-- One caller's month so far: its recorded estimated spend and the calls running now. -/
structure Ledger where
  spent : Nat
  inflight : Nat
  deriving Repr, DecidableEq

/-- An admission rule: given the ledger, may a new call start? The Router's code may look like anything. -/
abbrev Admit := Ledger → Bool

/-- The contract: a call starts only while spend is below `cap` and fewer than `k` calls run. -/
def AdmitOk (cap k : Nat) (admit : Admit) : Prop :=
  ∀ l, admit l = true → l.spent < cap ∧ l.inflight < k

/-- The Router's rule, as the exported cases state it. -/
def admitRule (cap k : Nat) : Admit := fun l => decide (l.spent < cap) && decide (l.inflight < k)

theorem admitRule_ok (cap k : Nat) : AdmitOk cap k (admitRule cap k) := by
  intro l h
  simpa [admitRule] using h

/-- What happens to the ledger: a call starts (if admitted), or one finishes and its estimated cost is recorded. -/
inductive Event where
  | start
  | finish (cost : Nat)
  deriving Repr

def step (admit : Admit) (l : Ledger) : Event → Ledger
  | .start => if admit l = true then { l with inflight := l.inflight + 1 } else l
  | .finish c => if l.inflight = 0 then l else { spent := l.spent + c, inflight := l.inflight - 1 }

/-- A month from zero, events in order. -/
def run (admit : Admit) (evs : List Event) : Ledger := evs.foldl (step admit) ⟨0, 0⟩

/-- Every call's estimated cost is at most `M` (the Router bounds input and output, so `M` exists). -/
def CallsBounded (M : Nat) (evs : List Event) : Prop := ∀ c, Event.finish c ∈ evs → c ≤ M

/-! ## 2. One caller: a monthly bound for every order of calls -/

/-- The invariant: at most `k` running, and spend plus what the running calls can still add is at most `cap + k × M`. -/
def Inv (cap k M : Nat) (l : Ledger) : Prop := l.inflight ≤ k ∧ l.spent + l.inflight * M ≤ cap + k * M

theorem inv_step (cap k M : Nat) (admit : Admit) (h : AdmitOk cap k admit) (l : Ledger) (e : Event)
    (hcost : ∀ c, e = .finish c → c ≤ M) (hl : Inv cap k M l) : Inv cap k M (step admit l e) := by
  cases e with
  | start =>
    simp only [step]
    split
    · rename_i ha
      obtain ⟨hs, hi⟩ := h l ha
      refine ⟨by simp; omega, ?_⟩
      show l.spent + (l.inflight + 1) * M ≤ cap + k * M
      have : (l.inflight + 1) * M ≤ k * M := Nat.mul_le_mul_right M (by omega)
      omega
    · exact hl
  | finish c =>
    have hc := hcost c rfl
    simp only [step]
    split
    · exact hl
    · rename_i h0
      obtain ⟨hk, hb⟩ := hl
      obtain ⟨n, hn⟩ : ∃ n, l.inflight = n + 1 := ⟨l.inflight - 1, by omega⟩
      refine ⟨by simp; omega, ?_⟩
      show l.spent + c + (l.inflight - 1) * M ≤ cap + k * M
      rw [hn] at hb ⊢
      rw [Nat.succ_mul] at hb
      simp only [Nat.add_sub_cancel]
      omega

theorem inv_run (cap k M : Nat) (admit : Admit) (h : AdmitOk cap k admit) :
    ∀ (evs : List Event) (l : Ledger), CallsBounded M evs → Inv cap k M l →
      Inv cap k M (evs.foldl (step admit) l) := by
  intro evs
  induction evs with
  | nil => intro l _ hl; exact hl
  | cons e evs ih =>
    intro l hb hl
    simp only [List.foldl]
    apply ih
    · intro c hc; exact hb c (List.mem_cons_of_mem _ hc)
    · apply inv_step cap k M admit h l e _ hl
      intro c hc; subst hc; exact hb c (List.mem_cons_self ..)

/-- However calls interleave, the month ends at or below `cap + k × M`. -/
theorem month_bound (cap k M : Nat) (admit : Admit) (h : AdmitOk cap k admit) (evs : List Event)
    (hb : CallsBounded M evs) : (run admit evs).spent ≤ cap + k * M := by
  have := inv_run cap k M admit h evs ⟨0, 0⟩ hb ⟨Nat.zero_le _, by simp⟩
  have := this.2
  have : (run admit evs).spent ≤ (run admit evs).spent + (run admit evs).inflight * M := Nat.le_add_right _ _
  unfold run at *
  omega

/-- Why the in-flight limit: a rule that checks spend only lets a burst of calls overshoot any bound. -/
def noInflightCap (cap : Nat) : Admit := fun l => decide (l.spent < cap)

theorem no_inflight_cap_overshoots :
    (run (noInflightCap 10) (List.replicate 20 .start ++ List.replicate 20 (.finish 1))).spent = 20 := by
  decide

/-! ## 3. The account -/

/-- What one caller declares: its monthly cap, its in-flight limit and its per-call bound. -/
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

/-- The account's guarantee: each caller's spend is within its declared bound (`month_bound`), the bounds add up to
at most the total, and the bill is at most the estimates' sum (external), so the bill is at most the total. -/
theorem bill_within_budget (ds : List Declared) (spent : Declared → Nat) (total bill : Nat)
    (hcaller : ∀ d ∈ ds, spent d ≤ d.bound) (hfit : sumBy Declared.bound ds ≤ total)
    (hbill : bill ≤ sumBy spent ds) : bill ≤ total := by
  have := sumBy_le spent Declared.bound ds hcaller
  omega

/-! ## 4. The cases -/

namespace Cases

structure Case where
  cap : Nat
  k : Nat
  spent : Nat
  inflight : Nat

/-- Caps of nothing, one dollar and thirty dollars (micro-dollars); in-flight limits of one and twelve; spend and
in-flight counts below, at and above each. -/
def cases : List Case := Id.run do
  let mut out := #[]
  for cap in [0, 1000000, 30000000] do
    for k in [1, 12] do
      for spent in ([0, cap - 1, cap, cap + 1].eraseDups) do
        for inflight in ([0, k - 1, k, k + 1].eraseDups) do
          out := out.push { cap, k, spent, inflight }
  return out.toList

def caseJson (c : Case) : String :=
  let admit := admitRule c.cap c.k ⟨c.spent, c.inflight⟩
  "{" ++ s!"\"cap\":{c.cap},\"inflight_limit\":{c.k},\"spent\":{c.spent},\"inflight\":{c.inflight}," ++
    s!"\"admit\":{if admit then "true" else "false"}" ++ "}"

def json : String :=
  "{\"contract\":\"model-budget-v1\",\"unit\":\"microusd\",\"cases\":[\n" ++
    ",\n".intercalate (cases.map caseJson) ++ "\n]}\n"

end Cases

end Contracts.Budget

/-- `lean --run ModelBudget.lean OUT`: writes the admission cases. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: ModelBudget.lean <out.json>"; return 2
  IO.FS.writeFile out Contracts.Budget.Cases.json
  return 0
