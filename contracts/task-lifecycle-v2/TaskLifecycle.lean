/-!
# task-lifecycle: what completing, reopening, deleting and undeleting a task does, and what Undo gives back

The Tasks Worker (`tasks/worker/src/task-write.ts`) changes a task's life with five calls: an etag-checked edit
(`UpdateTask`), `CompleteTask`, `ReopenTask`, `DeleteTask` and `UndeleteTask`. The web app's Undo (ten seconds,
`tasks/web/src/useTaskActions.ts`) is made of the same calls: an edit's Undo writes the earlier value, a completion's
Undo reopens the task, a deletion's Undo undeletes it, and a batch is the single calls in order, undone newest first.
This file states, once, what each call does to a forest of tasks and their dependencies, and proves what that buys:

1. **The interface** (`step`): for each call the answer and the tasks and dependencies after it. The Worker's test
   replays the exported traces (`cases.json`, written by `main` below) and must give the same answer, and the same
   tasks and dependencies, after every call.
2. **The guarantees**: a refused call changes nothing (`refused_changes_nothing`); a deleted task stays deleted, with
   its deletion time, through every call but an undelete (`deleted_stays`), and an undelete brings back only tasks that
   one deletion removed, with that deletion's time (`undelete_only_its_stamp`); an edit touches only the title
   (`edit_only_title`); a completed task waits for nothing (`completed_waits_for_nothing`); a reopened task and its
   ancestors are open (`reopen_opens_up`). On sample forests the kernel checks each Undo gives the earlier tasks and
   dependencies back exactly (`undo_*`) and that no dependency comes back to close a cycle (`restore_skips_a_cycle`);
   `main` checks the same Undos on every exported trace, and the invariants on every state, before it writes anything.
3. **Teeth**: `main` refuses to write the cases unless each broken Worker in `flaws` answers differently on one.

Not modelled: moves, recurring tasks (their completion moves dates instead of closing), Focus queue rows, and the
web app's choice of which selected tasks a batch writes. Core library only.
-/
namespace Contracts.TaskLifecycle

/-! ## 1. The interface -/

/-- A task as its life sees it: its parent (fixed: moves are not modelled), title, whether it is complete and since
when, when it was deleted, and its revision (the etag). Times are call numbers. -/
structure Task where
  parent : Option Nat
  title : Nat
  done : Bool
  doneAt : Option Nat
  deletedAt : Option Nat
  rev : Nat
  deriving DecidableEq, Repr

/-- `task` waits for `pre`; `deletedAt` is when the dependency was removed. -/
structure Edge where
  task : Nat
  pre : Nat
  deletedAt : Option Nat
  deriving DecidableEq, Repr

/-- The tasks, by id (an id is a position), and their dependencies. -/
structure State where
  tasks : List Task
  edges : List Edge
  deriving DecidableEq, Repr

inductive Answer where
  | ok | notFound | precondition | conflict
  deriving DecidableEq, Repr

def Answer.name : Answer → String
  | .ok => "ok" | .notFound => "not_found" | .precondition => "precondition" | .conflict => "conflict"

/-- A call on task `i`. `fresh` says whether the etag sent is the task's revision; an undelete sends none. -/
inductive Call where
  | edit (i title : Nat) (fresh : Bool)
  | complete (i : Nat) (fresh : Bool)
  | reopen (i : Nat) (fresh : Bool)
  | delete (i : Nat) (fresh : Bool)
  | undelete (i : Nat)
  deriving DecidableEq, Repr

namespace State

def get (s : State) (i : Nat) : Option Task := s.tasks[i]?

def live (s : State) (i : Nat) : Bool := match s.get i with
  | some t => t.deletedAt.isNone
  | none => false

def parentOf (s : State) (i : Nat) : Option Nat := (s.get i).bind (·.parent)

/-- The tasks whose parent is `i`. -/
def kids (s : State) (i : Nat) : List Nat := (List.range s.tasks.length).filter (s.parentOf · == some i)

/-- `i` and its descendants through live tasks only: the `subtree` CTE. -/
def subtree (s : State) : Nat → Nat → List Nat
  | 0, _ => []
  | fuel + 1, i => if s.live i then i :: (s.kids i).flatMap (subtree s fuel) else []

def below (s : State) (i : Nat) : List Nat := s.subtree (s.tasks.length + 1) i

/-- The parent chain, at most 32 deep: the `ancestors` CTE. -/
def ancestors (s : State) : Nat → Nat → List Nat
  | 0, _ => []
  | fuel + 1, i => match s.parentOf i with
    | some p => p :: ancestors s fuel p
    | none => []

def above (s : State) (i : Nat) : List Nat := s.ancestors 32 i

/-- `i` and its descendants deleted at `d`, at most 32 levels below it: the `gone` CTE. -/
def stamped (s : State) (d : Nat) : Nat → Nat → List Nat
  | 0, _ => []
  | fuel + 1, i =>
    if (s.get i).bind (·.deletedAt) == some d then i :: (s.kids i).flatMap (stamped s d fuel) else []

def mapTasks (s : State) (f : Nat → Task → Task) : State := { s with tasks := s.tasks.mapIdx f }

end State

/-- Whether task `a` waits for task `b` through live dependencies, at most `fuel` of them in a row. -/
def waitsFor (edges : List Edge) : Nat → Nat → Nat → Bool
  | 0, _, _ => false
  | fuel + 1, a, b => edges.any fun e => e.deletedAt.isNone && e.task == a && (e.pre == b || waitsFor edges fuel e.pre b)

/-- Brings back, in their order, the removed dependencies `want` names, each unless its prerequisite already waits
for its task through the live ones and those brought back before it: that would close a cycle, which the Worker
never allows (UpdateTask refuses one). -/
def restoreEdges (edges : List Edge) (want : Edge → Bool) : List Edge :=
  (List.range edges.length).foldl (fun acc k =>
    match acc[k]? with
    | some e =>
      if want e && !waitsFor acc (acc.length + 1) e.pre e.task then acc.set k { e with deletedAt := none } else acc
    | none => acc) edges

def bump (t : Task) : Task := { t with rev := t.rev + 1 }
def closed (t : Task) (now : Nat) : Task := bump { t with done := true, doneAt := some now }
def opened (t : Task) : Task := bump { t with done := false, doneAt := none }

namespace State

def edit (s : State) (i title : Nat) : State := s.mapTasks fun j t => if j == i then bump { t with title } else t

/-- A completion closes the task and every open task below it at `now`, and removes the dependencies those tasks
have: a completed task waits for nothing. -/
def complete (s : State) (i now : Nat) : State :=
  let sub := s.below i
  { tasks := s.tasks.mapIdx fun j t => if sub.contains j && !t.done then closed t now else t
    edges := s.edges.map fun e =>
      if sub.contains e.task && e.deletedAt.isNone then { e with deletedAt := some now } else e }

