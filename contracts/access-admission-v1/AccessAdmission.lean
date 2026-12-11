/-!
# access-admission: whom an Access token admits to a Worker

Every owner host is behind Cloudflare Access, and every Worker verifies Access's token again with the one shared
verifier (`packages/edge-auth/src/access.ts`, SPEC.md §2): after the signature, its claims and the application's
policy decide whether the request is the owner, a listed service token, or nobody, and the development bypass decides
whether a request skips the token at all. This file states that decision once and proves what it buys:

1. **The interface** (`admit`, `bypass`): for a policy (match mode, audience mode, `nbf` leeway, who is configured)
   and a correctly signed token's claims (as far as the rules tell them apart), the answer `createAccessVerifier`
   gives: the canonical owner, the service token, `not_configured`, or `invalid_token` with the first check that
   refused it; for a request with the bypass flag on, whether it is bypassed, refused, or verified. The verifier's
   test mints a token for every exported case and must give the same answer.
2. **The guarantees**: an admitted token is the right issuer's, for this application (alone, under `exact`), unexpired,
   issued and valid by now, and not a team-wide `org` token (`admitted_claims_hold`, `exact_audience_alone`,
   `org_never_admitted`); the owner is admitted only on the owner's or an alias's printable-ASCII address under the
   app's match mode, with a subject (`owner_needs_owner_address`, `non_ascii_never_owner`, `exact_means_exact`); a
   token without an address is admitted only as a service token the app lists (`service_token_listed`); a
   machine-only policy never admits an address (`machine_only_admits_no_address`); a request that came through
   Cloudflare's edge is never bypassed, and a bypass needs the flag and a local host (`cf_ray_never_bypassed`,
   `bypass_needs_local`).
3. **Teeth**: `main` refuses to write the cases unless each broken verifier in `Flaw` answers differently on one.

Not modelled: the token's bytes (header, encoding, signature, keys), which the verifier's own tests cover, and how a
policy's strings are trimmed and validated beyond who is configured. Times are seconds relative to now. Core library
only.
-/
namespace Contracts.AccessAdmission

/-! ## 1. The interface -/

/-- Who an address belongs to, as configured: the owner, an alias, or someone else. -/
inductive Who where
  | owner | alias | other
  deriving DecidableEq, Repr

/-- How an address is written: as configured, upper-cased, or with a letter swapped for a non-ASCII character that
Unicode lower-casing folds onto it (U+212A KELVIN SIGN for `k`). -/
inductive Style where
  | plain | upper | kelvin
  deriving DecidableEq, Repr

/-- A JSON value where the rules expect a string: the expected kind, or a value of another type. -/
inductive Email where
  | addr (who : Who) (style : Style)
  | notString
  deriving DecidableEq, Repr

/-- A numeric claim: absent, not a number, not finite (`1e999`), or a time relative to now. -/
inductive Num where
  | missing | notNumber | infinite
  | at (offset : Int)
  deriving DecidableEq, Repr

def Num.finite? : Num → Option Int
  | .at t => some t
  | _ => none

/-- `aud`: a string (this application's or another), an array (of this application's and others), or another type. -/
inductive Aud where
  | str (ours : Bool)
  | arr (members : List Bool)
  | other
  deriving DecidableEq, Repr

inductive Sub where
  | text | empty | notString
  deriving DecidableEq, Repr

inductive Name where
  | listed | unlisted | notString
  deriving DecidableEq, Repr

inductive TokenType where
  | app | org
  deriving DecidableEq, Repr

structure Claims where
  issOk : Bool
  aud : Aud
  exp : Num
  iat : Num
  nbf : Num
  type : Option TokenType
  email : Option Email
  sub : Option Sub
  name : Option Name
  deriving DecidableEq, Repr

/-- The policy, as far as the decision reads it: case-insensitive match, exact audience, the `nbf` leeway, and whether
an owner, aliases and service tokens are configured. -/
structure Policy where
  ci : Bool
  exactAud : Bool
  leeway : Nat
  owner : Bool
  aliases : Bool
  tokens : Bool
  deriving DecidableEq, Repr

