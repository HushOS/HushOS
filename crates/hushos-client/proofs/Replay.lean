import Feed.Server

/-
Does again what `tests/random.rs` wrote down with `TRACE=<file>`, with the model in place of the Rust, and
stops at the first difference: in a step, in what is on disk, in what a device says it holds at the end of a
session, or in what the server may answer (`Serves`).
-/
open Feed

instance : Inhabited Feed := ⟨{}⟩

structure Run where
  ids : List Id := []
  server : Server := {}
  disk : Disk := {}
  feeds : Array Feed := #[]
  /-- The step each device was last given. -/
  steps : Array (Option Step) := #[]
  /-- The end of a session the Rust has still rows to open in. -/
  opening : Array Bool := #[]

/-- A function worked out once, for every id. The model's are built one over another, and Lean would otherwise
go through all of them, again, at each call. -/
structure Table (α : Type) where
  get : Id → α

def Table.at {α} (held : Array α) (default : α) (id : Id) : α := held.getD id default

@[noinline] def Table.of {α} (ids : List Id) (default : α) (f : Id → α) : Table α :=
  let held := (ids.map f).toArray
  ⟨Table.at held default⟩

def nat! (text : String) : Nat := text.toNat?.getD 999999999
def flag (text : String) : Bool := text = "1"
def ref (text : String) : Option Id := if text = "-" then none else some (nat! text)

def failure? : String → Option Failure
  | "Unreachable" => some .unreachable | "Refused" => some .refused | "SignedOut" => some .signedOut
  | "Storage" => some .storage | "Malformed" => some .malformed | "Crowded" => some .crowded | _ => none
def failureName : Failure → String
  | .unreachable => "Unreachable" | .refused => "Refused" | .signedOut => "SignedOut"
  | .storage => "Storage" | .malformed => "Malformed" | .crowded => "Crowded"

def mirror : List String → Mirror
  | [gen, cursor, whole, filling] => { gen := nat! gen, cursor := nat! cursor, whole := flag whole, filling := ref filling }
  | _ => panic! "a state"
def showMirror (state : Mirror) : String :=
  s!"{state.gen} {state.cursor} {if state.whole then 1 else 0} {(state.filling.map toString).getD "-"}"

def row (text : String) : Id × Row :=
  match text.splitOn "," with
  | [id, parent, kind, seq, trashed, epoch] =>
    (nat! id, { parent := ref parent, kind := if kind = "d" then .folder else if kind = "f" then .file else .gone
                seq := nat! seq, trashed := flag trashed, epoch := nat! epoch })
  | _ => panic! s!"a row: {text}"
def showRow (id : Id) (row : Row) : String :=
  let kind := match row.kind with | .folder => "d" | .file => "f" | .gone => "g"
  s!"{id},{(row.parent.map toString).getD "-"},{kind},{row.seq},{if row.trashed then 1 else 0},{row.epoch}"

def lookup {α} (pairs : List (Id × α)) : Id → Option α := fun id => (pairs.find? (·.1 = id)).map (·.2)

def entry (text : String) : Id × Entry :=
  match text.splitOn "," with
  | [id, seq] => (nat! id, .tombstone (nat! seq))
  | _ => let (id, row) := row text; (id, .item row)

/-- In the order the Rust keeps its ids in: as text, the top folder last. -/
def byName (ids : List Id) : List Id :=
  let name (id : Id) := if id = 0 then "root" else s!"n{id}"
  (ids.toArray.qsort fun a b => name a < name b).toList

def showStep (ids : List Id) : Step → String
  | .readState => "readState"
  -- `PAGE`.
  | .ask since => s!"ask {since} 500"
  | .readRows => "readRows"
  | .finished report =>
    s!"finished {if report.reachedHead then 1 else 0} {if report.partly then 1 else 0} {(report.failure.map failureName).getD "-"}"
  | .commit batch =>
    let ids := byName ids
    let puts := ids.filterMap fun id => match batch.edits id with | some (some row) => some (showRow id row) | _ => none
    let deletes := ids.filterMap fun id => match batch.edits id with | some none => some (toString id) | _ => none
    " ".intercalate ([s!"commit {if batch.clear then 1 else 0} {showMirror batch.expect} {showMirror batch.next}"] ++ puts ++ deletes)

