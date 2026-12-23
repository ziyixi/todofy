/-!
# Task lifecycle v3

The task forest, dependency restoration, and order of writes are the v2 rules. This adds two decisions to those
rules. Which live selections reach the grouping step? Which history entries remain on a reopen or on an explicit
Undo carrying the original completion's request id? A single completion can have recorded several tasks.
-/
namespace Contracts.TaskLifecycleV3

/-- An ordinary reopen carries no original request id. An import is never the result of a native completion. -/
def keep (undo : Option Nat) (recorded : Nat) (imported : Bool) : Bool :=
  imported || undo != some recorded

theorem reopen_keeps_history (recorded : Nat) (imported : Bool) :
    keep none recorded imported = true := by simp [keep]

theorem undo_protects_import (undo : Option Nat) (recorded : Nat) :
    keep undo recorded true = true := by simp [keep]

theorem undo_only_its_own (undo recorded : Nat) :
    keep (some undo) recorded false = false ↔ undo = recorded := by simp [keep]

/-- Apply eligibility before collapsing selected descendants under their selected ancestor. -/
def eligible (complete gone done : Bool) : Bool :=
  !gone && !(complete && done)

theorem gone_is_skipped (complete done : Bool) : eligible complete true done = false := by
  simp [eligible]

theorem done_is_skipped_only_for_completion (complete : Bool) :
    eligible complete false true = !complete := by simp [eligible]

theorem live_is_kept (complete : Bool) : eligible complete false false = true := by
  simp [eligible]

def historyCase (withdraw : Bool) : String :=
  let undo := if withdraw then some 2 else none
  s!"\{\"withdraw\":{withdraw},\"current\":{keep undo 2 false}," ++
  s!"\"earlier\":{keep undo 1 false},\"imported\":{keep undo 2 true}}"

def selectionCase (complete : Bool) : String :=
  let candidates := [0, 1, 2]
  let kept := candidates.filter fun i => eligible complete (i == 0) (i == 1)
  let action := if complete then "complete" else "priority"
  s!"\{\"action\":\"{action}\",\"selected\":[0,1,2],\"gone\":[0],\"completed\":[1],\"targets\":" ++
  "[" ++ ",".intercalate (kept.map toString) ++ "]}"

def cases : String :=
  "{\"contract\":\"task-lifecycle-v3\",\"cases\":[" ++
  ",".intercalate ([false, true].map historyCase) ++ "],\"selection\":[" ++
  ",".intercalate ([false, true].map selectionCase) ++ "]}\n"

end Contracts.TaskLifecycleV3

def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: TaskLifecycle.lean <out.json>"; return 2
  IO.FS.writeFile out Contracts.TaskLifecycleV3.cases
  return 0