/-- No owner, no aliases, at least one service token: the policy accepts only those tokens. -/
def Policy.machineOnly (p : Policy) : Bool := !p.owner && !p.aliases && p.tokens

/-- Configured: an owner, or machine-only. -/
def Policy.configured (p : Policy) : Bool := p.owner || p.machineOnly

inductive Detail where
  | issuer | audience | claims | expired | notYetValid | notOwner
  deriving DecidableEq, Repr

def Detail.name : Detail → String
  | .issuer => "issuer" | .audience => "audience" | .claims => "claims" | .expired => "expired"
  | .notYetValid => "not_yet_valid" | .notOwner => "not_owner"

inductive Outcome where
  | owner
  | service
  | notConfigured
  | invalid (d : Detail)
  deriving DecidableEq, Repr

def iatSkew : Int := 60

/-- Broken verifiers the cases must catch; `none` is the rule itself. -/
inductive Flaw where
  | noIssuer | memberUnderExact | expAtNowValid | iatSkewInclusive | nbfNoLeeway | nbfStrict | infiniteOk
  | orgOk | unicodeFold | ciUnderExact | noAliases | subOptional | serviceUnlisted | serviceWithAddress
  | serviceSubAny | audienceFirst | typeFirst | machineOnlyOwner
  | bypassIgnoresCfRay | bypassAnyScheme | bypassBareLocalhost | bypassRefuseVerifies | bypassVerifyRefuses
  deriving DecidableEq, Repr

def lax : Option Flaw → Flaw → Bool
  | none, _ => false
  | some f, x => f == x

@[simp] theorem lax_none (x : Flaw) : lax none x = false := rfl

def audOk (b : Option Flaw) (p : Policy) : Aud → Bool
  | .str ours => ours
  | .arr ms => if p.exactAud && !lax b .memberUnderExact then ms == [true] else ms.contains true
  | .other => false

/-- The first time, audience or type claim that refuses the token (`claimsProblem`). -/
def claimsProblem (b : Option Flaw) (p : Policy) (c : Claims) : Option Detail :=
  if lax b .typeFirst && c.type == some .org then some .claims
  else if lax b .audienceFirst && !audOk b p c.aud then some .audience
  else if !c.issOk && !lax b .noIssuer then some .issuer
  else if !audOk b p c.aud then some .audience
  else
    let fin (n : Num) : Option Int := if lax b .infiniteOk && n == .infinite then some 1000 else n.finite?
    match fin c.exp, fin c.iat with
    | some exp, some iat =>
      if exp < 0 || (exp == 0 && !lax b .expAtNowValid) then some .expired
      else if iat > iatSkew || (iat == iatSkew && !lax b .iatSkewInclusive) then some .notYetValid
      else
        let nbfProblem : Option Detail :=
          match c.nbf with
          | .missing => none
          | n =>
            match fin n with
            | none => some .claims
            | some t =>
              let limit : Int := if lax b .nbfNoLeeway then 0 else p.leeway
              if t > limit || (lax b .nbfStrict && t == limit) then some .notYetValid else none
        match nbfProblem with
        | some d => some d
        | none => if c.type == some .org && !lax b .orgOk then some .claims else none
    | _, _ => some .claims

/-- Whether an address is one the policy admits as the owner. -/
def addressOk (b : Option Flaw) (p : Policy) (who : Who) (style : Style) : Bool :=
  (match who with
   | .owner => p.owner || lax b .machineOnlyOwner
   | .alias => p.aliases && !lax b .noAliases
   | .other => false) &&
  (match style with
   | .plain => true
   | .upper => p.ci || lax b .ciUnderExact
   | .kelvin => p.ci && lax b .unicodeFold)

/-- A token without an address: a service token the app lists, with a string subject if any. -/
def serviceAnswer (b : Option Flaw) (p : Policy) (c : Claims) : Outcome :=
  if !p.tokens && !lax b .serviceUnlisted then .invalid .notOwner
  else match c.name with
  | some .listed => if c.sub == some .notString && !lax b .serviceSubAny then .invalid .claims else .service
  | some .unlisted => if lax b .serviceUnlisted then .service else .invalid .notOwner
  | _ => .invalid .notOwner