/-- `Tree::place`'s standing. -/
def standing (ids : List Id) (tree : Rows) (id : Id) : String :=
  match climb tree (ids.length + 1) false id with
  | .gone => "Gone"
  | .missing => "Waiting"
  | .top =>
    let rec above (left : Nat) (id : Id) : Bool := match left with
      | 0 => false
      | left + 1 => match (tree id).bind (·.parent) with
        | none => false
        | some parent => ((tree parent).map (·.trashed)).getD false || above left parent
    if ((tree id).map (·.trashed)).getD false then "Trashed" else if above ids.length id then "InTrash" else "Live"

def showTree (ids : List Id) (tree : Rows) : List String :=
  (byName ids).filterMap fun id => (tree id).bind fun row =>
    if row.kind = .gone then none else some s!"{id},{(row.parent.map toString).getD "-"},{row.seq},{standing ids tree id}"

def servesNow (ids : List Id) (server : Server) (since : Nat) (page : Page) : Bool :=
  since ≤ page.next && page.next ≤ server.seq && (page.more || page.next = server.seq) &&
    page.resync = (0 < since && since < server.dropped) &&
    ids.all fun id => page.entries id = (server.items id).bind fun item =>
      if since < item.row.seq ∧ item.row.seq ≤ page.next ∧ item.expired = false then some item.entry else none

def Run.take (run : Run) (app : Nat) (feed : Feed) (step : Option Step) : Run :=
  let tree := Table.of run.ids none feed.tree
  let vouched := Table.of run.ids false feed.vouched
  let pending := feed.pending.map fun held =>
    let edits := Table.of run.ids none held.edits
    { held with edits := edits.get }
  let feed := { feed with tree := tree.get, vouched := vouched.get, pending }
  { run with feeds := run.feeds.set! app feed, steps := run.steps.set! app step }

def Run.answer (run : Run) (app : Nat) (answer : Answer) : IO Run := do
  match run.feeds[app]!.answer run.ids answer with
  | none => throw <| .userError "an answer the model didn't ask for"
  | some (feed, step) => return run.take app feed (some step)

def check (ok : Bool) (what : String) : IO Unit := unless ok do throw <| .userError what

