/-!
# private-name: when public text names the private application, and what a mask must leave

The repository and its Actions logs are public, and the private submodule's application name must not appear in them
(AGENTS.md). Several scanners look for it, each with its own regular expression: the documentation audit, the handoff
check, the merged-branch check's log masking, and the private repository's own deny-list scan. Before this contract
they disagreed: one let the name through when an underscore followed it, and its mask printed such a name in the
public log. This file states, once, what the two levels of "names it" mean and what a mask must do:

1. **The interface.** `contains` (level `substring`): the name in any ASCII case, anywhere, also inside a longer word.
   `mentions` (level `word`): such an occurrence with no ASCII letter or digit right before or right after it, so
   `_`, `-`, `.`, `/`, spaces, punctuation and any non-ASCII character end it. A scanner registered at a level must
   flag a text exactly when its level says. A mask must leave no `contains` occurrence and change nothing in a text
   that has none.
2. **The guarantee** (`masked_passes_both`): a masked text passes both levels, so masking at `substring` is enough
   for every scanner and for the public log.
3. **The cases** (`main`): texts made of pieces, with each piece's answer. The name never appears in this public file
   or in the cases: a piece says which form of the name goes there, and each implementation's test writes its own
   copy of the name in. Context pieces use no letter of the name (the tests check that for the real one), and two
   name pieces are never adjacent, so a text's answers are the same for every name of two or more ASCII letters;
   `main` checks them on a stand-in name against the definitions below, and checks the cases catch every broken
   scanner and mask listed here.

Core library only.
-/
namespace Contracts.PrivateName

/-! ## 1. The interface -/

/-- ASCII lower case: the scanners compare an ASCII name, ignoring case. -/
def fold (cs : List Char) : List Char := cs.map Char.toLower