/-- A token with an address: the owner's or an alias's, with a subject. -/
def addressAnswer (b : Option Flaw) (p : Policy) (c : Claims) (e : Email) : Outcome :=
  if lax b .serviceWithAddress && c.name == some .listed && p.tokens then .service
  else if !(c.sub == some .text || (lax b .subOptional && c.sub == none)) then .invalid .claims
  else match e with
  | .addr who style => if addressOk b p who style then .owner else .invalid .notOwner
  | .notString => .invalid .notOwner

/-- The verifier's answer for a correctly signed token (`identity`, after the policy check). -/
def admit (b : Option Flaw) (p : Policy) (c : Claims) : Outcome :=
  if !p.configured then .notConfigured
  else match claimsProblem b p c with
  | some d => .invalid d
  | none =>
    match c.email with
    | some e => addressAnswer b p c e
    | none => serviceAnswer b p c

/-! ### The development bypass -/

/-- Where a request was sent: `http://localhost`, `https://localhost`, `http://app.localhost`, `http://.localhost`
(nothing before the dot), or a public host. -/
inductive Host where
  | loopbackHttp | loopbackHttps | dotLocalhost | bareDotLocalhost | publicHost
  deriving DecidableEq, Repr

inductive Hosts where
  | loopbackHttp | dotLocalhost
  deriving DecidableEq, Repr

structure Bypass where
  enabled : Bool
  hosts : Hosts
  refuse : Bool
  deriving DecidableEq, Repr

inductive Step where
  | bypassed | refused | verify
  deriving DecidableEq, Repr

def Step.name : Step → String
  | .bypassed => "bypassed" | .refused => "dev_bypass_refused" | .verify => "verify"

/-- `isLocal`: never through Cloudflare's edge (`cf-ray`), and only the hosts the policy names. -/
def isLocal (b : Option Flaw) (hosts : Hosts) (cfRay : Bool) (h : Host) : Bool :=
  (!cfRay || lax b .bypassIgnoresCfRay) &&
  match hosts with
  | .loopbackHttp => h == .loopbackHttp || (lax b .bypassAnyScheme && h == .loopbackHttps)
  | .dotLocalhost => h == .dotLocalhost || (lax b .bypassBareLocalhost && h == .bareDotLocalhost)

/-- What the verifier does before reading a token: bypass, refuse, or verify the token. -/
def bypass (b : Option Flaw) (v : Bypass) (cfRay : Bool) (h : Host) : Step :=
  if !v.enabled then .verify
  else if isLocal b v.hosts cfRay h then .bypassed
  else if (v.refuse && !lax b .bypassRefuseVerifies) || (!v.refuse && lax b .bypassVerifyRefuses) then .refused
  else .verify

/-! ## 2. The guarantees -/

