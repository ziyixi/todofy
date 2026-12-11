/-!
# worker-bindings: what a Worker config may bind, and whose name a call through it carries

A Cloudflare service binding is a capability: the Worker that holds it can call the bound entrypoint, and several of
the platform's entrypoints take their caller from the binding's `props`, set in the caller's own config and never
checked again at run time. Home's `OpsAgentApi` takes its role from them, `OpsReportApi` the reporting application,
Model Router's `Inference` the caller whose monthly budget a call spends (model-budget-v1), Storage's `BackupObjects`
the application and namespace it may write, Tasks' `TaskInbox` and Personal MCP's `PrivateActionBridge` the source.
Home's Durable Object trusts the role and clock it is given, and an application's `Ops` entrypoint runs a catalog
operation for whoever binds it. So who may bind what, with which props, is the access boundary, and CI holds every
config to it (`.github/scripts/ops_bindings.py`: this repository's configs in `test_wrangler_configs.py`, the pinned
private checkout's in `private-check.yml`). This file states that rule once and proves what it buys:

1. **The interface**: `publicOk` (this repository's configs: `ops_entrypoint_findings` with `home_only_findings`) and
   `privateOk` (a private checkout's configs: `private_findings` with `surface_findings`), each a verdict per config.
   The checker's test replays the exported worlds (`cases.json`, written by `main` below) and must flag exactly the
   configs each world lists.
2. **The guarantees**: only Personal MCP holds Home's agent entrypoint, with one known role per binding and each role
   once (`agent_api_only_mcp`, `agent_roles_once`); no public config reports as an application (`no_public_report`);
   only Home binds Home's Durable Object or an application's `Ops` entrypoint (`only_home_operates`,
   `private_never_operates`); a private Worker reports only as itself, once, under a name no public Worker has
   (`private_reports_as_itself`, `private_reports_once`); every public entrypoint it binds is a listed one with listed
   props (`private_public_entrypoints_listed`), so, given the named premises below, no call it makes carries a public
   Worker's name (`private_never_poses_as_public`), its model calls spend only private budgets
   (`private_inference_is_private`) and its backups go only to namespaces no public application binds
   (`private_backup_namespaces`); it holds no public bucket and no other Worker's Durable Object
   (`private_state_isolated`) and no binding kind outside the known ones (`private_kinds_closed`).
3. **Teeth**: `main` refuses to write the cases unless each broken checker in `Flaw` flags a different set of configs
   on one world, and unless the base worlds pass.

**Premises** (external facts, checked against this repository by `test_wrangler_configs.py`, never assumed): the
private inference callers (`model-router/worker/src/catalog.ts` PRIVATE_CALLERS), the private source and every
backup pair Storage lists but no public config binds are not public Worker names (`Premises`). The cases use their own
sample callers and source; the test runs the checker with those in place of its constants.

Core library only.
-/
namespace Contracts.WorkerBindings

/-! ## 1. The interface -/

/-- A service binding's props: none, a table of string fields (keys sorted, each once), or a value that is not a
table. -/
inductive Props where
  | none
  | obj (fields : List (String × String))
  | junk (text : String)
  deriving DecidableEq, Repr

structure Service where
  binding : String
  target : String
  entry : Option String
  props : Props
  deriving DecidableEq, Repr

structure DurableObject where
  name : String
  cls : String
  script : Option String
  deriving DecidableEq, Repr

structure Bucket where
  binding : String
  bucket : Option String
  preview : Option String
  deriving DecidableEq, Repr

/-- A Worker config as the checks read it: its path, its `name` (if any), its other top-level keys, and its service,
Durable Object and R2 bindings. -/
structure Config where
  path : String
  name : Option String
  keys : List String
  services : List Service
  dos : List DurableObject
  buckets : List Bucket
  deriving DecidableEq, Repr

def home : String := "home"
def homeState : String := "HomeState"
def agentApi : String := "OpsAgentApi"
def reportApi : String := "OpsReportApi"
def opsEntry : String := "Ops"
def roles : List String := ["agent", "owner"]

/-- Top-level keys that bind nothing (`PLAIN_KEYS`). Any other key but the three binding kinds is a binding a private
Worker may not hold. -/
def plainKeys : List String :=
  ["name", "account_id", "main", "compatibility_date", "compatibility_flags", "keep_names", "minify", "workers_dev",
   "preview_urls", "routes", "assets", "observability", "triggers", "vars", "migrations", "limits", "placement",
   "upload_source_maps", "rules", "find_additional_modules", "base_dir", "no_bundle", "build"]

def bindingKeys : List String := ["services", "r2_buckets", "durable_objects"]

/-- What the public repository owns (`PublicSurface`): its Worker names, its buckets, and Storage's backup pairs
(application, namespace) that no public config binds. -/
structure Surface where
  workers : List String
  buckets : List String
  backupPairs : List (String × String)
  deriving Repr

/-- The private callers Model Router knows and the private source Tasks and Personal MCP accept. -/
structure Policy where
  inference : List String
  source : String
  deriving Repr

/-- Broken checkers the cases must catch; `none` is the rule itself. -/
inductive Flaw where
  | agentAnyConfig | agentAnyTarget | agentExtraProps | agentAnyRole | rolesTwice | reportPublic
  | homeDoByClassOnly | homeDoByScriptOnly | opsAnyone | homeNotExempt
  | privAgent | reportOtherApp | reportAnyTarget | reportTwice | privHomeOnly | privateByName
  | inferenceAnyApp | backupAnyPair | backupAppOnly | sourceAny | homeApiProps | unknownKinds
  | publicBucket | previewUnchecked | emptyBucket | foreignDo | nameUnchecked | unknownTarget
  | privToPrivRejected | ownScriptRejected
  deriving DecidableEq, Repr

/-- Whether the checker under test has flaw `x`. -/
def lax : Option Flaw → Flaw → Bool
  | none, _ => false
  | some f, x => f == x

@[simp] theorem lax_none (x : Flaw) : lax none x = false := rfl

/-- The role a binding's props give Home's agent entrypoint, if they are exactly `role` agent or owner. -/
def roleOk (b : Option Flaw) : Props → Bool
  | .obj [(k, r)] => k == "role" && (roles.contains r || lax b .agentAnyRole)
  | .obj fields => lax b .agentExtraProps && fields.any fun (k, r) => k == "role" && roles.contains r
  | _ => false

def roleOf : Props → Option String
  | .obj fields => fields.lookup "role"
  | _ => none

def agentOk (b : Option Flaw) (mcp : String) (c : Config) (s : Service) : Bool :=
  (c.path == mcp || lax b .agentAnyConfig) && (s.target == home || lax b .agentAnyTarget) && roleOk b s.props

/-- The roles of the config's accepted agent bindings, in order. -/
def validRoles (b : Option Flaw) (mcp : String) (c : Config) : List String :=
  c.services.filterMap fun s => if s.entry == some agentApi && agentOk b mcp c s then roleOf s.props else none

def distinct : List String → Bool
  | [] => true
  | x :: xs => !xs.contains x && distinct xs

/-- Neither Home's Durable Object (its class, or any class of Home's script) nor an application's `Ops` entrypoint. -/
def homeOnlyOk (b : Option Flaw) (c : Config) : Bool :=
  c.dos.all (fun d => (d.cls != homeState || lax b .homeDoByScriptOnly) &&
    (d.script != some home || lax b .homeDoByClassOnly)) &&
  c.services.all fun s => s.entry != some opsEntry || lax b .opsAnyone

/-- A config of this repository: `mcp` is Personal MCP's path, `homePath` Home's. -/
def publicOk (b : Option Flaw) (mcp homePath : String) (c : Config) : Bool :=
  c.services.all (fun s => (s.entry != some reportApi || lax b .reportPublic) &&
    (s.entry != some agentApi || agentOk b mcp c s)) &&
  (distinct (validRoles b mcp c) || lax b .rolesTwice) &&
  ((c.path == homePath && !lax b .homeNotExempt) || homeOnlyOk b c)

/-- The public entrypoints a private Worker named `own` may bind, each with the props it may give
(`public_entrypoints`). -/
def entries (p : Policy) (surf : Surface) (own : Option String) : List ((String × Option String) × List Props) :=
  [(("model-router", some "Inference"), p.inference.map fun a => .obj [("app", a)]),
   (("storage", some "BackupObjects"), surf.backupPairs.map fun (a, n) => .obj [("app", a), ("namespace", n)]),
   (("tasks", some "TaskInbox"), [.obj [("source", p.source)]]),
   (("personal-mcp", some "PrivateActionBridge"), [.obj [("source", p.source)]]),
   ((home, some "HomeApi"), [.none]),
   ((home, some reportApi), match own with
     | some n => [.obj [("app", n)]]
     | none => [])]

def lookupKey (k : String × Option String) : List ((String × Option String) × List Props) → Option (List Props)
  | [] => none
  | (k', v) :: rest => if k = k' then some v else lookupKey k rest

theorem lookupKey_mem {k : String × Option String} {v : List Props} :
    ∀ {l : List ((String × Option String) × List Props)}, lookupKey k l = some v → (k, v) ∈ l
  | [], h => by simp [lookupKey] at h
  | (k', v') :: rest, h => by
    unfold lookupKey at h
    split at h
    · simp_all
    · exact List.mem_cons_of_mem _ (lookupKey_mem h)

theorem not_mem_of_contains {l : List String} {x : String} (h : l.contains x = false) : x ∉ l := fun hm => by
  rw [List.contains_iff_mem.mpr hm] at h
  cases h

/-- What a broken checker accepts beyond the listed props. -/
def laxService (b : Option Flaw) (p : Policy) (surf : Surface) (s : Service) : Bool :=
  match b with
  | none => false
  | some f =>
    match f with
    | .inferenceAnyApp => s.target == "model-router" && s.entry == some "Inference"
    | .backupAnyPair => s.target == "storage" && s.entry == some "BackupObjects"
    | .backupAppOnly =>
      s.target == "storage" && s.entry == some "BackupObjects" &&
        match s.props with
        | .obj [(k, a), (k', _)] => k == "app" && k' == "namespace" && surf.backupPairs.any (·.1 == a)
        | _ => false
    | .sourceAny =>
      (s.target == "tasks" && s.entry == some "TaskInbox" ||
        s.target == "personal-mcp" && s.entry == some "PrivateActionBridge") &&
        match s.props with
        | .obj [(k, _)] => k == "source"
        | _ => false
    | .homeApiProps => s.target == home && s.entry == some "HomeApi"
    -- The rule bans these twice (by name, and by leaving them off the list): a checker that lets them through lacks
    -- both.
    | .privAgent => s.target == home && s.entry == some agentApi
    | .reportOtherApp => s.target == home && s.entry == some reportApi
    | .reportAnyTarget => s.entry == some reportApi
    | _ => let _ := p; false

/-- A private config's service binding: to another private Worker (a name no public Worker has), or to a listed public
entrypoint with listed props. -/
def serviceOk (b : Option Flaw) (p : Policy) (surf : Surface) (names : List String) (own : Option String)
    (s : Service) : Bool :=
  !(names.contains s.target && lax b .privToPrivRejected) &&
  ((names.contains s.target && (!surf.workers.contains s.target || lax b .privateByName)) ||
    (match lookupKey (s.target, s.entry) (entries p surf own) with
     | some ok => ok.contains s.props
     | none => lax b .unknownTarget) ||
    laxService b p surf s)

def bucketNames (k : Bucket) : List String := [k.bucket, k.preview].filterMap id

def bucketOk (b : Option Flaw) (surf : Surface) (k : Bucket) : Bool :=
  (!(bucketNames k).isEmpty || lax b .emptyBucket) &&
  ((if lax b .previewUnchecked then [k.bucket].filterMap id else bucketNames k).all (!surf.buckets.contains ·) ||
    lax b .publicBucket)

def doOk (b : Option Flaw) (own : Option String) (d : DurableObject) : Bool :=
  match d.script with
  | none => true
  | some s => (some s == own && !lax b .ownScriptRejected) || lax b .foreignDo

def nameOk (b : Option Flaw) (surf : Surface) : Option String → Bool
  | some n => (n != "" && !surf.workers.contains n) || lax b .nameUnchecked
  | none => lax b .nameUnchecked

def reportsOk (b : Option Flaw) (c : Config) : Bool :=
  c.services.all (fun s => s.entry != some reportApi ||
    ((s.target == home || lax b .reportAnyTarget) &&
      ((c.name.map fun n => Props.obj [("app", n)]) == some s.props || lax b .reportOtherApp))) &&
  ((c.services.filter (·.entry == some reportApi)).length ≤ 1 || lax b .reportTwice)

/-- A config of a private checkout; `names` are the names of all its configs. -/
def privateOk (b : Option Flaw) (p : Policy) (surf : Surface) (names : List String) (c : Config) : Bool :=
  (homeOnlyOk b c || lax b .privHomeOnly) &&
  c.services.all (fun s => s.entry != some agentApi || lax b .privAgent) &&
  reportsOk b c && nameOk b surf c.name &&
  (c.keys.all (plainKeys.contains ·) || lax b .unknownKinds) &&
  c.services.all (serviceOk b p surf names c.name) &&
  c.buckets.all (bucketOk b surf) &&
  c.dos.all (doOk b c.name)

def publicFlagged (b : Option Flaw) (mcp homePath : String) (cs : List Config) : List String :=
  (cs.filter (!publicOk b mcp homePath ·)).map (·.path)

def privateFlagged (b : Option Flaw) (p : Policy) (surf : Surface) (cs : List Config) : List String :=
  let names := cs.filterMap (·.name)
  (cs.filter (!privateOk b p surf names ·)).map (·.path)

/-! ## 2. The guarantees -/

theorem roleOk_none {props : Props} (h : roleOk none props = true) :
    ∃ r, r ∈ roles ∧ props = .obj [("role", r)] := by
  unfold roleOk at h
  split at h
  · rename_i k r
    simp only [lax_none, Bool.or_false, Bool.and_eq_true, beq_iff_eq] at h
    obtain ⟨rfl, hr⟩ := h
    exact ⟨r, by simpa using hr, rfl⟩
  · simp at h
  · simp at h

/-- Only Personal MCP binds Home's agent entrypoint, of Home, with exactly one known role. -/
theorem agent_api_only_mcp (mcp homePath : String) (c : Config) (h : publicOk none mcp homePath c = true)
    (s : Service) (hs : s ∈ c.services) (he : s.entry = some agentApi) :
    c.path = mcp ∧ s.target = home ∧ ∃ r, r ∈ roles ∧ s.props = .obj [("role", r)] := by
  simp only [publicOk, Bool.and_eq_true, List.all_eq_true] at h
  have hs' := (h.1.1 s hs).2
  simp only [he, bne_self_eq_false, Bool.false_or, agentOk, lax_none, Bool.or_false, Bool.and_eq_true,
    beq_iff_eq] at hs'
  exact ⟨hs'.1.1, hs'.1.2, roleOk_none hs'.2⟩

/-- Each role is bound once. -/
theorem agent_roles_once (mcp homePath : String) (c : Config) (h : publicOk none mcp homePath c = true) :
    distinct (validRoles none mcp c) = true := by
  simp only [publicOk, lax_none, Bool.or_false, Bool.and_eq_true] at h
  exact h.1.2

/-- No public config reports as an application: Home takes the application's name from the props. -/
theorem no_public_report (mcp homePath : String) (c : Config) (h : publicOk none mcp homePath c = true)
    (s : Service) (hs : s ∈ c.services) : s.entry ≠ some reportApi := by
  simp only [publicOk, Bool.and_eq_true, List.all_eq_true] at h
  have := (h.1.1 s hs).1
  simp only [lax_none, Bool.or_false, bne_iff_ne, ne_eq] at this
  exact this

theorem homeOnly_none {c : Config} (h : homeOnlyOk none c = true) :
    (∀ s ∈ c.services, s.entry ≠ some opsEntry) ∧ ∀ d ∈ c.dos, d.cls ≠ homeState ∧ d.script ≠ some home := by
  simp only [homeOnlyOk, lax_none, Bool.or_false, Bool.and_eq_true, List.all_eq_true, bne_iff_ne, ne_eq] at h
  exact ⟨h.2, h.1⟩

/-- Of this repository's configs, only Home's binds Home's Durable Object or an application's `Ops` entrypoint. -/
theorem only_home_operates (mcp homePath : String) (c : Config) (h : publicOk none mcp homePath c = true)
    (hp : c.path ≠ homePath) :
    (∀ s ∈ c.services, s.entry ≠ some opsEntry) ∧ ∀ d ∈ c.dos, d.cls ≠ homeState ∧ d.script ≠ some home := by
  simp only [publicOk, lax_none, Bool.not_false, Bool.and_true, Bool.and_eq_true, Bool.or_eq_true,
    beq_iff_eq] at h
  rcases h.2 with h' | h'
  · exact absurd h' hp
  · exact homeOnly_none h'

theorem privateOk_parts {p : Policy} {surf : Surface} {names : List String} {c : Config}
    (h : privateOk none p surf names c = true) :
    homeOnlyOk none c = true ∧ (∀ s ∈ c.services, s.entry ≠ some agentApi) ∧ reportsOk none c = true ∧
      nameOk none surf c.name = true ∧ (∀ k ∈ c.keys, k ∈ plainKeys) ∧
      (∀ s ∈ c.services, serviceOk none p surf names c.name s = true) ∧
      (∀ k ∈ c.buckets, bucketOk none surf k = true) ∧ ∀ d ∈ c.dos, doOk none c.name d = true := by
  simp only [privateOk, lax_none, Bool.or_false, Bool.and_eq_true, List.all_eq_true, bne_iff_ne, ne_eq,
    List.contains_iff_mem] at h
  obtain ⟨⟨⟨⟨⟨⟨⟨h1, h2⟩, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩, h8⟩ := h
  exact ⟨h1, h2, h3, h4, h5, h6, h7, h8⟩

theorem nameOk_none {surf : Surface} {name : Option String} (h : nameOk none surf name = true) :
    ∃ n, name = some n ∧ n ≠ "" ∧ n ∉ surf.workers := by
  cases name with
  | none => simp [nameOk] at h
  | some n =>
    simp only [nameOk, lax_none, Bool.or_false, Bool.and_eq_true, bne_iff_ne, ne_eq, Bool.not_eq_true'] at h
    exact ⟨n, rfl, h.1, not_mem_of_contains h.2⟩

/-- A private Worker holds neither Home's Durable Object, nor an application's `Ops` entrypoint, nor Home's agent
entrypoint. -/
theorem private_never_operates (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) :
    (∀ s ∈ c.services, s.entry ≠ some opsEntry ∧ s.entry ≠ some agentApi) ∧
      ∀ d ∈ c.dos, d.cls ≠ homeState ∧ d.script ≠ some home := by
  obtain ⟨h1, h2, -⟩ := privateOk_parts h
  have := homeOnly_none h1
  exact ⟨fun s hs => ⟨this.1 s hs, h2 s hs⟩, this.2⟩

/-- A private Worker reports to Home only as itself, under a name that is set, not empty, and no public Worker's. -/
theorem private_reports_as_itself (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) (s : Service) (hs : s ∈ c.services) (he : s.entry = some reportApi) :
    s.target = home ∧ ∃ n, c.name = some n ∧ s.props = .obj [("app", n)] ∧ n ≠ "" ∧ n ∉ surf.workers := by
  obtain ⟨-, -, h3, h4, -⟩ := privateOk_parts h
  obtain ⟨n, hn, hne, hpub⟩ := nameOk_none h4
  simp only [reportsOk, lax_none, Bool.or_false, Bool.and_eq_true, List.all_eq_true] at h3
  have := h3.1 s hs
  simp only [he, bne_self_eq_false, Bool.false_or, Bool.and_eq_true, beq_iff_eq, hn, Option.map_some,
    Option.some.injEq] at this
  exact ⟨this.1, n, hn, this.2.symm, hne, hpub⟩

/-- A private Worker reports once. -/
theorem private_reports_once (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) :
    (c.services.filter (·.entry == some reportApi)).length ≤ 1 := by
  obtain ⟨-, -, h3, -⟩ := privateOk_parts h
  simp only [reportsOk, lax_none, Bool.or_false, Bool.and_eq_true, decide_eq_true_eq] at h3
  exact h3.2

/-- Every public entrypoint a private Worker binds is a listed one, with listed props. -/
theorem private_public_entrypoints_listed (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) (s : Service) (hs : s ∈ c.services) (hpub : s.target ∈ surf.workers) :
    ∃ ok, ((s.target, s.entry), ok) ∈ entries p surf c.name ∧ s.props ∈ ok := by
  obtain ⟨-, -, -, -, -, h6, -⟩ := privateOk_parts h
  have := h6 s hs
  simp only [serviceOk, laxService, lax_none, Bool.and_false, Bool.not_false, Bool.true_and, Bool.or_false,
    Bool.or_eq_true, Bool.and_eq_true, Bool.not_eq_true'] at this
  rcases this with ⟨-, hnot⟩ | hlook
  · exact absurd hpub (not_mem_of_contains hnot)
  · revert hlook
    split
    · rename_i ok hk
      intro hmem
      exact ⟨ok, lookupKey_mem hk, by simpa using hmem⟩
    · simp

/-- Names a callee takes its caller from. -/
def callerNames : Props → List String
  | .obj fields => fields.filterMap fun (k, v) => if k == "app" || k == "source" then some v else none
  | _ => []

/-- The external facts the guarantees below rest on: no private caller, private source or free backup pair is a
public Worker's name. `test_wrangler_configs.py` checks them against this repository. -/
def Premises (p : Policy) (surf : Surface) : Prop :=
  (∀ a ∈ p.inference, a ∉ surf.workers) ∧ p.source ∉ surf.workers ∧ ∀ pr ∈ surf.backupPairs, pr.1 ∉ surf.workers

/-- No call a private Worker makes to a public entrypoint carries a public Worker's name as its caller. -/
theorem private_never_poses_as_public (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (hp : Premises p surf) (h : privateOk none p surf names c = true) (s : Service) (hs : s ∈ c.services)
    (hpub : s.target ∈ surf.workers) : ∀ n ∈ callerNames s.props, n ∉ surf.workers := by
  obtain ⟨ok, hmem, hprops⟩ := private_public_entrypoints_listed p surf names c h s hs hpub
  obtain ⟨-, -, -, h4, -⟩ := privateOk_parts h
  obtain ⟨own, hown, -, hownpub⟩ := nameOk_none h4
  obtain ⟨hinf, hsrc, hpairs⟩ := hp
  rw [hown] at hmem
  simp only [entries, List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at hmem
  intro n hn
  rcases hmem with ⟨-, rfl⟩ | ⟨-, rfl⟩ | ⟨-, rfl⟩ | ⟨-, rfl⟩ | ⟨-, rfl⟩ | ⟨-, rfl⟩
  · obtain ⟨a, ha, heq⟩ := List.mem_map.mp hprops
    rw [← heq] at hn
    simp only [callerNames, List.filterMap_cons, List.filterMap_nil, beq_self_eq_true, Bool.true_or, ite_true,
      List.mem_singleton] at hn
    exact hn ▸ hinf a ha
  · obtain ⟨pr, hpr, heq⟩ := List.mem_map.mp hprops
    rw [← heq] at hn
    simp only [callerNames, List.filterMap_cons, List.filterMap_nil, beq_self_eq_true, Bool.true_or, ite_true,
      List.mem_cons] at hn
    simp (config := { decide := true }) at hn
    exact hn ▸ hpairs pr hpr
  all_goals
    simp only [List.mem_singleton] at hprops
    rw [hprops] at hn
    simp only [callerNames, List.filterMap_cons, List.filterMap_nil, beq_self_eq_true, Bool.or_true, Bool.true_or,
      ite_true, List.mem_singleton, List.not_mem_nil] at hn
  · exact hn ▸ hsrc
  · exact hn ▸ hsrc
  · exact hn ▸ hownpub

/-- A private Worker's model calls spend only a private caller's budget (model-budget-v1 counts a call under the
caller its props name). -/
theorem private_inference_is_private (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) (s : Service) (hs : s ∈ c.services) (ht : s.target = "model-router")
    (he : s.entry = some "Inference") (hpub : "model-router" ∈ surf.workers) :
    ∃ a, a ∈ p.inference ∧ s.props = .obj [("app", a)] := by
  obtain ⟨ok, hmem, hprops⟩ := private_public_entrypoints_listed p surf names c h s hs (ht ▸ hpub)
  rw [ht, he] at hmem
  simp only [entries, List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at hmem
  rcases hmem with ⟨-, rfl⟩ | ⟨h', -⟩ | ⟨h', -⟩ | ⟨h', -⟩ | ⟨h', -⟩ | ⟨h', -⟩
  · obtain ⟨a, ha, heq⟩ := List.mem_map.mp hprops
    exact ⟨a, ha, heq.symm⟩
  all_goals simp [home] at h'

/-- A private Worker writes backups only under a pair Storage lists and no public config binds. -/
theorem private_backup_namespaces (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) (s : Service) (hs : s ∈ c.services) (ht : s.target = "storage")
    (he : s.entry = some "BackupObjects") (hpub : "storage" ∈ surf.workers) :
    ∃ pr, pr ∈ surf.backupPairs ∧ s.props = .obj [("app", pr.1), ("namespace", pr.2)] := by
  obtain ⟨ok, hmem, hprops⟩ := private_public_entrypoints_listed p surf names c h s hs (ht ▸ hpub)
  rw [ht, he] at hmem
  simp only [entries, List.mem_cons, Prod.mk.injEq, List.not_mem_nil, or_false] at hmem
  rcases hmem with ⟨h', -⟩ | ⟨-, rfl⟩ | ⟨h', -⟩ | ⟨h', -⟩ | ⟨h', -⟩ | ⟨h', -⟩
  · simp at h'
  · obtain ⟨pr, hpr, heq⟩ := List.mem_map.mp hprops
    exact ⟨pr, hpr, heq.symm⟩
  all_goals simp [home] at h'

/-- A private Worker holds no public bucket (by either name) and no other Worker's Durable Object. -/
theorem private_state_isolated (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) :
    (∀ k ∈ c.buckets, bucketNames k ≠ [] ∧ ∀ n ∈ bucketNames k, n ∉ surf.buckets) ∧
      ∀ d ∈ c.dos, d.script = none ∨ d.script = c.name := by
  obtain ⟨-, -, -, -, -, -, h7, h8⟩ := privateOk_parts h
  refine ⟨fun k hk => ?_, fun d hd => ?_⟩
  · have := h7 k hk
    simp only [bucketOk, lax_none, Bool.or_false, Bool.false_eq_true, ite_false, Bool.and_eq_true,
      Bool.not_eq_true', List.isEmpty_eq_false_iff, List.all_eq_true] at this
    exact ⟨this.1, fun n hn => not_mem_of_contains (this.2 n hn)⟩
  · have := h8 d hd
    unfold doOk at this
    split at this
    · rename_i hn
      exact Or.inl hn
    · rename_i sc hsc
      simp only [lax_none, Bool.not_false, Bool.and_true, Bool.or_false, beq_iff_eq] at this
      exact Or.inr (hsc.trans this)

/-- A private Worker holds no binding kind outside services, buckets and its own Durable Objects. -/
theorem private_kinds_closed (p : Policy) (surf : Surface) (names : List String) (c : Config)
    (h : privateOk none p surf names c = true) : ∀ k ∈ c.keys, k ∈ plainKeys :=
  (privateOk_parts h).2.2.2.2.1

/-! ## 3. The cases -/

namespace Cases

def svc (binding target : String) (entry : Option String) (props : Props) : Service :=
  { binding, target, entry, props }

def app (a : String) : Props := .obj [("app", a)]
def source (s : String) : Props := .obj [("source", s)]
def role (r : String) : Props := .obj [("role", r)]
def pair (a n : String) : Props := .obj [("app", a), ("namespace", n)]

def mcpPath : String := "personal-mcp/wrangler.toml"
def homePath : String := "home/wrangler.toml"

def homeConfig : Config :=
  { path := homePath, name := some home, keys := ["main", "compatibility_date", "vars", "migrations", "d1_databases"],
    services := [svc "TASKS_OPS" "tasks" (some opsEntry) .none, svc "NEWSLETTER_OPS" "newsletter" (some opsEntry) .none],
    dos := [{ name := "HOME_STATE", cls := homeState, script := none }], buckets := [] }

def mcpConfig : Config :=
  { path := mcpPath, name := some "personal-mcp", keys := ["main", "vars", "kv_namespaces"],
    services := [svc "OPS_AGENT" home (some agentApi) (role "agent"), svc "OPS_OWNER" home (some agentApi) (role "owner"),
      svc "HOME" home (some "HomeApi") .none, svc "TASKS" "tasks" (some "TaskInbox") (source "personal-mcp")],
    dos := [{ name := "SESSIONS", cls := "Sessions", script := none }], buckets := [] }

def newsConfig : Config :=
  { path := "newsletter/wrangler.toml", name := some "newsletter", keys := ["main", "vars"],
    services := [svc "MODELS" "model-router" (some "Inference") (app "newsletter"),
      svc "HOME" home (some "HomeApi") .none],
    dos := [{ name := "LEDGER", cls := "Ledger", script := none }],
    buckets := [{ binding := "DATA", bucket := some "newsletter-data", preview := none }] }

def publicBase : List Config := [homeConfig, mcpConfig, newsConfig]

def addService (c : Config) (s : Service) : Config := { c with services := c.services ++ [s] }
def addDo (c : Config) (d : DurableObject) : Config := { c with dos := c.dos ++ [d] }
def setService (c : Config) (i : Nat) (s : Service) : Config := { c with services := c.services.set i s }

/-- One change to the public base: (index of the config it replaces, the new config). -/
def publicMutations : List (Nat × Config) :=
  let agent := svc "OPS_X" home (some agentApi) (role "agent")
  [(2, addService newsConfig agent),
   (0, addService homeConfig agent),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" "home-copy" (some agentApi) (role "agent"))),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" home (some agentApi) .none)),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" home (some agentApi) (.obj []))),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" home (some agentApi) (role "admin"))),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" home (some agentApi) (.obj [("extra", "x"), ("role", "agent")]))),
   (1, setService mcpConfig 0 (svc "OPS_AGENT" home (some agentApi) (.junk "agent"))),
   (1, setService mcpConfig 1 (svc "OPS_OWNER" home (some agentApi) (role "agent"))),
   (1, addService mcpConfig (svc "OPS_AGENT_2" home (some agentApi) (role "owner"))),
   (2, addService newsConfig (svc "REPORT" home (some reportApi) (app "newsletter"))),
   (1, addService mcpConfig (svc "REPORT" home (some reportApi) (app "personal-mcp"))),
   (0, addService homeConfig (svc "REPORT" home (some reportApi) (app "home"))),
   (2, addDo newsConfig { name := "HOME_STATE", cls := homeState, script := none }),
   (2, addDo newsConfig { name := "HOME_X", cls := "Other", script := some home }),
   (2, addDo newsConfig { name := "HOME_STATE", cls := homeState, script := some home }),
   (2, addService newsConfig (svc "TASKS_OPS" "tasks" (some opsEntry) .none)),
   (1, addService mcpConfig (svc "NEWS_OPS" "newsletter" (some opsEntry) .none)),
   (0, addService homeConfig (svc "MCP_OPS" "personal-mcp" (some opsEntry) .none)),
   (0, addDo homeConfig { name := "HOME_X", cls := "Other", script := some home }),
   (2, addService newsConfig (svc "TASKS" "tasks" none .none)),
   (2, addDo newsConfig { name := "OTHER", cls := "Ledger", script := some "tasks" })]

def surface : Surface :=
  { workers := ["home", "personal-mcp", "model-router", "storage", "tasks", "newsletter"],
    buckets := ["newsletter-data", "tasks-backups"],
    backupPairs := [("private-backup", "private-backup-copies"), ("other-backup", "other-backup-copies")] }

def policy : Policy := { inference := ["inference-a", "inference-b"], source := "source-a" }

def alphaConfig : Config :=
  { path := "alpha/wrangler.toml", name := some "alpha",
    keys := ["main", "compatibility_date", "vars", "migrations", "triggers"],
    services := [svc "REPORT" home (some reportApi) (app "alpha"), svc "HOME" home (some "HomeApi") .none,
      svc "MODELS" "model-router" (some "Inference") (app "inference-a"),
      svc "INBOX" "tasks" (some "TaskInbox") (source "source-a"),
      svc "ACTIONS" "personal-mcp" (some "PrivateActionBridge") (source "source-a"),
      svc "COPIES" "storage" (some "BackupObjects") (pair "private-backup" "private-backup-copies"),
      svc "BETA" "beta" none .none],
    dos := [{ name := "STATE", cls := "AlphaState", script := none }],
    buckets := [{ binding := "DATA", bucket := some "alpha-data", preview := none }] }

def betaConfig : Config :=
  { path := "beta/wrangler.toml", name := some "beta", keys := ["main", "observability"],
    services := [svc "ALPHA" "alpha" (some "Jobs") (app "newsletter"),
      svc "MODELS" "model-router" (some "Inference") (app "inference-b"),
      svc "REPORT" home (some reportApi) (app "beta")],
    dos := [{ name := "STATE", cls := "BetaState", script := some "beta" }],
    buckets := [{ binding := "DATA", bucket := some "beta-data", preview := some "beta-preview" }] }

def privateBase : List Config := [alphaConfig, betaConfig]

def withName (c : Config) (n : Option String) : Config := { c with name := n }
def addKey (c : Config) (k : String) : Config := { c with keys := c.keys ++ [k] }
def addBucket (c : Config) (k : Bucket) : Config := { c with buckets := c.buckets ++ [k] }

/-- One change to the private base: (index of the config it replaces, the new config). -/
def privateMutations : List (Nat × Config) :=
  let a := alphaConfig
  [(0, addService a (svc "OPS_AGENT" home (some agentApi) (role "agent"))),
   (0, setService a 0 (svc "REPORT" home (some reportApi) (app "beta"))),
   (0, setService a 0 (svc "REPORT" home (some reportApi) (app "newsletter"))),
   (0, setService a 0 (svc "REPORT" home (some reportApi) (.obj [("app", "alpha"), ("extra", "x")]))),
   (0, setService a 0 (svc "REPORT" home (some reportApi) .none)),
   (0, setService a 0 (svc "REPORT" "home-copy" (some reportApi) (app "alpha"))),
   (0, addService a (svc "REPORT_2" home (some reportApi) (app "alpha"))),
   (0, addDo a { name := "HOME_STATE", cls := homeState, script := none }),
   (0, addDo a { name := "HOME_X", cls := "Other", script := some home }),
   (0, addDo a { name := "BETA_STATE", cls := "BetaState", script := some "beta" }),
   (0, addDo a { name := "LEDGER", cls := "Ledger", script := some "newsletter" }),
   (0, addDo a { name := "OWN", cls := "AlphaState", script := some "alpha" }),
   (0, addService a (svc "BETA_OPS" "beta" (some opsEntry) .none)),
   (0, setService a 2 (svc "MODELS" "model-router" (some "Inference") (app "newsletter"))),
   (0, setService a 2 (svc "MODELS" "model-router" (some "Inference") .none)),
   (0, setService a 2 (svc "MODELS" "model-router" (some "Inference") (.junk "inference-a"))),
   (0, setService a 2 (svc "MODELS" "model-router" (some "Inference") (app "inference-b"))),
   (0, setService a 3 (svc "INBOX" "tasks" (some "TaskInbox") (source "mail-hero"))),
   (0, setService a 4 (svc "ACTIONS" "personal-mcp" (some "PrivateActionBridge") (source "personal-mcp"))),
   (0, setService a 5 (svc "COPIES" "storage" (some "BackupObjects") (pair "tasks" "tasks-copies"))),
   (0, setService a 5 (svc "COPIES" "storage" (some "BackupObjects") (pair "private-backup" "tasks-copies"))),
   (0, setService a 5 (svc "COPIES" "storage" (some "BackupObjects") (pair "other-backup" "other-backup-copies"))),
   (0, setService a 5 (svc "COPIES" "storage" (some "BackupObjects") (app "private-backup"))),
   (0, setService a 1 (svc "HOME" home (some "HomeApi") (app "alpha"))),
   (0, addService a (svc "TASKS" "tasks" none .none)),
   (0, addService a (svc "TASKS" "tasks" (some "Ops") .none)),
   (0, addService a (svc "ELSEWHERE" "unknown-worker" none .none)),
   (0, addService a (svc "SELF" "alpha" (some "Jobs") (app "tasks"))),
   (0, addBucket a { binding := "NEWS", bucket := some "newsletter-data", preview := none }),
   (0, addBucket a { binding := "NEWS", bucket := some "alpha-more", preview := some "tasks-backups" }),
   (0, addBucket a { binding := "EMPTY", bucket := none, preview := none }),
   (0, addBucket a { binding := "PREVIEW", bucket := none, preview := some "alpha-preview" }),
   (0, addKey a "d1_databases"), (0, addKey a "kv_namespaces"), (0, addKey a "queues"), (0, addKey a "ai"),
   (0, addKey a "env"), (0, addKey a "unsafe"), (0, addKey a "hyperdrive"), (0, addKey a "workflows"),
   (0, addKey a "account_id"), (0, addKey a "assets"),
   (0, withName a none), (0, withName a (some "")), (0, withName a (some "tasks")),
   (0, withName (setService a 0 (svc "REPORT" home (some reportApi) (app "tasks"))) (some "tasks")),
   (1, addService betaConfig (svc "TASKS" "tasks" (some "TaskInbox") (source "mail-hero")))]

/-- A world named `tasks` in the private checkout: beta's binding to `tasks` must still be held to the public list. -/
def impostorWorld : List Config :=
  [withName alphaConfig (some "tasks"),
   { betaConfig with services := [svc "REPORT" home (some reportApi) (app "beta"),
       svc "TASKS" "tasks" (some "TaskInbox") (source "x")] }]

/-! ### Random worlds -/

def lcg (n : Nat) : Nat := (n * 1103515245 + 12345) % 2147483648

structure Gen where
  seed : Nat

def Gen.roll (g : Gen) (n : Nat) : Nat × Gen :=
  let s := lcg g.seed
  ((s / 65536) % (max n 1), { seed := s })

def Gen.pick {α : Type} [Inhabited α] (g : Gen) (xs : List α) : α × Gen :=
  let (i, g) := g.roll xs.length
  (xs.getD i default, g)

instance : Inhabited Service := ⟨svc "" "" none .none⟩
instance : Inhabited DurableObject := ⟨{ name := "", cls := "", script := none }⟩
instance : Inhabited Bucket := ⟨{ binding := "", bucket := none, preview := none }⟩

/-- A pool to draw from: mostly bindings the rule accepts, sometimes one it refuses. -/
structure Pool (α : Type) where
  good : List α
  bad : List α

def Gen.draw {α : Type} [Inhabited α] (g : Gen) (pool : Pool α) : α × Gen :=
  let (r, g) := g.roll 5
  if r == 0 then g.pick pool.bad else g.pick pool.good

def Gen.many {α : Type} [Inhabited α] (g : Gen) (most : Nat) (pool : Pool α) : List α × Gen := Id.run do
  let (n, g0) := g.roll (most + 1)
  let mut g := g0
  let mut out := []
  for _ in [0:n] do
    let (x, g') := g.draw pool
    out := out ++ [x]
    g := g'
  return (out, g)

def publicServices (path : String) : Pool Service :=
  { good := [svc "S" home (some "HomeApi") .none, svc "S" "model-router" (some "Inference") (app "newsletter"),
      svc "S" "tasks" none .none, svc "S" "tasks" (some "TaskInbox") (source "mail-hero"),
      svc "S" "storage" (some "BackupObjects") (pair "tasks" "tasks-copies")] ++
      (if path == homePath then [svc "S" "tasks" (some opsEntry) .none] else []) ++
      (if path == mcpPath then [svc "S" home (some agentApi) (role "agent"), svc "S" home (some agentApi) (role "owner")]
       else []),
    bad := [svc "S" home (some agentApi) (role "agent"), svc "S" home (some agentApi) (role "owner"),
      svc "S" home (some agentApi) (role "admin"), svc "S" home (some agentApi) .none,
      svc "S" home (some agentApi) (.obj [("extra", "x"), ("role", "owner")]),
      svc "S" "home-copy" (some agentApi) (role "agent"), svc "S" home (some reportApi) (app "newsletter"),
      svc "S" "tasks" (some opsEntry) .none] }

def publicDos (path : String) : Pool DurableObject :=
  { good := [{ name := "D", cls := "Ledger", script := none }, { name := "D", cls := "Sessions", script := none },
      { name := "D", cls := "Ledger", script := some "newsletter" }] ++
      (if path == homePath then [{ name := "D", cls := homeState, script := none }] else []),
    bad := [{ name := "D", cls := homeState, script := none }, { name := "D", cls := homeState, script := some home },
      { name := "D", cls := "Ledger", script := some home }] }

def privateServices (own other : String) : Pool Service :=
  { good := [svc "S" home (some reportApi) (app own), svc "S" home (some "HomeApi") .none,
      svc "S" "model-router" (some "Inference") (app "inference-a"),
      svc "S" "model-router" (some "Inference") (app "inference-b"),
      svc "S" "tasks" (some "TaskInbox") (source "source-a"),
      svc "S" "personal-mcp" (some "PrivateActionBridge") (source "source-a"),
      svc "S" "storage" (some "BackupObjects") (pair "private-backup" "private-backup-copies"),
      svc "S" other (some "Jobs") (app "newsletter"), svc "S" other none .none, svc "S" own none .none],
    bad := [svc "S" home (some reportApi) (app other), svc "S" "home-copy" (some reportApi) (app own),
      svc "S" home (some "HomeApi") (app own), svc "S" "model-router" (some "Inference") (app "newsletter"),
      svc "S" "model-router" (some "Inference") .none, svc "S" "tasks" (some "TaskInbox") (source "mail-hero"),
      svc "S" "personal-mcp" (some "PrivateActionBridge") (source "x"),
      svc "S" "storage" (some "BackupObjects") (pair "tasks" "tasks-copies"),
      svc "S" "storage" (some "BackupObjects") (pair "private-backup" "tasks-copies"),
      svc "S" "tasks" none .none, svc "S" "unknown-worker" none .none, svc "S" other (some opsEntry) .none,
      svc "S" home (some agentApi) (role "agent")] }

def privateDos (own other : String) : Pool DurableObject :=
  { good := [{ name := "D", cls := "Own", script := none }, { name := "D", cls := "Own", script := some own }],
    bad := [{ name := "D", cls := "Own", script := some other }, { name := "D", cls := homeState, script := none },
      { name := "D", cls := "Other", script := some home }] }

def privateBuckets : Pool Bucket :=
  { good := [{ binding := "B", bucket := some "own-data", preview := none },
      { binding := "B", bucket := some "own-data", preview := some "own-preview" },
      { binding := "B", bucket := none, preview := some "own-x" }],
    bad := [{ binding := "B", bucket := some "newsletter-data", preview := none },
      { binding := "B", bucket := some "own-data", preview := some "tasks-backups" },
      { binding := "B", bucket := none, preview := none }] }

def keys : Pool String :=
  { good := ["main", "vars", "migrations", "triggers", "observability", "compatibility_flags"],
    bad := ["d1_databases", "kv_namespaces", "queues", "ai", "env", "unsafe"] }

def privateNames : Pool (Option String) :=
  { good := [some "alpha", some "beta", some "gamma"], bad := [some "tasks", some "", none] }

/-- Binding names: `S0`, `S1`, ... in the order they were drawn. -/
def renumberServices (xs : List Service) : List Service :=
  (List.range xs.length).zip xs |>.map fun (i, s) => { s with binding := s!"{s.binding}{i}" }

def renumberDos (xs : List DurableObject) : List DurableObject :=
  (List.range xs.length).zip xs |>.map fun (i, d) => { d with name := s!"{d.name}{i}" }

def renumberBuckets (xs : List Bucket) : List Bucket :=
  (List.range xs.length).zip xs |>.map fun (i, k) => { k with binding := s!"{k.binding}{i}" }

def Gen.publicConfig (g : Gen) (path : String) (name : String) : Config × Gen :=
  let (services, g) := g.many 3 (publicServices path)
  let (dos, g) := g.many 2 (publicDos path)
  let (ks, g) := g.many 3 keys
  ({ path := path, name := some name, keys := ks, services := renumberServices services, dos := renumberDos dos,
     buckets := [] }, g)

def Gen.publicWorld (g : Gen) : List Config × Gen := Id.run do
  let (h, g) := g.publicConfig homePath home
  let (m, g) := g.publicConfig mcpPath "personal-mcp"
  let (extra, g0) := g.roll 3
  let mut g := g0
  let mut out := [h, m]
  for i in [0:extra] do
    let (c, g') := g.publicConfig s!"public-{i}/wrangler.toml" s!"public-{i}"
    out := out ++ [c]
    g := g'
  return (out, g)

def Gen.privateWorld (g : Gen) : List Config × Gen := Id.run do
  let (n, g0) := g.roll 3
  let mut g := g0
  let mut out : List Config := []
  for i in [0:n + 1] do
    let (name, g1) := g.draw privateNames
    let (other, g2) := g1.pick ["alpha", "beta", "gamma"]
    let own := name.getD "alpha"
    let (services, g3) := g2.many 3 (privateServices own other)
    let (dos, g4) := g3.many 2 (privateDos own other)
    let (buckets, g5) := g4.many 2 privateBuckets
    let (ks, g6) := g5.many 3 keys
    let c : Config := { path := s!"private-{i}/wrangler.toml", name := name, keys := ks,
                        services := renumberServices services, dos := renumberDos dos,
                        buckets := renumberBuckets buckets }
    out := out ++ [c]
    g := g6
  return (out, g)

/-! ### Worlds and their verdicts -/

inductive World where
  | pub (configs : List Config)
  | priv (configs : List Config)

def World.flagged (b : Option Flaw) : World → List String
  | .pub cs => publicFlagged b mcpPath homePath cs
  | .priv cs => privateFlagged b policy surface cs

def worlds : List World := Id.run do
  let mut out : List World := [.pub publicBase, .priv privateBase, .priv impostorWorld]
  for (i, c) in publicMutations do
    out := out ++ [.pub (publicBase.set i c)]
  for (i, c) in privateMutations do
    out := out ++ [.priv (privateBase.set i c)]
  let mut g : Gen := { seed := 20261211 }
  for _ in [0:200] do
    let (cs, g') := g.publicWorld
    out := out ++ [.pub cs]
    g := g'
  for _ in [0:300] do
    let (cs, g') := g.privateWorld
    out := out ++ [.priv cs]
    g := g'
  return out

def Flaw.all : List Flaw :=
  [.agentAnyConfig, .agentAnyTarget, .agentExtraProps, .agentAnyRole, .rolesTwice, .reportPublic,
   .homeDoByClassOnly, .homeDoByScriptOnly, .opsAnyone, .homeNotExempt,
   .privAgent, .reportOtherApp, .reportAnyTarget, .reportTwice, .privHomeOnly, .privateByName,
   .inferenceAnyApp, .backupAnyPair, .backupAppOnly, .sourceAny, .homeApiProps, .unknownKinds,
   .publicBucket, .previewUnchecked, .emptyBucket, .foreignDo, .nameUnchecked, .unknownTarget,
   .privToPrivRejected, .ownScriptRejected]

def problems : List String := Id.run do
  let mut out := []
  if !((World.pub publicBase).flagged none).isEmpty then out := out ++ ["the public base world is flagged"]
  if !((World.priv privateBase).flagged none).isEmpty then out := out ++ ["the private base world is flagged"]
  for f in Flaw.all do
    if worlds.all fun w => w.flagged (some f) == w.flagged none then
      out := out ++ [s!"no case catches the broken checker {repr f}"]
  return out

/-! ### JSON -/

def q (s : String) : String := "\"" ++ s ++ "\""
def strs (xs : List String) : String := "[" ++ ",".intercalate (xs.map q) ++ "]"
def obj (fields : List (String × String)) : String :=
  "{" ++ ",".intercalate (fields.map fun (k, v) => q k ++ ":" ++ v) ++ "}"

def propsJson : Props → Option String
  | .none => none
  | .obj fields => some (obj (fields.map fun (k, v) => (k, q v)))
  | .junk text => some (q text)

def serviceJson (s : Service) : String :=
  obj ([("binding", q s.binding), ("service", q s.target)] ++ (s.entry.map fun e => [("entrypoint", q e)]).getD [] ++
    ((propsJson s.props).map fun p => [("props", p)]).getD [])

def doJson (d : DurableObject) : String :=
  obj ([("name", q d.name), ("class_name", q d.cls)] ++ (d.script.map fun s => [("script_name", q s)]).getD [])

def bucketJson (k : Bucket) : String :=
  obj ([("binding", q k.binding)] ++ (k.bucket.map fun n => [("bucket_name", q n)]).getD [] ++
    (k.preview.map fun n => [("preview_bucket_name", q n)]).getD [])

def configJson (c : Config) : String :=
  obj ((c.name.map fun n => [("name", q n)]).getD [] ++ c.keys.eraseDups.map (fun k => (k, "{}")) ++
    (if c.services.isEmpty then [] else [("services", "[" ++ ",".intercalate (c.services.map serviceJson) ++ "]")]) ++
    (if c.dos.isEmpty then [] else
      [("durable_objects", obj [("bindings", "[" ++ ",".intercalate (c.dos.map doJson) ++ "]")])]) ++
    (if c.buckets.isEmpty then [] else [("r2_buckets", "[" ++ ",".intercalate (c.buckets.map bucketJson) ++ "]")]))

def configsJson (cs : List Config) : String := obj (cs.map fun c => (c.path, configJson c))

def World.json (id : Nat) : World → String
  | .pub cs => obj [("id", toString id), ("side", q "public"), ("personal_mcp", q mcpPath), ("home", q homePath),
      ("configs", configsJson cs), ("flagged", strs (publicFlagged none mcpPath homePath cs))]
  | .priv cs => obj [("id", toString id), ("side", q "private"), ("configs", configsJson cs),
      ("flagged", strs (privateFlagged none policy surface cs))]

def json : String :=
  let cases := (List.range worlds.length).zip worlds |>.map fun (i, w) => w.json i
  "{\"contract\":\"worker-bindings-v1\",\"constants\":" ++
    obj [("home", q home), ("home_state", q homeState), ("plain_keys", strs plainKeys),
      ("binding_keys", strs bindingKeys)] ++
    ",\"surface\":" ++ obj [("workers", strs surface.workers), ("buckets", strs surface.buckets),
      ("backup_pairs", "[" ++ ",".intercalate (surface.backupPairs.map fun (a, n) => strs [a, n]) ++ "]")] ++
    ",\"policy\":" ++ obj [("inference", strs policy.inference), ("source", q policy.source)] ++
    ",\"cases\":[\n" ++ ",\n".intercalate cases ++ "\n]}\n"

end Cases

end Contracts.WorkerBindings

/-! ## The exporter -/

open Contracts.WorkerBindings.Cases in
/-- `lean --run WorkerBindings.lean OUT`: writes the cases, after checking they catch every broken checker above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: WorkerBindings.lean <out.json>"; return 2
  let found := problems
  if !found.isEmpty then
    for p in found do IO.eprintln s!"worker-bindings-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