def Run.line (run : Run) (words : List String) : IO Run := do
  match words with
  | ["item", id, parent, kind, seq, trashed, epoch, purged] =>
    let (id, seq) := (nat! id, nat! seq)
    let held : Item := { row := { parent := ref parent, kind := if kind = "d" then .folder else .file, seq, trashed := flag trashed, epoch := nat! epoch }
                         purged := flag purged, purgedAt := run.server.now }
    check (seq = run.server.seq + 1 ∧ ((run.server.items id).all fun was => !was.purged)) "a change the model's server doesn't make"
    return { run with server := { run.server with seq, items := (Table.of run.ids none fun other => if other = id then some held else run.server.items other).get } }
  | ["expired", id] =>
    let id := nat! id
    let some held := run.server.items id | throw <| .userError "nothing to expire"
    check (held.purged ∧ held.purgedAt + keptFor ≤ run.server.now) "a tombstone the model's server still keeps"
    return { run with server := { run.server with
      dropped := max run.server.dropped held.row.seq
      items := (Table.of run.ids none fun other => if other = id then some { held with expired := true } else run.server.items other).get } }
  | ["now", now] => return { run with server := { run.server with now := nat! now } }
  | ["clear"] => return { run with disk := run.disk.clear }
  | ["begin", app, now] =>
    let app := nat! app
    let mut run := run
    while run.feeds.size ≤ app do
      run := { run with feeds := run.feeds.push {}, steps := run.steps.push none, opening := run.opening.push false }
    if run.server.now = 0 then run := { run with server := { run.server with now := nat! now } }
    let (feed, step) := run.feeds[app]!.begin (nat! now)
    return run.take app feed (some step)
  | ["cancel", app] =>
    -- A device that was never used may be given up too.
    let app := nat! app
    if h : app < run.feeds.size then return { run.take app run.feeds[app].cancel none with opening := run.opening.set! app false } else return run
  | "state" :: app :: rest =>
    check (mirror rest = run.disk.state) s!"the disk stands at {showMirror run.disk.state}"
    run.answer (nat! app) (.state run.disk.state)
  | "page" :: app :: since :: next :: more :: resync :: entries =>
    let page : Page := { next := nat! next, more := flag more, resync := flag resync, entries := (Table.of run.ids none (lookup (entries.map entry))).get }
    check (servesNow run.ids run.server (nat! since) page) "a page the model's server doesn't send"
    run.answer (nat! app) (.page page)
  | ["committed", app] =>
    let some (.commit batch) := run.steps[nat! app]! | throw <| .userError "nothing to commit"
    let some disk := run.disk.commit batch | throw <| .userError "the model's disk has moved"
    let rows := Table.of run.ids none disk.rows
    { run with disk := { disk with rows := rows.get } }.answer (nat! app) .committed
  | ["unheard", app] =>
    let some (.commit batch) := run.steps[nat! app]! | throw <| .userError "nothing to commit"
    let some disk := run.disk.commit batch | throw <| .userError "the model's disk has moved"
    let rows := Table.of run.ids none disk.rows
    return { run with disk := { disk with rows := rows.get } }
  | ["moved", app] =>
    let some (.commit batch) := run.steps[nat! app]! | throw <| .userError "nothing to commit"
    check (run.disk.commit batch).isNone "the model's disk hasn't moved"
    run.answer (nat! app) .moved
  | "rows" :: app :: gen :: cursor :: whole :: filling :: rows =>
    check (mirror [gen, cursor, whole, filling] = run.disk.state) s!"the disk stands at {showMirror run.disk.state}"
    let there := (Table.of run.ids none (lookup (rows.map row))).get
    check (run.ids.all fun id => there id = run.disk.rows id) "other rows on disk"
    run.answer (nat! app) (.rows run.disk.state run.disk.rows)
  | ["failed", app, why] =>
    let some why := failure? why | throw <| .userError s!"a failure: {why}"
    run.answer (nat! app) (.failed why)
  | ["opened", app] =>
    check run.opening[nat! app]! "nothing was to be opened"
    return run
  | [">", app, "open"] => return { run with opening := run.opening.set! (nat! app) true }
  | ">" :: app :: step =>
    let app := nat! app
    let some said := run.steps[app]! | throw <| .userError "no step"
    check (showStep run.ids said = " ".intercalate step) s!"the model says: {showStep run.ids said}"
    return { run with opening := run.opening.set! app false }
  | "tree" :: app :: places =>
    let says := showTree run.ids run.feeds[nat! app]!.tree
    check (says = places) s!"the model holds: {says}"
    return run
  | _ => throw <| .userError "a line nobody knows"

def replay (seed : String) (lines : Array String) : IO Unit := do
  let some "end" := lines.back? | throw <| .userError s!"run {seed} is cut off"
  let lines := lines.pop
  let words := lines.map fun line => line.splitOn " "
  -- Every id in it: what was made, and no more.
  let most := words.foldl (fun most line => match line with | ["item", id, _, _, _, _, _, _] => max most (nat! id) | _ => most) 0
  let mut run : Run := { ids := List.range (most + 1) }
  for (line, at_) in words.zipIdx do
    try run ← run.line line catch error =>
      throw <| .userError s!"run {seed}, line {at_ + 1}: {lines[at_]!}\n  {error}"

def main (args : List String) : IO UInt32 := do
  let [path, wanted] := args | do IO.eprintln "replay <trace> <runs in it>"; return 2
  let file ← IO.FS.Handle.mk path .read
  let mut seed := ""
  let mut lines : Array String := #[]
  let mut runs := 0
  let mut steps := 0
  let mut done := false
  while !done do
    let line ← file.getLine
    done := line.isEmpty
    let line := (line.dropEndWhile (· = '\n')).toString
    if done || line.startsWith "run " then
      unless lines.isEmpty do
        replay seed lines
        runs := runs + 1
      seed := (line.drop 4).toString
      lines := #[]
    else
      if line.startsWith "> " then steps := steps + 1
      lines := lines.push line
  unless some runs = wanted.toNat? do
    IO.eprintln s!"{runs} runs, and not {wanted}"
    return 1
  IO.println s!"{runs} runs the same, {steps} steps"
  return 0