theorem claimsProblem_none {p : Policy} {c : Claims} (h : claimsProblem none p c = none) :
    c.issOk = true ∧ audOk none p c.aud = true ∧
      (∃ exp, c.exp = .at exp ∧ exp > 0) ∧ (∃ iat, c.iat = .at iat ∧ iat < iatSkew) ∧
      (c.nbf = .missing ∨ ∃ t, c.nbf = .at t ∧ t ≤ p.leeway) ∧ c.type ≠ some .org := by
  unfold claimsProblem at h
  simp only [lax_none, Bool.false_and, Bool.false_eq_true, ite_false, Bool.not_false,
    Bool.and_true, Bool.or_false] at h
  split at h
  · simp at h
  split at h
  · simp at h
  rename_i hiss haud
  simp only [Bool.not_eq_true', Bool.not_eq_false] at hiss haud
  refine ⟨by simpa using hiss, by simpa using haud, ?_⟩
  split at h
  · rename_i exp iat hexp hiat
    have hexp' : c.exp = .at exp := by
      cases hc : c.exp <;> simp_all [Num.finite?]
    have hiat' : c.iat = .at iat := by
      cases hc : c.iat <;> simp_all [Num.finite?]
    split at h
    · simp at h
    rename_i hnexp
    split at h
    · simp at h
    rename_i hniat
    refine ⟨⟨exp, hexp', ?_⟩, ⟨iat, hiat', ?_⟩, ?_⟩
    · simp only [Bool.or_eq_true, decide_eq_true_eq, beq_iff_eq, not_or] at hnexp
      omega
    · simp only [Bool.or_eq_true, decide_eq_true_eq, beq_iff_eq, not_or] at hniat
      omega
    · split at h
      · simp at h
      · rename_i hnbf
        refine ⟨?_, by simpa using h⟩
        revert hnbf
        split
        · intro _
          left
          assumption
        · rename_i n hn hc
          split
          · simp
          · rename_i t ht
            split
            · simp
            · rename_i hlim
              intro _
              right
              refine ⟨t, ?_, ?_⟩
              · cases hcn : c.nbf <;> simp_all [Num.finite?]
              · simp only [decide_eq_true_eq, gt_iff_lt] at hlim
                omega
  · simp at h

/-- An admitted token is the right issuer's, for this application, unexpired, issued and valid by now, and not a
team-wide `org` token. -/
theorem admitted_claims_hold (p : Policy) (c : Claims) (h : admit none p c = .owner ∨ admit none p c = .service) :
    c.issOk = true ∧ audOk none p c.aud = true ∧
      (∃ exp, c.exp = .at exp ∧ exp > 0) ∧ (∃ iat, c.iat = .at iat ∧ iat < iatSkew) ∧
      (c.nbf = .missing ∨ ∃ t, c.nbf = .at t ∧ t ≤ p.leeway) ∧ c.type ≠ some .org := by
  apply claimsProblem_none
  unfold admit at h
  split at h
  · simp at h
  · cases hc : claimsProblem none p c with
    | none => rfl
    | some d => simp [hc] at h

theorem org_never_admitted (p : Policy) (c : Claims) (horg : c.type = some .org) :
    admit none p c ≠ .owner ∧ admit none p c ≠ .service := by
  refine ⟨fun h => ?_, fun h => ?_⟩
  · exact (admitted_claims_hold p c (Or.inl h)).2.2.2.2.2 horg
  · exact (admitted_claims_hold p c (Or.inr h)).2.2.2.2.2 horg

/-- Under `exact`, a token minted for several applications is never admitted. -/
theorem exact_audience_alone (p : Policy) (c : Claims) (hx : p.exactAud = true)
    (h : admit none p c = .owner ∨ admit none p c = .service) : c.aud = .str true ∨ c.aud = .arr [true] := by
  have := (admitted_claims_hold p c h).2.1
  revert this
  cases hc : c.aud with
  | str ours => cases ours <;> simp [audOk]
  | arr ms => simp [audOk, hx]
  | other => simp [audOk]

theorem serviceAnswer_not_owner (p : Policy) (c : Claims) : serviceAnswer none p c ≠ .owner := by
  unfold serviceAnswer
  split
  · simp
  · split
    · split <;> simp
    · simp
    · simp

theorem serviceAnswer_service {p : Policy} {c : Claims} (h : serviceAnswer none p c = .service) :
    p.tokens = true ∧ c.name = some .listed ∧ c.sub ≠ some .notString := by
  unfold serviceAnswer at h
  split at h
  · simp at h
  rename_i htok
  split at h
  · rename_i hname
    split at h
    · simp at h
    rename_i hsub
    exact ⟨by simpa using htok, hname, by simpa using hsub⟩
  · simp at h
  · simp at h

theorem addressAnswer_not_service (p : Policy) (c : Claims) (e : Email) : addressAnswer none p c e ≠ .service := by
  unfold addressAnswer
  simp only [lax_none, Bool.false_and, Bool.false_eq_true, ite_false]
  split
  · simp
  · split
    · split <;> simp
    · simp

theorem addressAnswer_owner {p : Policy} {c : Claims} {e : Email} (h : addressAnswer none p c e = .owner) :
    c.sub = some .text ∧ ∃ who style, e = .addr who style ∧ addressOk none p who style = true := by
  unfold addressAnswer at h
  simp only [lax_none, Bool.false_and, Bool.false_eq_true, ite_false, Bool.or_false] at h
  split at h
  · simp at h
  rename_i hsub
  refine ⟨by simpa using hsub, ?_⟩
  split at h
  · rename_i who style
    split at h
    · rename_i hok
      exact ⟨who, style, rfl, hok⟩
    · simp at h
  · simp at h

theorem admit_answer {p : Policy} {c : Claims} {o : Outcome} (h : admit none p c = o) (ho : o ≠ .notConfigured)
    (hi : ∀ d, o ≠ .invalid d) :
    p.configured = true ∧ claimsProblem none p c = none ∧
      (∀ e, c.email = some e → addressAnswer none p c e = o) ∧ (c.email = none → serviceAnswer none p c = o) := by
  unfold admit at h
  split at h
  · exact absurd h.symm ho
  rename_i hconf
  split at h
  · rename_i d _
    exact absurd h.symm (hi d)
  rename_i hcp
  refine ⟨by simpa using hconf, hcp, ?_, ?_⟩
  · intro e he
    rw [he] at h
    exact h
  · intro he
    rw [he] at h
    exact h

theorem admit_owner {p : Policy} {c : Claims} (h : admit none p c = .owner) :
    p.configured = true ∧ ∃ who style, c.email = some (.addr who style) ∧ c.sub = some .text ∧
      addressOk none p who style = true := by
  obtain ⟨hconf, -, hadd, hsvc⟩ := admit_answer h (by simp) (by simp)
  refine ⟨hconf, ?_⟩
  cases he : c.email with
  | none => exact absurd (hsvc he) (serviceAnswer_not_owner p c)
  | some e =>
    obtain ⟨hsub, who, style, rfl, hok⟩ := addressAnswer_owner (hadd e he)
    exact ⟨who, style, rfl, hsub, hok⟩

/-- The owner is admitted only on the owner's or an alias's address (an alias only when configured), as configured or,
under the case-insensitive mode, upper-cased; never written with a non-ASCII letter; and with a subject. -/
theorem owner_needs_owner_address (p : Policy) (c : Claims) (h : admit none p c = .owner) :
    c.sub = some .text ∧
      ∃ who style, c.email = some (.addr who style) ∧ (who = .owner ∧ p.owner = true ∨ who = .alias ∧ p.aliases = true) ∧
        (style = .plain ∨ style = .upper ∧ p.ci = true) := by
  obtain ⟨-, who, style, he, hsub, hok⟩ := admit_owner h
  refine ⟨hsub, who, style, he, ?_, ?_⟩
  · cases who <;> simp_all [addressOk]
  · cases style <;> cases who <;> simp_all [addressOk]

theorem non_ascii_never_owner (p : Policy) (c : Claims) (who : Who) (he : c.email = some (.addr who .kelvin)) :
    admit none p c ≠ .owner := by
  intro h
  obtain ⟨-, w, s, he', -, hs⟩ := owner_needs_owner_address p c h
  rw [he] at he'
  simp only [Option.some.injEq, Email.addr.injEq] at he'
  obtain ⟨-, rfl⟩ := he'
  rcases hs with h1 | ⟨h1, -⟩ <;> cases h1

/-- Under the exact mode an address is admitted only as configured. -/
theorem exact_means_exact (p : Policy) (c : Claims) (hx : p.ci = false) (h : admit none p c = .owner) :
    ∃ who, c.email = some (.addr who .plain) := by
  obtain ⟨-, who, style, he, -, hs⟩ := owner_needs_owner_address p c h
  rcases hs with rfl | ⟨-, hci⟩
  · exact ⟨who, he⟩
  · rw [hx] at hci; cases hci

/-- A token without an address is admitted only as a service token the app lists, with a string subject if any. -/
theorem service_token_listed (p : Policy) (c : Claims) (h : admit none p c = .service) :
    c.email = none ∧ p.tokens = true ∧ c.name = some .listed ∧ c.sub ≠ some .notString := by
  obtain ⟨-, -, hadd, hsvc⟩ := admit_answer h (by simp) (by simp)
  cases he : c.email with
  | some e => exact absurd (hadd e he) (addressAnswer_not_service p c e)
  | none => exact ⟨rfl, serviceAnswer_service (hsvc he)⟩

/-- A machine-only policy never admits an address. -/
theorem machine_only_admits_no_address (p : Policy) (c : Claims) (hm : p.machineOnly = true) :
    admit none p c ≠ .owner := by
  intro h
  obtain ⟨-, who, style, -, hwho, -⟩ := owner_needs_owner_address p c h
  simp only [Policy.machineOnly, Bool.and_eq_true, Bool.not_eq_true'] at hm
  rcases hwho with ⟨-, ho⟩ | ⟨-, ha⟩
  · rw [hm.1.1] at ho; cases ho
  · rw [hm.1.2] at ha; cases ha

/-- A request that came through Cloudflare's edge is never bypassed. -/
theorem cf_ray_never_bypassed (v : Bypass) (h : Host) : bypass none v true h ≠ .bypassed := by
  unfold bypass
  cases v.enabled <;> simp [isLocal] <;> split <;> simp

/-- A bypass needs the flag, no `cf-ray`, and a host the policy names: plain-http loopback, or a `*.localhost` name. -/
theorem bypass_needs_local (v : Bypass) (cfRay : Bool) (h : Host) (hb : bypass none v cfRay h = .bypassed) :
    v.enabled = true ∧ cfRay = false ∧
      (v.hosts = .loopbackHttp ∧ h = .loopbackHttp ∨ v.hosts = .dotLocalhost ∧ h = .dotLocalhost) := by
  unfold bypass at hb
  cases he : v.enabled <;> cases hc : cfRay <;> cases hh : v.hosts <;> cases h <;>
    simp_all [isLocal] <;> split at hb <;> simp_all

/-! ## 3. The cases -/

namespace Cases

def base : Claims :=
  { issOk := true, aud := .arr [true], exp := .at 600, iat := .at 0, nbf := .at 0, type := none,
    email := some (.addr .owner .plain), sub := some .text, name := none }

def service : Claims := { base with email := none, sub := some .empty, name := some .listed }

/-- Every policy the rule tells apart: match mode, audience mode, leeway, and who is configured (owner and aliases,
owner alone, machine-only, owner with tokens, nobody). -/
def policies : List Policy := Id.run do
  let mut out := []
  for ci in [false, true] do
    for exactAud in [false, true] do
      for leeway in [0, 60] do
        for (owner, aliases, tokens) in [(true, true, false), (true, false, false), (false, false, true),
            (true, true, true), (false, true, false)] do
          let p : Policy := { ci := ci, exactAud := exactAud, leeway := leeway, owner := owner, aliases := aliases,
                              tokens := tokens }
          out := out ++ [p]
  return out

def nums (leeway : Int) : List Num :=
  [.missing, .notNumber, .infinite, .at (-600), .at (-1), .at 0, .at 1, .at 59, .at 60, .at 61, .at 600,
   .at leeway, .at (leeway + 1)]

def emails : List (Option Email) :=
  [none, some .notString] ++
    ([Who.owner, .alias, .other].flatMap fun w => [Style.plain, .upper, .kelvin].map fun s => some (.addr w s))

def auds : List Aud :=
  [.str true, .str false, .arr [], .arr [true], .arr [false], .arr [true, false], .arr [false, true], .arr [true, true],
   .other]

/-- One claim changed at a time, from an owner token and from a service token. -/
def variants (p : Policy) : List Claims :=
  let starts := [base, service]
  starts.flatMap fun s =>
    [s, { s with issOk := false }] ++
    auds.map (fun a => { s with aud := a }) ++
    (nums p.leeway).map (fun n => { s with exp := n }) ++
    (nums p.leeway).map (fun n => { s with iat := n }) ++
    (nums p.leeway).map (fun n => { s with nbf := n }) ++
    [none, some TokenType.app, some .org].map (fun t => { s with type := t }) ++
    emails.map (fun e => { s with email := e }) ++
    [none, some Sub.text, some .empty, some .notString].map (fun x => { s with sub := x }) ++
    [none, some Name.listed, some .unlisted, some .notString].map (fun x => { s with name := x })

/-- Tokens that fail two checks at once: the first one must be the one reported. -/
def pairs : List Claims :=
  [{ base with issOk := false, aud := .str false }, { base with aud := .other, type := some .org },
   { base with exp := .at 0, type := some .org }, { base with iat := .at 61, exp := .at (-1) },
   { base with nbf := .infinite, type := some .org }, { base with exp := .missing, aud := .arr [false] },
   { service with email := some (.addr .owner .plain) }, { service with sub := none },
   { base with sub := none }]

def lcg (n : Nat) : Nat := (n * 1103515245 + 12345) % 2147483648

def pick {α : Type} [Inhabited α] (seed : Nat) (xs : List α) : α × Nat :=
  let s := lcg seed
  (xs.getD ((s / 65536) % xs.length) default, s)

instance : Inhabited Num := ⟨.missing⟩
instance : Inhabited Aud := ⟨.other⟩
instance : Inhabited Policy :=
  ⟨{ ci := false, exactAud := false, leeway := 0, owner := true, aliases := false, tokens := false }⟩

/-- Random tokens, each claim mostly as an admitted token has it. -/
def randomCases (count : Nat) : List (Policy × Claims) := Id.run do
  let mut seed := 20261211
  let mut out := []
  for _ in [0:count] do
    let (p, s1) := pick seed policies
    let (aud, s2) := pick s1 [Aud.arr [true], .arr [true], .str true, .arr [true, false], .str false]
    let (exp, s3) := pick s2 [Num.at 600, .at 600, .at 1, .at 0, .infinite]
    let (iat, s4) := pick s3 [Num.at 0, .at 0, .at 59, .at 60, .missing]
    let (nbf, s5) := pick s4 [Num.at 0, .missing, .at p.leeway, .at (p.leeway + 1), .notNumber]
    let (type, s6) := pick s5 [none, some TokenType.app, none, some .org]
    let (email, s7) := pick s6 (emails ++ [some (.addr .owner .plain), some (.addr .alias .plain)])
    let (sub, s8) := pick s7 [some Sub.text, some .text, some .empty, none, some .notString]
    let (name, s9) := pick s8 [none, some Name.listed, some .unlisted]
    let (iss, s10) := pick s9 [true, true, true, false]
    seed := s10
    let c : Claims := { issOk := iss, aud := aud, exp := exp, iat := iat, nbf := nbf, type := type, email := email,
                        sub := sub, name := name }
    out := out ++ [(p, c)]
  return out

/-- Every variant under every configured policy; an unconfigured policy answers alike whatever the token says. -/
def claimCases : List (Policy × Claims) :=
  policies.flatMap (fun p => (if p.configured then variants p ++ pairs else [base, service]).map fun c => (p, c)) ++
    randomCases 400

def bypassCases : List (Bypass × Bool × Host) := Id.run do
  let mut out := []
  for enabled in [false, true] do
    for hosts in [Hosts.loopbackHttp, .dotLocalhost] do
      for refuse in [false, true] do
        for cfRay in [false, true] do
          for h in [Host.loopbackHttp, .loopbackHttps, .dotLocalhost, .bareDotLocalhost, .publicHost] do
            let v : Bypass := { enabled := enabled, hosts := hosts, refuse := refuse }
            out := out ++ [(v, cfRay, h)]
  return out

def Flaw.all : List Flaw :=
  [.noIssuer, .memberUnderExact, .expAtNowValid, .iatSkewInclusive, .nbfNoLeeway, .nbfStrict, .infiniteOk,
   .orgOk, .unicodeFold, .ciUnderExact, .noAliases, .subOptional, .serviceUnlisted, .serviceWithAddress,
   .serviceSubAny, .audienceFirst, .typeFirst, .machineOnlyOwner,
   .bypassIgnoresCfRay, .bypassAnyScheme, .bypassBareLocalhost, .bypassRefuseVerifies, .bypassVerifyRefuses]

def problems : List String := Id.run do
  let mut out := []
  for f in Flaw.all do
    let claimsCaught := claimCases.any fun (p, c) => admit (some f) p c != admit none p c
    let bypassCaught := bypassCases.any fun (v, r, h) => bypass (some f) v r h != bypass none v r h
    if !claimsCaught && !bypassCaught then out := out ++ [s!"no case catches the broken verifier {repr f}"]
  return out

/-! ### JSON -/

def q (s : String) : String := "\"" ++ s ++ "\""
def obj (fields : List (String × String)) : String :=
  "{" ++ ",".intercalate (fields.map fun (k, v) => q k ++ ":" ++ v) ++ "}"
def arr (xs : List String) : String := "[" ++ ",".intercalate xs ++ "]"
def bool (b : Bool) : String := if b then "true" else "false"

/-- A numeric claim: absent, `"text"` (not a number), `"inf"` (1e999), or the offset from now in seconds. -/
def numJson : Num → Option String
  | .missing => none
  | .notNumber => some (q "text")
  | .infinite => some (q "inf")
  | .at t => some (toString t)

def whoName : Who → String | .owner => "owner" | .alias => "alias" | .other => "other"
def styleName : Style → String | .plain => "plain" | .upper => "upper" | .kelvin => "kelvin"

def emailJson : Email → String
  | .addr w s => obj [("who", q (whoName w)), ("style", q (styleName s))]
  | .notString => q "not_string"

def audJson : Aud → String
  | .str ours => obj [("string", bool ours)]
  | .arr ms => obj [("array", arr (ms.map bool))]
  | .other => q "not_string"

def subName : Sub → String | .text => "text" | .empty => "empty" | .notString => "not_string"
def nameName : Name → String | .listed => "listed" | .unlisted => "unlisted" | .notString => "not_string"
def typeName : TokenType → String | .app => "app" | .org => "org"

def opt (k : String) (v : Option String) : List (String × String) := (v.map fun x => [(k, x)]).getD []

def claimsJson (c : Claims) : String :=
  obj ([("iss_ok", bool c.issOk), ("aud", audJson c.aud)] ++ opt "exp" (numJson c.exp) ++
    opt "iat" (numJson c.iat) ++ opt "nbf" (numJson c.nbf) ++ opt "type" (c.type.map (q ∘ typeName)) ++
    opt "email" (c.email.map emailJson) ++ opt "sub" (c.sub.map (q ∘ subName)) ++
    opt "common_name" (c.name.map (q ∘ nameName)))

def policyJson (p : Policy) : String :=
  obj [("case_insensitive", bool p.ci), ("exact_audience", bool p.exactAud), ("nbf_leeway", toString p.leeway),
    ("owner", bool p.owner), ("aliases", bool p.aliases), ("service_tokens", bool p.tokens)]

def outcomeJson : Outcome → String
  | .owner => q "owner"
  | .service => q "service_token"
  | .notConfigured => q "not_configured"
  | .invalid d => q ("invalid_token:" ++ d.name)

def hostName : Host → String
  | .loopbackHttp => "http://localhost" | .loopbackHttps => "https://localhost"
  | .dotLocalhost => "http://app.localhost" | .bareDotLocalhost => "http://.localhost" | .publicHost => "https://public"

def hostsName : Hosts → String | .loopbackHttp => "loopback-http" | .dotLocalhost => "dot-localhost"

def json : String :=
  let claims := claimCases.map fun (p, c) =>
    obj [("policy", policyJson p), ("claims", claimsJson c), ("answer", outcomeJson (admit none p c))]
  let bypasses := bypassCases.map fun (v, r, h) =>
    obj [("enabled", bool v.enabled), ("hosts", q (hostsName v.hosts)),
      ("when_not_local", q (if v.refuse then "refuse" else "verify")), ("cf_ray", bool r), ("host", q (hostName h)),
      ("answer", q (bypass none v r h).name)]
  "{\"contract\":\"access-admission-v1\",\"iat_skew\":" ++ toString iatSkew ++ ",\"cases\":[\n" ++
    ",\n".intercalate claims ++ "\n],\"bypass\":[\n" ++ ",\n".intercalate bypasses ++ "\n]}\n"

end Cases

end Contracts.AccessAdmission

/-! ## The exporter -/

open Contracts.AccessAdmission.Cases in
/-- `lean --run AccessAdmission.lean OUT`: writes the cases, after checking they catch every broken verifier above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: AccessAdmission.lean <out.json>"; return 2
  let found := problems
  if !found.isEmpty then
    for p in found do IO.eprintln s!"access-admission-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
