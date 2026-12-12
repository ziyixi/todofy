/-!
# The gate: the platform's declarations against backup-retention-v1's premises

`BackupRetention.lean`'s guarantee has premises about the whole platform: every backup cleanup runs the contract's
cases, and every application drilled from copies a cleanup deletes keeps a drill-proven copy. The facts those premises
talk about are never written by hand: on every check, `gate.py` reads them from every app.toml, Storage's
`BACKUP_ROLLING_RETENTION`, `implementations.json` and `exceptions.toml` (`facts.py`), appends them to this file as
`Contracts.Facts`, and appends `platform_holds`: every finding below is waived, and every waiver still needed. A new
application, a changed declaration or a new cleanup is checked the moment it lands; nobody has to remember to update
this file. A waiver names a known gap and why it stays open; `exceptions.toml` only shrinks, because a waiver no
finding needs fails the gate too. Core library only.
-/
namespace Contracts.Platform

/-! ## Facts -/

/-- app.toml `[platform.backup]`: an R2 bucket the application cleans itself, the VPS backup job, or an archive. -/
inductive Source where
  | bucket
  | job
  | archive
  | none
  deriving Repr, DecidableEq

/-- app.toml `[platform.second_copy]`: a Dropbox namespace (`rolling` when Storage's `BACKUP_ROLLING_RETENTION` lets
the application delete old snapshots there), Storage's R2 copy of the VPS job's Dropbox backups, or none. -/
inductive SecondCopy where
  | namespace (rolling : Bool)
  | storage
  | none
  deriving Repr, DecidableEq

/-- app.toml `[platform.restore_drill]`. -/
inductive Drill where
  | storage
  | self
  | pending
  | none
  deriving Repr, DecidableEq

structure App where
  id : String
  stateful : Bool
  backup : Source
  copy : SecondCopy
  drill : Drill
  deriving Repr

/-- Where a registered cleanup deletes: the application's own bucket, or the second copy. -/
inductive Place where
  | bucket
  | copy
  deriving Repr, DecidableEq