/-- Where the name starts in the text, in any case (the empty name is excluded by the cases' preconditions). -/
def starts (s n : List Char) : List Nat :=
  (List.range (s.length + 1)).filter fun i => (fold n).isPrefixOf ((fold s).drop i)

/-- No ASCII letter or digit at `i - 1` (or `i` is the start). -/
def openBefore (s : List Char) : Nat → Bool
  | 0 => true
  | j + 1 => !((s[j]?).any Char.isAlphanum)

/-- No ASCII letter or digit at `j` (or `j` is past the end). -/
def openAfter (s : List Char) (j : Nat) : Bool := !((s[j]?).any Char.isAlphanum)

/-- Level `substring`: the name occurs somewhere. -/
def contains (s n : List Char) : Bool := (starts s n).any fun _ => true

/-- Level `word`: the name occurs as a whole word. -/
def mentions (s n : List Char) : Bool :=
  (starts s n).any fun i => openBefore s i && openAfter s (i + n.length)

/-- A scanner's level, and what it must answer. -/
inductive Level
  | word
  | substring
  deriving DecidableEq, Repr

def Level.flags : Level → List Char → List Char → Bool
  | .word, s, n => mentions s n
  | .substring, s, n => contains s n

/-- A mask's interface: nothing left at either level, and a text without the name comes back unchanged. -/
def MaskOk (n before after : List Char) : Prop :=
  contains after n = false ∧ (contains before n = false → after = before)

instance (n b a : List Char) : Decidable (MaskOk n b a) := by unfold MaskOk; infer_instance

/-! ## 2. The guarantee -/

/-- A whole-word occurrence is an occurrence: `word` never flags what `substring` lets through. -/
theorem mentions_contains (s n : List Char) (h : mentions s n = true) : contains s n = true := by
  simp only [mentions, contains, List.any_eq_true] at *
  obtain ⟨i, hi, _⟩ := h
  exact ⟨i, hi, trivial⟩

/-- Text a correct mask wrote passes both levels: the substring scan and every word scan. -/
theorem masked_passes_both (n b a : List Char) (h : MaskOk n b a) (l : Level) : l.flags a n = false := by
  cases l with
  | substring => exact h.1
  | word =>
    show mentions a n = false
    cases hm : mentions a n with
    | false => rfl
    | true => have := mentions_contains a n hm; simp [h.1] at this

/-- Masking cannot be undone into a leak: a mask that met the interface on a text met it at every level. -/
theorem word_clean_of_contains_clean (s n : List Char) (h : contains s n = false) : mentions s n = false := by
  cases hm : mentions s n with
  | false => rfl
  | true => have := mentions_contains s n hm; simp [h] at this

/-! ## 3. The cases -/

namespace Cases

/-- How a piece writes the name: in lower case, upper case, title case, alternating (lower first), or lower with the
last letter upper. -/
inductive Style
  | lower
  | upper
  | title
  | alternating
  | lastUpper
  deriving DecidableEq, Repr

def Style.all : List Style := [.lower, .upper, .title, .alternating, .lastUpper]

def Style.key : Style → String
  | .lower => "lower"
  | .upper => "upper"
  | .title => "title"
  | .alternating => "alternating"
  | .lastUpper => "last-upper"

def Style.apply (st : Style) (n : List Char) : List Char :=
  match st with
  | .lower => n.map Char.toLower
  | .upper => n.map Char.toUpper
  | .title => match n with
    | [] => []
    | c :: cs => c.toUpper :: cs.map Char.toLower
  | .alternating => (n.zipIdx).map fun (c, i) => if i % 2 == 0 then c.toLower else c.toUpper
  | .lastUpper => (n.dropLast.map Char.toLower) ++ (n.getLast?.map Char.toUpper).toList

/-- One piece of a text: context characters, the whole name, the name without its last letter (`head`), without its
first letter (`tail`), or with a context character after its first letter (`split`). -/
inductive Piece
  | lit (s : String)
  | name (st : Style)
  | head (st : Style)
  | tail (st : Style)
  | split (sep : Char) (st : Style)

def Piece.render (n : List Char) : Piece → List Char
  | .lit s => s.toList
  | .name st => st.apply n
  | .head st => st.apply n |>.dropLast
  | .tail st => st.apply n |>.drop 1
  | .split sep st => match st.apply n with
    | [] => [sep]
    | c :: cs => c :: sep :: cs

def render (n : List Char) (t : List Piece) : List Char := (t.map (Piece.render n)).flatten

def Piece.isLit : Piece → Bool
  | .lit _ => true
  | _ => false

/-- The cases' shape: every context piece is non-empty and two name pieces never touch. -/
def wellFormed : List Piece → Bool
  | [] => true
  | p :: rest =>
    (match p with
     | .lit s => !s.isEmpty
     | _ => true) &&
    (match rest with
     | q :: _ => p.isLit || q.isLit
     | [] => true) &&
    wellFormed rest

/-- The context the cases put around the name: nothing, punctuation and spaces, `_`, a digit, ASCII letters in both
cases, a non-ASCII letter and a line break. None is a letter of the stand-in name or of the real one. -/
def contexts : List String := ["", " ", "-", "_", ".", "/", "`", ":", "(", ")", "\n", "7", "x", "X", "é", "k_", "_9"]

/-- The stand-in name `main` checks the cases with. Its letters are not in any context piece. -/
def standIn : List Char := "acme".toList

/-- The pieces' answers, read from the pieces alone: these are what the cases export. -/
def lastChar (p : Option Piece) : Option Char :=
  match p with
  | some (.lit s) => s.toList.getLast?
  | _ => none

def firstChar (p : Option Piece) : Option Char :=
  match p with
  | some (.lit s) => s.toList.head?
  | _ => none

def isOpen (c : Option Char) : Bool := !(c.any Char.isAlphanum)

def containsP (t : List Piece) : Bool := t.any fun
  | .name _ => true
  | _ => false

def mentionsP (t : List Piece) : Bool :=
  (List.range t.length).any fun i =>
    match t[i]? with
    | some (.name _) =>
      isOpen (lastChar (if i == 0 then none else t[i - 1]?)) && isOpen (firstChar t[i + 1]?)
    | _ => false

structure Case where
  id : Nat
  text : List Piece

/-- Every context around the whole name in every style; the broken forms (`head`, `tail`, `split`) in the same
contexts; the name twice; and texts with no name at all. -/
def texts : List (List Piece) := Id.run do
  let mut out : Array (List Piece) := #[]
  let lits (s : String) : List Piece := if s.isEmpty then [] else [.lit s]
  for st in Style.all do
    for pre in contexts do
      for post in contexts do
        out := out.push (lits pre ++ [.name st] ++ lits post)
  for st in [Style.lower, Style.upper, Style.title] do
    for ctx in ["", " ", "_", "x"] do
      out := out.push (lits ctx ++ [.head st] ++ lits ctx)
      out := out.push (lits ctx ++ [.tail st] ++ lits ctx)
      for sep in [' ', '-', '_', '.', '/'] do
        out := out.push (lits ctx ++ [.split sep st] ++ lits ctx)
  -- Twice: a mask must take both, a scanner must look past the first line and past a non-word first one.
  for (a, b) in [(Style.lower, Style.upper), (.title, .lower), (.upper, .alternating)] do
    out := out.push [.name a, .lit " ", .name b]
    out := out.push [.name a, .lit "x\n", .name b]
    out := out.push [.lit "x", .name a, .lit "x, ", .name b, .lit "_"]
    out := out.push [.lit "jj\n", .name a, .lit "\n"]
  for s in ["", " ", "xyz", "jj xx", "k_9 / x-y.z"] do
    out := out.push (lits s)
  return out.toList.filter (fun t => !t.isEmpty)

def cases : List Case := (texts.zipIdx).map fun (t, i) => { id := i, text := t }

/-! ### Broken scanners and masks the cases must catch -/

/-- Word characters as Python's `\w` treats a str: here, any letter or digit, `_` and non-ASCII letters. -/
def isWordChar (c : Char) : Bool := c.isAlphanum || c == '_' || c.toNat > 127

def startsCase (s n : List Char) : List Nat :=
  (List.range (s.length + 1)).filter fun i => n.isPrefixOf (s.drop i)

def wordWith (word : Char → Bool) (s n : List Char) : Bool :=
  (starts s n).any fun i =>
    (match i with | 0 => true | j + 1 => !((s[j]?).any word)) && !((s[i + n.length]?).any word)

def stripSeparators (s : List Char) : List Char := s.filter fun c => c.isAlphanum

/-- Scanners: (name, level they claim, answer). -/
def scanners : List (String × Level × (List Char → List Char → Bool)) :=
  [("ignores case at word level, but not upper/lower", .word, fun s n =>
      (startsCase s n).any fun i => openBefore s i && openAfter s (i + n.length)),
   ("ignores case at substring level, but not upper/lower", .substring, fun s n => !(startsCase s n).isEmpty),
   ("treats _ as part of a word", .word, wordWith fun c => c.isAlphanum || c == '_'),
   ("treats non-ASCII letters as part of a word", .word, wordWith fun c => c.isAlphanum || c.toNat > 127),
   ("uses Python's \\w for word edges", .word, wordWith isWordChar),
   ("flags substrings when it claims words", .word, contains),
   ("flags only words when it claims substrings", .substring, mentions),
   ("drops separators before matching", .substring, fun s n => contains (stripSeparators s) n),
   ("matches the name without its last letter", .substring, fun s n => contains s n.dropLast),
   ("reads only the first line", .substring, fun s n => contains (s.takeWhile (· != '\n')) n)]

/-- Replaces each occurrence, left to right, with `***` (fuel: the text's length). -/
def maskWith (hit : List Char → List Char → Nat → Bool) (n : List Char) : Nat → List Char → List Char → List Char
  | 0, _, rest => rest
  | _ + 1, _, [] => []
  | fuel + 1, full, c :: cs =>
    let pos := full.length - (c :: cs).length
    if hit full n pos then '*' :: '*' :: '*' :: maskWith hit n fuel full ((c :: cs).drop n.length)
    else c :: maskWith hit n fuel full cs

def maskBy (hit : List Char → List Char → Nat → Bool) (n s : List Char) : List Char :=
  maskWith hit n s.length s s

def hitAny (s n : List Char) (i : Nat) : Bool := (fold n).isPrefixOf ((fold s).drop i)

def hitWord (word : Char → Bool) (s n : List Char) (i : Nat) : Bool :=
  hitAny s n i && (match i with | 0 => true | j + 1 => !((s[j]?).any word)) && !((s[i + n.length]?).any word)

/-- The mask the contract means: every occurrence, in any case. -/
def reference (n s : List Char) : List Char := maskBy hitAny n s

def masks : List (String × (List Char → List Char → List Char)) :=
  [("masks only whole words (_ inside a word)", maskBy (hitWord fun c => c.isAlphanum || c == '_')),
   ("masks only whole words (ASCII edges)", maskBy (hitWord Char.isAlphanum)),
   ("masks only the case it was given", maskBy fun s n i => n.isPrefixOf (s.drop i)),
   ("masks only the first occurrence", fun n s =>
      match (starts s n).head? with
      | some i => s.take i ++ "***".toList ++ s.drop (i + n.length)
      | none => s),
   ("replaces the whole text when it finds the name", fun n s => if contains s n then "***".toList else s ++ [' ']),
   ("masks the name without its last letter", fun n s => maskBy hitAny n.dropLast s)]

/-- Problems with the cases themselves: empty when the answers hold on the stand-in and the cases have teeth. -/
def problems : List String := Id.run do
  let mut out := []
  for c in cases do
    let s := render standIn c.text
    if !wellFormed c.text then out := out ++ [s!"case {c.id}: two name pieces touch or a context piece is empty"]
    if containsP c.text != contains s standIn || mentionsP c.text != mentions s standIn then
      out := out ++ [s!"case {c.id}: its answers do not hold on the stand-in"]
    if !decide (MaskOk standIn s (reference standIn s)) then
      out := out ++ [s!"case {c.id}: the reference mask breaks the contract"]
  for (name, level, scan) in scanners do
    if cases.all fun c => let s := render standIn c.text; scan s standIn == level.flags s standIn then
      out := out ++ [s!"no case catches a scanner that {name}"]
  for (name, mask) in masks do
    if cases.all fun c => let s := render standIn c.text; decide (MaskOk standIn s (mask standIn s)) then
      out := out ++ [s!"no case catches a mask that {name}"]
  return out

def jsonString (s : String) : String :=
  "\"" ++ String.join (s.toList.map fun
    | '"' => "\\\""
    | '\\' => "\\\\"
    | '\n' => "\\n"
    | c => c.toString) ++ "\""

def pieceJson : Piece → String
  | .lit s => s!"[\"lit\",{jsonString s}]"
  | .name st => s!"[\"name\",\"{st.key}\"]"
  | .head st => s!"[\"head\",\"{st.key}\"]"
  | .tail st => s!"[\"tail\",\"{st.key}\"]"
  | .split sep st => s!"[\"split\",\"{st.key}\",{jsonString sep.toString}]"

def bool (b : Bool) : String := if b then "true" else "false"

def caseJson (c : Case) : String :=
  "{" ++ s!"\"id\":{c.id},\"text\":[" ++ ",".intercalate (c.text.map pieceJson) ++
    s!"],\"substring\":{bool (containsP c.text)},\"word\":{bool (mentionsP c.text)}" ++ "}"

def json : String :=
  "{\"contract\":\"private-name-v1\",\"levels\":[\"word\",\"substring\"],\"cases\":[\n" ++
    ",\n".intercalate (cases.map caseJson) ++ "\n]}\n"

end Cases

end Contracts.PrivateName

/-! ## The exporter -/

open Contracts.PrivateName.Cases in
/-- `lean --run PrivateName.lean OUT`: writes the cases, after checking their answers on the stand-in name and that they
catch every broken scanner and mask above. -/
def main (args : List String) : IO UInt32 := do
  let [out] := args
    | IO.eprintln "usage: PrivateName.lean <out.json>"; return 2
  let found := problems
  if !found.isEmpty then
    for p in found do IO.eprintln s!"private-name-v1 cases: {p}"
    return 1
  IO.FS.writeFile out json
  return 0