/-- Reopening opens the task, the tasks below it that its completion closed (they carry its completion time), and
its complete ancestors: an open task never sits under a complete one it reopened. Each task it reopens with the
completion gets back the dependencies that completion removed (they carry its time too) on tasks still live. -/
def reopenBy (s : State) (i : Nat) (closedWith : Nat → Task → Bool) : State :=
  let up := s.above i
  s.mapTasks fun j t =>
    if j == i || closedWith j t || (up.contains j && t.done && t.deletedAt.isNone) then opened t else t

def reopenTasks (s : State) (i : Nat) : State :=
  let stamp := (s.get i).bind (·.doneAt)
  let sub := s.below i
  s.reopenBy i fun j t => sub.contains j && j != i && t.done && t.doneAt == stamp

def reopen (s : State) (i : Nat) : State :=
  let stamp := (s.get i).bind (·.doneAt)
  let sub := s.below i
  let s' := s.reopenTasks i
  { s' with edges := restoreEdges s'.edges fun e =>
      stamp.isSome && e.deletedAt == stamp && sub.contains e.task && s'.live e.pre && (s'.get e.task).all (!·.done) }

/-- A deletion stamps the live subtree, and every dependency it has or is waited for by, with one time. -/
def delete (s : State) (i now : Nat) : State :=
  let sub := s.below i
  { tasks := s.tasks.mapIdx fun j t =>
      if sub.contains j && t.deletedAt.isNone then bump { t with deletedAt := some now } else t
    edges := s.edges.map fun e =>
      if (sub.contains e.task || sub.contains e.pre) && e.deletedAt.isNone then { e with deletedAt := some now }
      else e }

/-- An undelete clears exactly one deletion's stamp: the tasks it removed under `i`, then each dependency it removed
whose two tasks are live again and whose waiting task is still open (a task completed since waits for nothing),
unless it would close a cycle. -/
def undeleteBy (s : State) (i d : Nat) (keep : State → Edge → Bool) : State :=
  let back := s.stamped d 33 i
  let s' := s.mapTasks fun j t =>
    if back.contains j && t.deletedAt == some d then bump { t with deletedAt := none } else t
  { s' with edges := restoreEdges s'.edges fun e =>
      e.deletedAt == some d && (back.contains e.task || back.contains e.pre) && keep s' e }

def undelete (s : State) (i d : Nat) : State :=
  s.undeleteBy i d fun s' e => s'.live e.task && s'.live e.pre && (s'.get e.task).all (!·.done)

/-- The checks before every etag-checked call: a deleted or unknown task is not found (`getTask`), then the etag. -/
def guarded (s : State) (i : Nat) (fresh : Bool) (act : Task → Answer × State) : Answer × State :=
  match s.get i with
  | some t => if t.deletedAt.isSome then (.notFound, s) else if fresh then act t else (.conflict, s)
  | none => (.notFound, s)

/-- An undelete needs a deleted task whose parent is live (the reference triggers refuse an orphan). -/
def restore (s : State) (i : Nat) : Answer × State :=
  match s.get i with
  | some t => match t.deletedAt with
    | some d => if (t.parent.map s.live).getD true then (.ok, s.undelete i d) else (.precondition, s)
    | none => (.precondition, s)
  | none => (.notFound, s)

end State

/-- One call at time `now`: its answer and the state after it. -/
def step (s : State) (now : Nat) : Call → Answer × State
  | .edit i title fresh => s.guarded i fresh fun _ => (.ok, s.edit i title)
  | .complete i fresh => s.guarded i fresh fun t => if t.done then (.precondition, s) else (.ok, s.complete i now)
  | .reopen i fresh => s.guarded i fresh fun t => if t.done then (.ok, s.reopen i) else (.precondition, s)
  | .delete i fresh => s.guarded i fresh fun _ => (.ok, s.delete i now)
  | .undelete i => s.restore i

/-- The Undo of a call that answered `ok`, as the web app sends it: the earlier title, a reopen, an undelete. -/
def undoOf (before : State) : Call → Option Call
  | .edit i _ _ => (before.get i).map fun t => .edit i t.title true
  | .complete i _ => some (.reopen i true)
  | .delete i _ => some (.undelete i)
  | _ => none