/-- One entry of `implementations.json`. -/
structure Impl where
  id : String
  place : Place
  apps : List String
  /-- Complete copies it keeps at least (`KeepsEnough`'s `keep`). -/
  keep : Nat
  /-- It keeps the newest drill-proven copy, and its test checks clause 4 too. -/
  pinsProven : Bool
  /-- Its test reads the contract's `cases.json` and judges every answer. -/
  checked : Bool
  deriving Repr

structure Finding where
  rule : String
  subject : String
  text : String
  deriving Repr

/-- One entry of `exceptions.toml`. -/
structure Waiver where
  rule : String
  subject : String
  deriving Repr, DecidableEq

/-! ## Rules -/

def cleanups (impls : List Impl) (place : Place) (app : String) : List Impl :=
  impls.filter fun i => i.place == place && i.apps.contains app

/-- Every place where an application's copies are deleted has a registered cleanup. -/
def registered (impls : List Impl) (a : App) : List Finding :=
  let need :=
    (if a.stateful && a.backup == .bucket then [(Place.bucket, "its backup bucket")] else []) ++
    (match a.copy with
     | .namespace true | .storage => if a.stateful then [(Place.copy, "its second copy")] else []
     | _ => [])
  need.filterMap fun (place, what) =>
    if (cleanups impls place a.id).isEmpty then
      some { rule := "backup.registered", subject := a.id,
             text := s!"{a.id}: old copies in {what} are deleted, but no cleanup in implementations.json lists it" }
    else none

/-- Every registered cleanup's test runs the contract's cases. -/
def checked (i : Impl) : List Finding :=
  if i.checked then [] else
    [{ rule := "backup.checked", subject := i.id,
       text := s!"{i.id}: its test does not run the contract's cases yet" }]

/-- Deleting at `place` never removes the newest drill-proven copy: nothing is deleted there, or every cleanup there
pins that copy (clause 4, checked by its cases). -/
def keepsProvenAt (impls : List Impl) (a : App) (place : Place) (deletes : Bool) : Bool :=
  !deletes || (cleanups impls place a.id).all (·.pinsProven)

/-- Once a drill passes, a drill-proven copy exists from then on (`Backup.pin_keeps_proven`), so `Backup.Producer`'s
second half and with it `Backup.silent_safe` hold. Every cleanup registered at the place where the application is
drilled must pin its drill-proven copy: a never-deleted second copy elsewhere does not excuse rotating out the copies
that the restore drill actually proves. -/
def keepsProven (impls : List Impl) (a : App) : Bool :=
  !a.stateful ||
    match a.drill with
    | .self => keepsProvenAt impls a .bucket !(cleanups impls .bucket a.id).isEmpty
    | .storage => keepsProvenAt impls a .copy !(cleanups impls .copy a.id).isEmpty
    | .pending | .none => true

def proven (impls : List Impl) (a : App) : List Finding :=
  if keepsProven impls a then [] else
    let place := if a.drill == .self then Place.bucket else Place.copy
    let n := (cleanups impls place a.id).map (·.keep) |>.foldl max 0
    [{ rule := "backup.proven-copy", subject := a.id,
       text := s!"{a.id}: drilled from copies that are rotated out (keeps {n}) without pinning the drill-proven copy; " ++
         s!"after {n} days the drill-proven copy is gone, and a failed drill then leaves no copy known to restore" }]

/-- A stateful application without a drill (or a pending one, which the platform completeness test tracks). -/
def drilled (a : App) : List Finding :=
  if a.stateful && a.drill == .none then
    [{ rule := "backup.drilled", subject := a.id, text := s!"{a.id}: stateful, but no restore drill is declared" }]
  else []

def findings (apps : List App) (impls : List Impl) : List Finding :=
  apps.flatMap (fun a => registered impls a ++ proven impls a ++ drilled a) ++ impls.flatMap checked

def Waiver.covers (w : Waiver) (f : Finding) : Bool := w.rule == f.rule && w.subject == f.subject

/-- Findings no waiver covers. -/
def unwaived (apps : List App) (impls : List Impl) (waivers : List Waiver) : List Finding :=
  (findings apps impls).filter fun f => !waivers.any (·.covers f)

/-- Waivers no finding needs any more: delete them. -/
def stale (apps : List App) (impls : List Impl) (waivers : List Waiver) : List Waiver :=
  waivers.filter fun w => !(findings apps impls).any w.covers

def gate (apps : List App) (impls : List Impl) (waivers : List Waiver) : Bool :=
  (unwaived apps impls waivers).isEmpty && (stale apps impls waivers).isEmpty

/-- With no finding left, every application keeps a drill-proven copy: `silent_safe`'s premise for each of them. -/
theorem gate_keeps_proven (apps : List App) (impls : List Impl) (h : findings apps impls = []) :
    ∀ a ∈ apps, keepsProven impls a = true := by
  intro a ha
  have hp : proven impls a = [] := by
    have : registered impls a ++ proven impls a ++ drilled a = [] := by
      unfold findings at h
      have h1 := List.append_eq_nil_iff.mp h
      exact List.flatMap_eq_nil_iff.mp h1.1 a ha
    simp_all
  unfold proven at hp
  split at hp
  · assumption
  · simp at hp

/-- The findings in plain words, before the gate's theorem says the same: 0 when there are none. -/
def report (apps : List App) (impls : List Impl) (waivers : List Waiver) : IO UInt32 := do
  let open_ := unwaived apps impls waivers
  let unneeded := stale apps impls waivers
  for f in open_ do IO.println s!"{f.rule}: {f.text}"
  for w in unneeded do
    IO.println s!"{w.rule} {w.subject}: exceptions.toml waives this, but nothing needs the waiver now; delete it"
  return if open_.isEmpty && unneeded.isEmpty then 0 else 1

end Contracts.Platform
