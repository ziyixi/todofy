/-!
# mail-events: what the owner may do to a mail event

Todofy keeps every mail event in a ledger (`todofy/worker/todofy/runtime/ledger.py`) and moves it through states as it
summarizes it. Some events stop and need the owner: a summary that failed, or a legacy task call whose outcome was
lost. The owner then has two actions (`core/vocab.py`'s `allowed_actions`): retry the summary, or dismiss the event.
This file states, once, which actions each event offers and what each does, and proves what that buys:

1. **The interface** (`allowed`): the actions an event offers, in display order, by state, error code and whether it
   is a canary; `act` the state an action moves it to.
2. **The guarantees**: a finished event (complete or ignored) offers nothing, and a dismissed event is finished
   (`terminal_offers_nothing`, `dismiss_final`); every event that needs the owner at once can always be
   dismissed (`attention_has_exit`); a retry is offered only for a failed summary whose body may become summarisable
   (`retry_only_failed`); a canary is never touched (`canary_untouched`).
3. **Teeth**: `main` refuses to write the cases unless each broken rule in `broken` answers differently on one.

Implementations import nothing from here: Todofy's test reads the built `cases.json` and checks `allowed_actions`,
`TERMINAL_STATES` and `ALWAYS_ATTENTION_STATES` against it. Core library only.
-/
namespace Contracts.MailEvents

/-! ## 1. The interface -/

/-- Every state the ledger stores (`EventState`); the `todo*` and `summarized` ones only on older rows. -/
inductive State where
  | pending | summarizing | summarized | todoSending | todoUnknown | todoCreated | complete | ignored | failedSummary
  deriving DecidableEq, Repr

def State.all : List State :=
  [.pending, .summarizing, .summarized, .todoSending, .todoUnknown, .todoCreated, .complete, .ignored, .failedSummary]

def State.name : State → String
  | .pending => "pending" | .summarizing => "summarizing" | .summarized => "summarized"
  | .todoSending => "todo_sending" | .todoUnknown => "todo_unknown" | .todoCreated => "todo_created"
  | .complete => "complete" | .ignored => "ignored" | .failedSummary => "failed_summary"

/-- Finished: the ledger drops the body and nothing moves the event again. -/
def State.terminal : State → Bool
  | .complete | .ignored => true
  | _ => false

/-- Needs the owner at once, whatever its age. -/
def State.attention : State → Bool
  | .failedSummary | .todoUnknown => true
  | _ => false

/-- An error code, as far as the rules tell codes apart: a body flagged for review, no code, or any other. -/
inductive Code where
  | review | none | other
  deriving DecidableEq, Repr

def Code.name : Code → String
  | .review => "mail_needs_review" | .none => "" | .other => "other"

inductive Action where
  | retrySummary | dismiss
  deriving DecidableEq, Repr

def Action.name : Action → String
  | .retrySummary => "retry_summary" | .dismiss => "dismiss"

/-- The actions an event offers, in display order. -/
def allowed (s : State) (c : Code) (canary : Bool) : List Action :=
  if canary then []
  else (if s == .failedSummary && c != .review then [.retrySummary] else []) ++ (if s.attention then [.dismiss] else [])

/-- Where an action moves an event: a retry back to `pending`, a dismissal to `ignored`. -/
def act : Action → State
  | .retrySummary => .pending
  | .dismiss => .ignored

/-! ## 2. The guarantees -/

/-- A finished event offers no action. -/
theorem terminal_offers_nothing (s : State) (c : Code) (canary : Bool) (h : s.terminal = true) :
    allowed s c canary = [] := by
  cases s <;> simp_all [allowed, State.terminal, State.attention]

/-- A dismissed event is finished: it offers nothing again. -/
theorem dismiss_final (c : Code) (canary : Bool) :
    (act .dismiss).terminal = true ∧ allowed (act .dismiss) c canary = [] :=
  ⟨rfl, terminal_offers_nothing _ c canary rfl⟩

/-- A retried event is not finished: the worker summarizes it again. -/
theorem retry_reopens : (act .retrySummary).terminal = false := rfl

/-- Every event that needs the owner at once can be dismissed. -/
theorem attention_has_exit (s : State) (c : Code) (h : s.attention = true) : Action.dismiss ∈ allowed s c false := by
  simp [allowed, h]

/-- A retry is offered only for a failed summary whose body was not flagged for review. -/
theorem retry_only_failed (s : State) (c : Code) (canary : Bool) (h : Action.retrySummary ∈ allowed s c canary) :
    s = .failedSummary ∧ c ≠ .review ∧ canary = false := by
  cases canary <;> cases s <;> cases c <;> simp_all [allowed, State.attention]

/-- A canary event ends by itself: it offers nothing. -/
theorem canary_untouched (s : State) (c : Code) : allowed s c true = [] := by simp [allowed]

/-- Only events that need the owner offer anything: the owner never sees an action on a working event. -/
theorem actions_need_attention (s : State) (c : Code) (canary : Bool) (a : Action) (h : a ∈ allowed s c canary) :
    s.attention = true := by
  cases canary <;> cases s <;> cases c <;> simp_all [allowed, State.attention]

/-! ## 3. The cases -/

namespace Cases

def codes : List Code := [.review, .none, .other]

/-- Broken rules: the cases must catch each. -/
def broken : List (String × (State → Code → Bool → List Action)) :=
  [("retries a body flagged for review", fun s _ k =>
      if k then []
      else (if s == .failedSummary then [.retrySummary] else []) ++ (if s.attention then [.dismiss] else [])),
   ("offers actions on a canary", fun s c _ => allowed s c false),
   ("lets the owner dismiss a finished event", fun s c k =>
      allowed s c k ++ (if s.terminal && !k then [.dismiss] else [])),
   ("cannot dismiss a lost task call", fun s c k => if s == .todoUnknown then [] else allowed s c k),
   ("retries a lost task call", fun s c k =>
      (if s == .todoUnknown && !k then [.retrySummary] else []) ++ allowed s c k),
   ("lists dismiss first", fun s c k => (allowed s c k).reverse)]

/-- Sets the cases also state: a rule that moves a state in or out of either is caught by the test. -/
def terminalNames : List String := (State.all.filter (·.terminal)).map (·.name)
def attentionNames : List String := (State.all.filter (·.attention)).map (·.name)

def problems : List String := Id.run do
  let mut out := []
  for (name, rule) in broken do
    if State.all.all fun s => codes.all fun c => [false, true].all fun k => rule s c k == allowed s c k then
      out := out ++ [s!"no case catches a rule that {name}"]
  return out

def strs (xs : List String) : String := "[" ++ ",".intercalate (xs.map (s!"\"{·}\"")) ++ "]"

def caseJson (s : State) (c : Code) (k : Bool) : String :=
  s!"\{\"state\":\"{s.name}\",\"code\":\"{c.name}\",\"canary\":{k},\"actions\":{strs ((allowed s c k).map (·.name))}}"

def json : String :=
  let cases := State.all.flatMap fun s => codes.flatMap fun c => [false, true].map fun k => caseJson s c k
  "{\"contract\":\"mail-events-v1\",\"states\":" ++ strs (State.all.map (·.name)) ++
    ",\"terminal\":" ++ strs terminalNames ++ ",\"attention\":" ++ strs attentionNames ++
    ",\"moves\":{\"retry_summary\":\"" ++ (act .retrySummary).name ++ "\",\"dismiss\":\"" ++ (act .dismiss).name ++
    "\"},\"cases\":[\n" ++ ",\n".intercalate cases ++ "\n]}\n"

end Cases

end Contracts.MailEvents

/-! ## The exporter -/

open Contracts.MailEvents.Cases in
/-- `lean --run MailEvents.lean OUT`: writes the cases, after checking they catch every broken rule above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: MailEvents.lean <out.json>"; return 2
  let found := problems
  if !found.isEmpty then
    for p in found do IO.eprintln s!"mail-events-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