/-- A batch: the single calls in order, stopping at the first refused one, as the web app sends them. -/
def batch (s : State) (now : Nat) : List Call → List Answer × State
  | [] => ([], s)
  | c :: rest =>
    match step s now c with
    | (.ok, s') => let (as, s'') := batch s' (now + 1) rest; (.ok :: as, s'')
    | (a, s') => ([a], s')

/-! ## 2. The guarantees -/

/-- What Undo must give back: every task as it was, but for its revision. -/
def Task.same (a b : Task) : Bool :=
  a.parent == b.parent && a.title == b.title && a.done == b.done && a.doneAt == b.doneAt && a.deletedAt == b.deletedAt

def sameTasks (a b : State) : Bool :=
  a.tasks.length == b.tasks.length && (a.tasks.zip b.tasks).all fun (x, y) => x.same y

theorem guarded_refused (s : State) (i : Nat) (fresh : Bool) (act : Task → Answer × State)
    (hact : ∀ t, (act t).1 ≠ .ok → (act t).2 = s) (h : (s.guarded i fresh act).1 ≠ .ok) :
    (s.guarded i fresh act).2 = s := by
  unfold State.guarded at *
  split
  · split
    · rfl
    · split
      · rename_i t _ _ _
        exact hact t (by simp_all)
      · rfl
  · rfl

/-- A refused call changes nothing. -/
theorem refused_changes_nothing (s : State) (now : Nat) (c : Call) (h : (step s now c).1 ≠ .ok) :
    (step s now c).2 = s := by
  cases c with
  | edit i title fresh => exact guarded_refused _ _ _ _ (fun _ h => absurd rfl h) h
  | complete i fresh =>
    refine guarded_refused _ _ _ _ (fun t ht => ?_) h
    by_cases hd : t.done <;> simp_all
  | reopen i fresh =>
    refine guarded_refused _ _ _ _ (fun t ht => ?_) h
    by_cases hd : t.done <;> simp_all
  | delete i fresh => exact guarded_refused _ _ _ _ (fun _ h => absurd rfl h) h
  | undelete i =>
    simp only [step, State.restore] at *
    split at *
    · split at *
      · split at * <;> simp_all
      · rfl
    · rfl

theorem get_mapTasks (s : State) (f : Nat → Task → Task) (j : Nat) : (s.mapTasks f).get j = (s.get j).map (f j) := by
  simp [State.mapTasks, State.get, List.getElem?_mapIdx]

/-- A reopen's tasks are the ones `reopenTasks` writes; it changes only dependencies besides. -/
theorem reopen_get (s : State) (i j : Nat) : (s.reopen i).get j = (s.reopenTasks i).get j := rfl

/-- A deleted task stays deleted, with its deletion time, through every call but an undelete. -/
theorem deleted_stays (s : State) (now : Nat) (c : Call) (hc : ∀ i, c ≠ .undelete i) (j d : Nat)
    (hj : (s.get j).bind (·.deletedAt) = some d) : ((step s now c).2.get j).bind (·.deletedAt) = some d := by
  have keep : ∀ (f : Nat → Task → Task), (∀ t, t.deletedAt = some d → (f j t).deletedAt = some d) →
      ((s.mapTasks f).get j).bind (·.deletedAt) = some d := by
    intro f hf
    rw [get_mapTasks]
    cases hs : s.get j with
    | none => simp [hs] at hj
    | some t => simp_all
  cases c with
  | undelete i => exact absurd rfl (hc i)
  | edit i title fresh =>
    simp only [step, State.guarded]
    split <;> (try split) <;> (try split) <;> (try exact hj)
    exact keep _ fun t ht => by simp only [bump]; split <;> simp_all
  | complete i fresh =>
    simp only [step, State.guarded]
    split <;> (try split) <;> (try split) <;> (try exact hj) <;> (try split) <;> (try exact hj)
    exact keep _ fun t ht => by simp only [closed, bump]; split <;> simp_all
  | reopen i fresh =>
    simp only [step, State.guarded]
    split <;> (try split) <;> (try split) <;> (try exact hj) <;> (try split) <;> (try exact hj)
    simp only [reopen_get, State.reopenTasks, State.reopenBy]
    exact keep _ fun t ht => by split <;> simp_all [opened, bump]
  | delete i fresh =>
    simp only [step, State.guarded]
    split <;> (try split) <;> (try split) <;> (try exact hj)
    exact keep _ fun t ht => by simp only [bump]; split <;> simp_all

/-- An undelete brings back only tasks its own deletion removed: any task whose deletion time changes was deleted at
the undeleted task's time, and comes back live. -/
theorem undelete_only_its_stamp (s : State) (i j : Nat) (t : Task) (hi : s.get i = some t) (d : Nat)
    (hd : t.deletedAt = some d) (e : Option Nat) (hj : (s.get j).bind (·.deletedAt) = e)
    (hchanged : ((step s 0 (.undelete i)).2.get j).bind (·.deletedAt) ≠ e) :
    e = some d ∧ ((step s 0 (.undelete i)).2.get j).bind (·.deletedAt) = none := by
  simp only [step, State.restore, hi, hd] at hchanged ⊢
  by_cases hp : (t.parent.map s.live).getD true = true
  · simp only [hp, ite_true, State.undelete, State.undeleteBy, State.get, State.mapTasks, List.getElem?_mapIdx] at hchanged ⊢
    simp only [State.get] at hj
    cases hs : s.tasks[j]? with
    | none => simp_all
    | some u =>
      simp only [hs, Option.map_some, Option.bind_some] at hj hchanged ⊢
      by_cases hb : ((s.stamped d 33 i).contains j && u.deletedAt == some d) = true
      · simp only [hb, ite_true, bump] at hchanged ⊢
        simp_all
      · rw [ite_eq_right_of_eq_false _ _ (eq_false hb)] at hchanged
        exact absurd hj hchanged
  · simp_all

theorem guarded_ok (s : State) (i : Nat) (fresh : Bool) (act : Task → Answer × State)
    (h : (s.guarded i fresh act).1 = .ok) :
    ∃ t, s.get i = some t ∧ t.deletedAt = none ∧ s.guarded i fresh act = act t := by
  cases ht : s.get i with
  | none => simp [State.guarded, ht] at h
  | some t =>
    have hd : t.deletedAt = none := by
      cases hx : t.deletedAt <;> simp_all [State.guarded]
    have hf : fresh = true := by
      cases fresh <;> simp_all [State.guarded]
    exact ⟨t, rfl, hd, by simp [State.guarded, ht, hd, hf]⟩

/-- An edit changes the title and the revision only. -/
theorem edit_only_title (s : State) (now i title j : Nat) (fresh : Bool) (t : Task) (hj : s.get j = some t)
    (h : (step s now (.edit i title fresh)).1 = .ok) :
    ∃ u, (step s now (.edit i title fresh)).2.get j = some u ∧ u.parent = t.parent ∧ u.done = t.done ∧
      u.doneAt = t.doneAt ∧ u.deletedAt = t.deletedAt := by
  simp only [step] at h ⊢
  obtain ⟨_, _, _, hg⟩ := guarded_ok _ _ _ _ h
  rw [hg, State.edit, get_mapTasks, hj]
  by_cases hji : j = i <;> simp [hji, bump]

/-- A completed task waits for nothing: every dependency it had is removed by its completion. -/
theorem completed_waits_for_nothing (s : State) (now i : Nat) (fresh : Bool)
    (h : (step s now (.complete i fresh)).1 = .ok) (e : Edge) (he : e ∈ (step s now (.complete i fresh)).2.edges)
    (hi : e.task = i) : e.deletedAt.isSome := by
  simp only [step] at h he
  obtain ⟨t0, ht0, hd0, hg⟩ := guarded_ok _ _ _ _ h
  rw [hg] at h he
  by_cases hdone : t0.done = true
  · rw [ite_eq_left_of_eq_true _ _ (eq_true hdone)] at h
    simp at h
  · rw [ite_eq_right_of_eq_false _ _ (eq_false hdone)] at he
    simp only [State.complete, List.mem_map] at he
    obtain ⟨e0, _, rfl⟩ := he
    have hl : s.live i = true := by simp [State.live, ht0, hd0]
    have hin : (s.below i).contains i = true := by simp [State.below, State.subtree, hl]
    by_cases hc : ((s.below i).contains e0.task && e0.deletedAt.isNone) = true
    · rw [ite_eq_left_of_eq_true _ _ (eq_true hc)]
      rfl
    · rw [ite_eq_right_of_eq_false _ _ (eq_false hc)] at hi ⊢
      cases hx : e0.deletedAt <;> simp_all

/-- Reopening leaves the task and each of its live ancestors open. -/
theorem reopen_opens_up (s : State) (now i : Nat) (fresh : Bool) (h : (step s now (.reopen i fresh)).1 = .ok)
    (j : Nat) (hj : j = i ∨ (j ∈ s.above i ∧ s.live j = true)) (t : Task) (ht : s.get j = some t) :
    ((step s now (.reopen i fresh)).2.get j).map (·.done) = some false := by
  simp only [step] at h ⊢
  obtain ⟨t0, _, _, hg⟩ := guarded_ok _ _ _ _ h
  rw [hg] at h ⊢
  by_cases hdone : t0.done = true
  · rw [ite_eq_left_of_eq_true _ _ (eq_true hdone)]
    simp only [reopen_get, State.reopenTasks, State.reopenBy, get_mapTasks, ht, Option.map_some]
    rcases hj with rfl | ⟨hup, hl⟩
    · simp [opened, bump]
    · have hdel : t.deletedAt.isNone = true := by simp_all [State.live]
      by_cases hd : t.done = true
      · rw [ite_eq_left_of_eq_true _ _ (eq_true (by simp [hup, hd, hdel]))]
        rfl
      · cases hc : (j == i || _ || ((s.above i).contains j && t.done && t.deletedAt.isNone)) <;> simp_all [opened, bump]
  · rw [ite_eq_right_of_eq_false _ _ (eq_false hdone)] at h
    simp at h

/-! ### What Undo gives back, on sample forests

Task 0 is a root with children 1 and 3; 2 is 1's child; 3 was completed at time 1; 4 is another root. Task 2 waits
for 4 and 4 waits for 1. -/

def node (parent : Option Nat) (title : Nat) (doneAt : Option Nat := none) : Task :=
  { parent, title, done := doneAt.isSome, doneAt, deletedAt := none, rev := 0 }

def sample : State :=
  { tasks := [node none 0, node (some 0) 1, node (some 1) 2, node (some 0) 3 (some 1), node none 4]
    edges := [{ task := 2, pre := 4, deletedAt := none }, { task := 4, pre := 1, deletedAt := none }] }

/-- Completing 0 closes 1 and 2 with it (3 keeps its own time) and removes 2's dependency; Undo reopens exactly
those and gives the dependency back, so everything is as it was. -/
theorem undo_complete_sample :
    let (a, s1) := step sample 5 (.complete 0 true)
    let (b, s2) := step s1 6 (.reopen 0 true)
    a = .ok ∧ b = .ok ∧ sameTasks s2 sample = true ∧ s2.edges = sample.edges ∧
      s1.edges.map (·.deletedAt) = [some 5, none] := by decide

/-- A dependency a completion removed stays removed when its prerequisite was deleted since, and the deletion's own
Undo does not bring it back either (it carries the completion's time). Undoing the deletion first, then the
completion, gives it back. -/
theorem removed_dependency_follows_its_stamp :
    let s1 := (step sample 5 (.complete 2 true)).2
    let s2 := (step s1 6 (.delete 4 true)).2
    let s3 := (step s2 7 (.reopen 2 true)).2
    let s4 := (step s2 7 (.undelete 4)).2
    let s5 := (step s4 8 (.reopen 2 true)).2
    s3.edges.map (·.deletedAt) = [some 5, some 6] ∧ s5.edges = sample.edges := by decide

/-- A dependency comes back only if it closes no cycle: here 4 waits for 2 (added while 2 was complete, so 2 waited
for nothing), and 2's own dependency on 4 stays removed when 2 reopens. -/
theorem restore_skips_a_cycle :
    let s : State := { sample with edges := [{ task := 2, pre := 4, deletedAt := some 5 }, { task := 4, pre := 2, deletedAt := none }],
                                   tasks := sample.tasks.set 2 (node (some 1) 2 (some 5)) }
    (step s 6 (.reopen 2 true)).2.edges.map (·.deletedAt) = [some 5, none] ∧
      (step { s with edges := s.edges.set 1 { task := 4, pre := 2, deletedAt := some 3 } } 6 (.reopen 2 true)).2.edges.map
        (·.deletedAt) = [none, some 3] := by decide

/-- Completing a subtask and undoing it reopens only that subtask: its parent was open and stays open. -/
theorem undo_complete_leaf_sample :
    let (a, s1) := step sample 5 (.complete 2 true)
    let (b, s2) := step s1 6 (.reopen 2 true)
    a = .ok ∧ b = .ok ∧ sameTasks s2 sample = true := by decide

/-- Deleting 1 removes it, 2 and both dependencies; Undo gives back every task and both dependencies. -/
theorem undo_delete_sample :
    let (a, s1) := step sample 5 (.delete 1 true)
    let (b, s2) := step s1 6 (.undelete 1)
    a = .ok ∧ b = .ok ∧ sameTasks s2 sample = true ∧ s2.edges = sample.edges ∧
      s1.edges.map (·.deletedAt) = [some 5, some 5] := by decide

/-- A subtask deleted on its own earlier stays deleted when its parent's deletion is undone, and cannot come back
before its parent does. -/
theorem earlier_deletion_stays :
    let s1 := (step sample 5 (.delete 2 true)).2
    let s2 := (step s1 6 (.delete 1 true)).2
    (step s2 7 (.undelete 2)).1 = .precondition ∧
      ((step s2 7 (.undelete 1)).2.get 2).bind (·.deletedAt) = some 5 ∧
      (step s2 7 (.undelete 1)).2.live 1 = true := by decide

/-- A batch of completions and its Undo, newest first, give every task back. -/
theorem undo_batch_sample :
    let (as, s1) := batch sample 5 [.complete 1 true, .complete 4 true]
    let (bs, s2) := batch s1 7 [.reopen 4 true, .reopen 1 true]
    as = [.ok, .ok] ∧ bs = [.ok, .ok] ∧ sameTasks s2 sample = true := by decide

/-- A batch stops at its first refused call and keeps what ran before it. -/
theorem batch_stops_at_refusal :
    let (as, s1) := batch sample 5 [.complete 4 true, .complete 3 true, .complete 0 true]
    as = [.ok, .precondition] ∧ s1 = (step sample 5 (.complete 4 true)).2 := by decide

/-- Found by this contract, and left as it is: undeleting an open subtask whose parent completed while it was
deleted leaves an open task under a complete one (so a later reopen of the subtask reopens the parent too). -/
theorem undelete_under_completed_parent :
    let s1 := (step sample 5 (.delete 2 true)).2
    let s2 := (step s1 6 (.complete 1 true)).2
    let (a, s3) := step s2 7 (.undelete 2)
    a = .ok ∧ (s3.get 1).map (·.done) = some true ∧ (s3.get 2).map (·.done) = some false := by decide

/-! ## 3. The cases -/

namespace Cases

def lcg (n : Nat) : Nat := (n * 1103515245 + 12345) % 2147483648

structure Gen where
  seed : Nat
  deriving Repr

def Gen.roll (g : Gen) (n : Nat) : Nat × Gen :=
  let s := lcg g.seed
  ((s / 65536) % (max n 1), { seed := s })

/-- A trace: the starting forest and dependencies, and the calls (call `k` runs at time `k + 1`). Each `(a, u, z)` in
`undos` says calls `u` to `z` are the Undo of calls `a` to `u - 1`. -/
structure Trace where
  start : State
  calls : List Call
  undos : List (Nat × Nat × Nat)
  deriving Repr

def Gen.forest (g : Gen) : State × Gen := Id.run do
  let mut g := g
  let (n, g1) := g.roll 4
  g := g1
  let mut tasks : List Task := []
  for j in List.range (n + 3) do
    let (r, g2) := g.roll (j + 1)
    g := g2
    tasks := tasks ++ [node (if r == j then none else some r) j]
  let mut edges : List Edge := []
  let (k, g3) := g.roll 4
  g := g3
  for _ in List.range k do
    let (a, g4) := g.roll tasks.length
    let (b, g5) := g4.roll tasks.length
    g := g5
    -- No cycle, as UpdateTask allows none.
    if a != b && !(edges.any fun e => e.task == a && e.pre == b) && !waitsFor edges (edges.length + 1) b a then
      edges := edges ++ [{ task := a, pre := b, deletedAt := none }]
  return ({ tasks, edges }, g)

/-- The tasks a batch writes: the selected ones under no other selected task (the web app's rule). -/
def targets (s : State) (ids : List Nat) : List Nat :=
  ids.filter fun i => !(s.above i).any (ids.contains ·)

def Gen.trace (seed len : Nat) : Trace := Id.run do
  let (start, g0) := ({ seed } : Gen).forest
  let mut g := g0
  let n := start.tasks.length
  let mut s := start
  let mut calls : List Call := []
  let mut undos : List (Nat × Nat × Nat) := []
  let mut last : Option (Nat × Call × State) := none
  for _ in List.range len do
    let (kind, g1) := g.roll 12
    let (i, g2) := g1.roll n
    let (r, g3) := g2.roll 10
    g := g3
    let fresh := r != 0
    let mut run : List Call := []
    let mut undoFrom : Option Nat := none
    if kind == 0 then run := [.edit i (10 + r) fresh]
    else if kind == 1 then run := [.complete i fresh]
    else if kind == 2 then run := [.reopen i fresh]
    else if kind == 3 then run := [.delete i fresh]
    else if kind == 4 then run := [.undelete i]
    else if kind == 9 then
      -- A subtask deleted, its parent completed, the subtask undeleted.
      run := match start.parentOf i with
        | some p => [.delete i true, .complete p true, .undelete i]
        | none => [.complete i true]
    else if kind == 10 then
      -- Both tasks of a dependency deleted, one at a time, and the first undeleted.
      run := match start.edges[r % (max start.edges.length 1)]? with
        | some e => [.delete e.task true, .delete e.pre true, .undelete e.task]
        | none => [.delete i true]
    else if kind == 11 then
      -- A waiting task completed, its prerequisite deleted, the task reopened.
      run := match start.edges[r % (max start.edges.length 1)]? with
        | some e => [.complete e.task true, .delete e.pre true, .reopen e.task true]
        | none => [.complete i true]
    else if kind ≤ 6 then
      match last with
      | some (k, c, before) =>
        match undoOf before c with
        | some u => run := [u]; undoFrom := some k
        | none => run := [.complete i true]
      | none => run := [.complete i true]
    else
      -- A batch of two or three tasks, and its Undo, newest first, when `r` is even.
      let (j, g4) := g.roll n
      let (m, g5) := g4.roll n
      g := g5
      let ids := ([i, j] ++ (if r < 5 then [m] else [])).eraseDups
      let wanted := targets s ids
      let single : Nat → Call := if kind == 7 then (.complete · true) else (.delete · true)
      let answers := (batch s (calls.length + 1) (wanted.map single)).1
      let ran := (wanted.zip answers).filter (·.2 == .ok)
      let undo := ran.reverse.filterMap fun (t, _) => undoOf s (single t)
      run := (wanted.map single).take answers.length
      if r % 2 == 0 && !undo.isEmpty then
        let k := calls.length
        undos := undos ++ [(k, k + run.length, k + run.length + undo.length - 1)]
        run := run ++ undo
    let k := calls.length
    for c in run do
      let before := s
      let (a, s') := step s (calls.length + 1) c
      s := s'
      calls := calls ++ [c]
      last := if a == .ok then some (calls.length - 1, c, before) else none
    if let some from_ := undoFrom then
      undos := undos ++ [(from_, k, k)]
      last := none
  return { start, calls, undos }

def traces : List Trace := (List.range 100).map fun t => Gen.trace (t * 7919 + 17) (8 + t % 7)

/-- The states after each call of a trace, and the answers, under a Worker `w`. -/
def replay (w : State → Nat → Call → Answer × State) (t : Trace) : List (Answer × State) := Id.run do
  let mut s := t.start
  let mut out := []
  for (c, k) in t.calls.zip (List.range t.calls.length) do
    let (a, s') := w s (k + 1) c
    s := s'
    out := out ++ [(a, s')]
  return out

/-! ### Invariants checked on every state -/

/-- Every complete task's live descendants are complete. Undelete can break it (`undelete_under_completed_parent`);
Undo gives back exactly only from states where it holds. -/
def closedDown (s : State) : Bool :=
  (List.range s.tasks.length).all fun j =>
    match s.get j with
    | some t => !(t.done && t.deletedAt.isNone) || (s.below j).all fun k => (s.get k).any (·.done)
    | none => true

def invariant (s : State) : Option String :=
  if !(List.range s.tasks.length).all fun j => (s.get j).all fun t => t.done == t.doneAt.isSome then
    some "a task is complete without a completion time, or open with one"
  else if !(List.range s.tasks.length).all fun j => !s.live j || (s.parentOf j).all s.live then
    some "a live task sits under a deleted one"
  else if !s.edges.all fun e => e.deletedAt.isSome || (s.live e.task && s.live e.pre) then
    some "a live dependency names a deleted task"
  else if !s.edges.all fun e => e.deletedAt.isSome || (s.get e.task).all (!·.done) then
    some "a complete task still waits for something"
  else none

/-- Undo gives back every task and every dependency. -/
def undone (before after : State) : Bool :=
  sameTasks before after && before.edges == after.edges

def problemsIn (t : Trace) : List String := Id.run do
  let states := t.start :: (replay step t).map (·.2)
  let answers := (replay step t).map (·.1)
  let mut out := []
  for s in states do
    if let some p := invariant s then out := out ++ [p]
  for (from_, u, to) in t.undos do
    let before := states.getD from_ t.start
    let after := states.getD (to + 1) t.start
    let span := (List.range (to + 1 - from_)).map (from_ + ·)
    if !(span.filter (u ≤ ·)).all (answers.getD · .notFound == .ok) then out := out ++ ["an Undo was refused"]
    else if closedDown before && !undone before after then
      out := out ++ ["an Undo did not give the earlier tasks back"]
  return out

/-! ### Broken Workers: the cases must catch each -/

def overrideReopen (f : State → Nat → State) : State → Nat → Call → Answer × State := fun s now c =>
  match c with
  | .reopen i fresh => s.guarded i fresh fun t => if t.done then (.ok, f s i) else (.precondition, s)
  | c => step s now c

def flaws : List (String × (State → Nat → Call → Answer × State)) :=
  [("reopens only the task and its ancestors, leaving the subtasks its completion closed complete",
      overrideReopen fun s i => s.reopenBy i fun _ _ => false),
   ("reopens every complete subtask, also those completed at another time",
      overrideReopen fun s i => s.reopenBy i fun j t => (s.below i).contains j && t.done),
   ("does not reopen complete ancestors",
      overrideReopen fun s i => let stamp := (s.get i).bind (·.doneAt); let sub := s.below i
        s.mapTasks fun j t => if j == i || (sub.contains j && t.done && t.doneAt == stamp) then opened t else t),
   ("completes the task alone", fun s now c => match c with
      | .complete i fresh => s.guarded i fresh fun t =>
          if t.done then (.precondition, s)
          else (.ok, { (s.complete i now) with tasks := s.tasks.mapIdx fun j t => if j == i then closed t now else t })
      | c => step s now c),
   ("reopens without giving back the dependencies its completion removed",
      overrideReopen fun s i => s.reopenTasks i),
   ("gives a reopened task back every dependency it ever lost",
      overrideReopen fun s i => let s' := s.reopenTasks i
        { s' with edges := restoreEdges s'.edges fun e =>
            e.deletedAt.isSome && e.task == i && s'.live e.pre && s'.live e.task }),
   ("gives a reopened task back a dependency on a task deleted since",
      overrideReopen fun s i => let stamp := (s.get i).bind (·.doneAt); let sub := s.below i; let s' := s.reopenTasks i
        { s' with edges := restoreEdges s'.edges fun e =>
            stamp.isSome && e.deletedAt == stamp && sub.contains e.task && (s'.get e.task).all (!·.done) }),
   ("keeps a completed task's dependencies", fun s now c => match c with
      | .complete i fresh => s.guarded i fresh fun t =>
          if t.done then (.precondition, s) else (.ok, { (s.complete i now) with edges := s.edges })
      | c => step s now c),
   ("completes a task on a stale etag", fun s now c => match c with
      | .complete i _ => step s now (.complete i true)
      | c => step s now c),
   ("edits a deleted task", fun s now c => match c with
      | .edit i title fresh => if s.live i || !(s.get i).isSome then step s now c
          else if fresh then (.ok, s.edit i title) else (.conflict, s)
      | c => step s now c),
   ("keeps the dependencies on a deleted task", fun s now c => match c with
      | .delete i fresh => s.guarded i fresh fun _ =>
          let sub := s.below i
          let edges := s.edges.map fun e =>
            if sub.contains e.task && e.deletedAt.isNone then { e with deletedAt := some now } else e
          (.ok, { (s.delete i now) with edges })
      | c => step s now c),
   ("undeletes every deleted task below, whenever it was deleted", fun s now c => match c with
      | .undelete i => match s.restore i with
        | (.ok, _) =>
          let back := i :: (List.range s.tasks.length).filter fun j => (s.ancestors 32 j).contains i
          let tasks := s.tasks.mapIdx fun j t =>
            if back.contains j && t.deletedAt.isSome then bump { t with deletedAt := none } else t
          (.ok, { tasks, edges := (step s now c).2.edges })
        | r => r
      | c => step s now c),
   ("undeletes a task under a deleted parent", fun s now c => match c with
      | .undelete i => match s.get i with
        | some t => match t.deletedAt with
          | some d => (.ok, s.undelete i d)
          | none => (.precondition, s)
        | none => (.notFound, s)
      | c => step s now c),
   ("brings back a dependency whose other task is still deleted", fun s now c => match c with
      | .undelete i => match s.restore i with
        | (.ok, after) => match (s.get i).bind (·.deletedAt) with
          | some d =>
            let edges := (after.edges.zip s.edges).map fun (e, e0) =>
              if e0.deletedAt == some d then { e with deletedAt := none } else e
            (.ok, { after with edges })
          | none => (.ok, after)
        | r => r
      | c => step s now c),
   ("brings back a dependency of a task completed since its deletion", fun s now c => match c with
      | .undelete i => match s.restore i with
        | (.ok, _) => match (s.get i).bind (·.deletedAt) with
          | some d => (.ok, s.undeleteBy i d fun s' e => s'.live e.task && s'.live e.pre)
          | none => (.ok, s)
        | r => r
      | c => step s now c),
   ("undeletes without a new revision", fun s now c => match c with
      | .undelete i => match s.restore i with
        | (.ok, after) => (.ok, { after with tasks := (after.tasks.zip s.tasks).map fun (t, t0) => { t with rev := t0.rev } })
        | r => r
      | c => step s now c)]

def problems : List String := Id.run do
  let mut out := []
  for t in traces do
    out := out ++ problemsIn t
  for (name, w) in flaws do
    if traces.all fun t => replay w t == replay step t then
      out := out ++ [s!"no case catches a Worker that {name}"]
  let all := traces.flatMap fun t => (replay step t).map (·.1)
  for a in [Answer.ok, .notFound, .precondition, .conflict] do
    if !all.contains a then out := out ++ [s!"no call answers {a.name}"]
  if !traces.any (fun t => (replay step t).any fun (_, s) => !closedDown s) then
    out := out ++ ["no trace reaches an open task under a complete one"]
  if traces.all (·.undos.isEmpty) then out := out ++ ["no trace has an Undo"]
  return out

def opt (o : Option Nat) : String := match o with | some n => toString n | none => "null"

def callJson : Call → String
  | .edit i title fresh => s!"\{\"call\":\"edit\",\"task\":{i},\"title\":{title},\"fresh\":{fresh}}"
  | .complete i fresh => s!"\{\"call\":\"complete\",\"task\":{i},\"fresh\":{fresh}}"
  | .reopen i fresh => s!"\{\"call\":\"reopen\",\"task\":{i},\"fresh\":{fresh}}"
  | .delete i fresh => s!"\{\"call\":\"delete\",\"task\":{i},\"fresh\":{fresh}}"
  | .undelete i => s!"\{\"call\":\"undelete\",\"task\":{i}}"

def taskJson (t : Task) : String :=
  s!"\{\"title\":{t.title},\"done\":{t.done},\"done_at\":{opt t.doneAt},\"deleted_at\":{opt t.deletedAt},\"rev\":{t.rev}}"

def afterJson (a : Answer) (s : State) : String :=
  s!"\{\"answer\":\"{a.name}\",\"tasks\":[" ++ ",".intercalate (s.tasks.map taskJson) ++ "],\"edges\":[" ++
    ",".intercalate (s.edges.map (opt ·.deletedAt)) ++ "]}"

def caseJson (t : Trace) : String :=
  "{\"parents\":[" ++ ",".intercalate (t.start.tasks.map (opt ·.parent)) ++ "],\"edges\":[" ++
    ",".intercalate (t.start.edges.map fun e => s!"[{e.task},{e.pre}]") ++ "],\"calls\":[" ++
    ",".intercalate (t.calls.map callJson) ++ "],\"undos\":[" ++
    ",".intercalate (t.undos.map fun (a, u, z) => s!"[{a},{u},{z}]") ++ "],\"after\":[\n" ++
    ",\n".intercalate ((replay step t).map fun (a, s) => afterJson a s) ++ "]}"

/-! ### Shared client Undo plan (`tasks/parity/fixtures/undo-plan.json`) -/

inductive BatchAction where
  | complete | move | date | deadline | priority | label | duplicate | delete
  deriving DecidableEq, Repr

def BatchAction.all : List BatchAction :=
  [.complete, .move, .date, .deadline, .priority, .label, .duplicate, .delete]

def BatchAction.name : BatchAction → String
  | .complete => "complete"
  | .move => "move"
  | .date => "date"
  | .deadline => "deadline"
  | .priority => "priority"
  | .label => "label"
  | .duplicate => "duplicate"
  | .delete => "delete"

/-- Actions that write or copy a task together with its descendants: only topmost selected ancestors are sent. -/
def BatchAction.subtree : BatchAction → Bool
  | .complete | .move | .duplicate | .delete => true
  | .date | .deadline | .priority | .label => false

/-- Actions that leave the selection active after running. -/
def BatchAction.keepsSelection : BatchAction → Bool
  | .deadline | .priority | .label => true
  | .complete | .move | .date | .duplicate | .delete => false

/-- Clearing a deadline also clears its start-ahead days, so restoring `deadline` brings `lead_days` back too. -/
def restoreMaskPaths (paths : List String) : List String :=
  if paths.contains "deadline" && !paths.contains "lead_days" then paths ++ ["lead_days"] else paths

def completionUndoPaths : List String :=
  restoreMaskPaths ["due_date", "due_datetime", "due_timezone", "deadline"]

inductive UndoCall where
  | reopenTask
  | undeleteTask
  | deleteCopy
  | updateTask (paths : List String)
  deriving DecidableEq, Repr

def UndoCall.kind : UndoCall → String
  | .reopenTask => "reopen_task"
  | .undeleteTask => "undelete_task"
  | .deleteCopy => "delete_task"
  | .updateTask _ => "update_task"

def UndoCall.paths : UndoCall → List String
  | .updateTask ps => ps
  | _ => []

/-- The topmost selected ancestor of `i` in `s`, or `i` itself when none is selected or `subtree` is false. -/
def coveringRoot (s : State) (selected : List Nat) (subtree : Bool) (i : Nat) : Nat :=
  if subtree && selected.length > 1 then
    (s.above i).foldl (fun root anc => if selected.contains anc then anc else root) i
  else i

/-- Selected tasks deduplicated to written roots in selection order, with the selected IDs each root covers. -/
def coveringGroups (s : State) (selected : List Nat) (subtree : Bool) : List (Nat × List Nat) :=
  let pairs := selected.map fun i => (i, coveringRoot s selected subtree i)
  let roots := selected.filter fun i => pairs.any fun (_, r) => r == i
  roots.map fun r => (r, (pairs.filter fun (_, root) => root == r).map (·.1))

def batchUndoCall (action : BatchAction) (clearDate : Bool) (recurring : Bool) : UndoCall :=
  match action with
  | .complete => if recurring then .updateTask completionUndoPaths else .reopenTask
  | .delete => .undeleteTask
  | .move => .updateTask (restoreMaskPaths ["project_id", "section_id", "parent_id"])
  | .priority => .updateTask (restoreMaskPaths ["priority"])
  | .deadline => .updateTask (restoreMaskPaths ["deadline"])
  | .duplicate => .deleteCopy
  | .label => .updateTask (restoreMaskPaths ["label_ids"])
  | .date =>
    let base := ["due_date", "due_datetime", "due_timezone"]
    .updateTask (restoreMaskPaths (if clearDate then base ++ ["recurrence"] else base))

structure SingleUndoCase where
  name : String
  action : String
  paths : List String := []
  resultCompleted : Bool := false
  expect : Option UndoCall
  deriving DecidableEq, Repr

def singleUndoCases : List SingleUndoCase :=
  [ { name := "edit title", action := "edit", paths := ["title"], expect := some (.updateTask ["title"]) }
  , { name := "edit deadline adds lead_days", action := "edit", paths := ["deadline"],
      expect := some (.updateTask ["deadline", "lead_days"]) }
  , { name := "edit deadline keeps single lead_days", action := "edit", paths := ["deadline", "lead_days"],
      expect := some (.updateTask ["deadline", "lead_days"]) }
  , { name := "complete normal task reopens", action := "complete", resultCompleted := true, expect := some .reopenTask }
  , { name := "complete recurring task restores dates", action := "complete", resultCompleted := false,
      expect := some (.updateTask completionUndoPaths) }
  , { name := "delete undeletes", action := "delete", expect := some .undeleteTask }
  , { name := "reopen offers no undo", action := "reopen", expect := none } ]

structure BatchUndoCase where
  name : String
  parents : List (Option Nat)
  selected : List Nat
  action : BatchAction
  clearDate : Bool := false
  stopAfter : Option Nat := none
  skipped : List Nat := []
  recurring : List Nat := []
  deriving DecidableEq, Repr

def BatchUndoCase.state (c : BatchUndoCase) : State :=
  { tasks := c.parents.mapIdx fun i p => node p i, edges := [] }

def BatchUndoCase.groups (c : BatchUndoCase) : List (Nat × List Nat) :=
  coveringGroups c.state c.selected c.action.subtree

def BatchUndoCase.writtenTargets (c : BatchUndoCase) : List Nat :=
  c.groups.map (·.1)

def BatchUndoCase.undoSteps (c : BatchUndoCase) : List (Nat × UndoCall) :=
  let ran := match c.stopAfter with
    | some k => c.writtenTargets.take k
    | none => c.writtenTargets
  let applied := ran.filter (!c.skipped.contains ·)
  applied.reverse.map fun i => (i, batchUndoCall c.action c.clearDate (c.recurring.contains i))

def batchUndoCases : List BatchUndoCase :=
  [ { name := "single task complete", parents := [none], selected := [0], action := .complete }
  , { name := "parent child grandchild complete collapses to root",
      parents := [none, some 0, some 1], selected := [0, 1, 2], action := .complete }
  , { name := "grandchild before parent and sibling delete reverses newest first",
      parents := [none, some 0, some 1, none], selected := [2, 0, 3], action := .delete }
  , { name := "unselected middle ancestor still collapses subtree move",
      parents := [none, some 0, some 1, none], selected := [2, 0, 3], action := .move }
  , { name := "priority is non-subtree and keeps selection",
      parents := [none, some 0], selected := [0, 1], action := .priority }
  , { name := "deadline is non-subtree and restores lead_days",
      parents := [none, some 0], selected := [0, 1], action := .deadline }
  , { name := "duplicate collapses subtree and deletes copies newest first",
      parents := [none, some 0, none], selected := [0, 1, 2], action := .duplicate }
  , { name := "partial failure undoes only completed prefix newest first",
      parents := [none, none, none], selected := [0, 1, 2], action := .complete, stopAfter := some 2 }
  , { name := "mixed normal and recurring batch completion",
      parents := [none, none], selected := [0, 1], action := .complete, recurring := [1] }
  , { name := "date set restores three schedule fields",
      parents := [none, some 0], selected := [0, 1], action := .date, clearDate := false }
  , { name := "date clear also restores recurrence",
      parents := [none], selected := [0], action := .date, clearDate := true }
  , { name := "label skips already-labeled task in undo",
      parents := [none, none, none], selected := [0, 1, 2], action := .label, skipped := [1] } ]

def undoPlanProblems : List String := Id.run do
  let mut out := []
  for c in batchUndoCases do
    if c.action.subtree && c.writtenTargets != targets c.state c.selected then
      out := out ++ [s!"undo_plan '{c.name}': coveringGroups targets disagree with Cases.targets"]
    if c.action == .complete && c.recurring.isEmpty && c.skipped.isEmpty && c.stopAfter.isNone then
      let expected := c.writtenTargets.reverse.filterMap fun i => undoOf c.state (.complete i true)
      let got := c.undoSteps.map fun (i, _) => Call.reopen i true
      if got != expected then
        out := out ++ [s!"undo_plan '{c.name}': complete undo disagrees with undoOf"]
    if c.action == .delete && c.skipped.isEmpty && c.stopAfter.isNone then
      let expected := c.writtenTargets.reverse.filterMap fun i => undoOf c.state (.delete i true)
      let got := c.undoSteps.map fun (i, _) => Call.undelete i
      if got != expected then
        out := out ++ [s!"undo_plan '{c.name}': delete undo disagrees with undoOf"]
  return out

def qstr (s : String) : String := "\"" ++ s ++ "\""

def strListJson (xs : List String) : String :=
  "[" ++ ",".intercalate (xs.map qstr) ++ "]"

def natListJson (xs : List Nat) : String :=
  "[" ++ ",".intercalate (xs.map toString) ++ "]"

def undoCallJson (u : UndoCall) : String :=
  s!"\{\"call\":{qstr u.kind},\"paths\":{strListJson u.paths}}"

def singleUndoCaseJson (c : SingleUndoCase) : String :=
  let exp := match c.expect with | some u => undoCallJson u | none => "null"
  s!"\{\"name\":{qstr c.name},\"action\":{qstr c.action},\"paths\":{strListJson c.paths}," ++
    s!"\"result_completed\":{c.resultCompleted},\"expect\":{exp}}"

def batchUndoCaseJson (c : BatchUndoCase) : String :=
  let covered := "[" ++ ",".intercalate (c.groups.map fun (r, ids) =>
    s!"\{\"root\":{r},\"ids\":{natListJson ids}}") ++ "]"
  let undo := "[" ++ ",".intercalate (c.undoSteps.map fun (i, u) =>
    s!"\{\"call\":{qstr u.kind},\"task\":{i},\"paths\":{strListJson u.paths}}") ++ "]"
  s!"\{\"name\":{qstr c.name},\"parents\":[" ++ ",".intercalate (c.parents.map opt) ++ "]," ++
    s!"\"selected\":{natListJson c.selected},\"action\":{qstr c.action.name}," ++
    s!"\"clear_date\":{c.clearDate},\"stop_after\":{opt c.stopAfter}," ++
    s!"\"skipped\":{natListJson c.skipped},\"recurring\":{natListJson c.recurring}," ++
    s!"\"targets\":{natListJson c.writtenTargets},\"covered\":{covered}," ++
    s!"\"keeps_selection\":{c.action.keepsSelection},\"undo\":{undo}}"

def undoPlanJson : String :=
  let actions := "[" ++ ",".intercalate (BatchAction.all.map fun a =>
    s!"\{\"action\":{qstr a.name},\"subtree\":{a.subtree},\"keeps_selection\":{a.keepsSelection}}") ++ "]"
  let singles := "[" ++ ",".intercalate (singleUndoCases.map singleUndoCaseJson) ++ "]"
  let batches := "[" ++ ",".intercalate (batchUndoCases.map batchUndoCaseJson) ++ "]"
  s!"\{\"batch_actions\":{actions},\"single_cases\":{singles},\"batch_cases\":{batches}}"

def json : String :=
  "{\"contract\":\"task-lifecycle-v2\",\"answers\":[\"ok\",\"not_found\",\"precondition\",\"conflict\"]," ++
    "\"undo_plan\":" ++ undoPlanJson ++ "," ++
    "\"cases\":[\n" ++ ",\n".intercalate (traces.map caseJson) ++ "\n]}\n"

end Cases

end Contracts.TaskLifecycle

/-! ## The exporter -/

open Contracts.TaskLifecycle.Cases in
/-- `lean --run TaskLifecycle.lean OUT`: writes the cases, after checking the invariants and every Undo on them and
that they catch every broken Worker above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: TaskLifecycle.lean <out.json>"; return 2
  let found := (problems ++ undoPlanProblems).eraseDups
  if !found.isEmpty then
    for p in found do IO.eprintln s!"task-lifecycle-v2 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
