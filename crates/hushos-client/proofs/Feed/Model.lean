/-
The change feed of `src/feed.rs`, function for function, as code that runs.

What is left out: the bodies of rows, which rows to open and in what order (what the app wants first, and the
batches), and the list of changes in a report. A session that would open rows goes on to its end at once. `Replay.lean` runs this beside the Rust.
-/
namespace Feed

abbrev Id := Nat

inductive Kind where
  | folder | file | gone
deriving DecidableEq, Repr, Inhabited

/-- `RowShape`. -/
structure Row where
  parent : Option Id
  kind : Kind
  seq : Nat
  trashed : Bool
  epoch : Nat
deriving DecidableEq, Repr, Inhabited

abbrev Rows := Id → Option Row

/-- What a change does to a row: `some none` takes it away. `none`: it doesn't touch it. -/
abbrev Edits := Id → Option (Option Row)

def Rows.edit (rows : Rows) (edits : Edits) : Rows := fun id => (edits id).getD (rows id)

def Edits.then (first second : Edits) : Edits := fun id => second id <|> first id

/-- `MirrorState`. -/
structure Mirror where
  gen : Nat := 0
  cursor : Nat := 0
  whole : Bool := false
  filling : Option Nat := none
deriving DecidableEq, Repr, Inhabited

/-- `Entry`: an item as it is now, or deleted for good. -/
inductive Entry where
  | item (row : Row)
  | tombstone (seq : Nat)
deriving DecidableEq, Repr

def Entry.seq : Entry → Nat
  | .item row => row.seq
  | .tombstone seq => seq

/-- `Page`, as `Page::read` lets it through. -/
structure Page where
  entries : Id → Option Entry
  next : Nat
  more : Bool
  resync : Bool
  /-- The workspace's last change, and the newest deletion no longer in the feed, as of this page. -/
  head : Nat
  dropped : Nat

/-- `MirrorBatch`: the puts and deletes are one `Edits`. -/
structure Batch where
  expect : Mirror
  clear : Bool
  edits : Edits
  next : Mirror

inductive Failure where
  | unreachable | refused | signedOut | storage | malformed | outdated | crowded
deriving DecidableEq, Repr

structure Report where
  reachedHead : Bool
  partly : Bool
  failure : Option Failure
deriving DecidableEq, Repr

inductive Step where
  | readState
  | ask (since : Nat)
  | commit (batch : Batch)
  | readRows
  | finished (report : Report)

inductive Answer where
  | state (mirror : Mirror)
  | page (page : Page)
  | committed
  | moved
  | rows (mirror : Mirror) (rows : Rows)
  | failed (failure : Failure)

/-- `Kept`. -/
structure Kept where
  edits : Edits
  next : Nat
  more : Bool

inductive At where
  | state
  | page
  | commit (kept : Kept) (next : Mirror)
  | clear (next : Mirror)
  | rows
  | prune (markers : Id → Bool)

structure Session where
  «at» : At := .state
  mirror : Mirror := {}
  since : Nat := 0
  follows : Bool := false
  filling : Bool := false
  moves : Nat := 0
  furthest : Nat := 0
  rereads : Nat := 0
  refilled : Bool := false
  /-- This session read the device's rows before asking the server. -/
  early : Bool := false
  reachedHead : Bool := false
  failure : Option Failure := none

structure Pending where
  cursor : Nat
  edits : Edits

/-- `Feed`. -/
structure Feed where
  tree : Rows := fun _ => none
  stand : Option (Nat × Nat) := none
  pending : Option Pending := none
  partly : Bool := false
  unjudged : Bool := false
  vouched : Id → Bool := fun _ => false
  session : Option Session := none

def crowded : Nat := 32

section
-- Every id there may be, for the questions that go through all of them.
variable (ids : List Id)

inductive Ground where
  | top | gone | missing
deriving DecidableEq

/-- `Tree::verdict`, without what it remembers. `left` is how many folders there can be above: past that it is a loop. -/
def climb (tree : Rows) : Nat → Bool → Id → Ground
  | 0, _, _ => .missing
  | left + 1, above, id =>
    match tree id with
    | none => .missing
    | some row =>
      if row.kind = .file ∧ above then .missing
      else if row.kind = .gone then .gone
      else match row.parent with
        | none => .top
        | some parent => climb tree left true parent

/-- `Tree::waiting`: rows whose folder never came. -/
def waiting (tree : Rows) (id : Id) : Bool :=
  match tree id with
  | none => false
  | some row => row.kind ≠ .gone && climb tree (ids.length + 1) false id = .missing

/-- `Tree::empty_markers`: what stands where a folder was, with nothing under it any more. -/
def emptyMarker (tree : Rows) (id : Id) : Bool :=
  match tree id with
  | some row => row.kind = .gone && !ids.any fun other => ((tree other).bind (·.parent)) = some id
  | none => false

def Feed.ask (feed : Feed) (session : Session) : Feed × Step :=
  ({ feed with session := some { session with «at» := .page } }, .ask session.since)

/-- `finish` and `report`. -/
def Feed.finish (feed : Feed) (session : Session) : Feed × Step :=
  ({ feed with session := none },
    .finished { reachedHead := session.reachedHead, partly := feed.partly || feed.stand.isNone, failure := session.failure })

def Feed.failed (feed : Feed) (session : Session) (failure : Failure) : Feed × Step :=
  let reading := session.failure.isSome
  let session := { session with failure := some failure, reachedHead := false }
  if failure = .signedOut ∨ failure = .refused then feed.finish session
  else if feed.stand.isNone ∧ !reading ∧ failure ≠ .storage then
    ({ feed with session := some { session with «at» := .rows } }, .readRows)
  else feed.finish session

/-- Where the tree, with the pages waiting for it, stands. -/
def Feed.own (feed : Feed) : Option (Nat × Nat) :=
  feed.stand.map fun (gen, cursor) => (gen, (feed.pending.map (·.cursor)).getD cursor)

/-- Whether the tree takes the changes as they come, from where it stands. -/
def Feed.follows (feed : Feed) (state : Mirror) : Bool :=
  match feed.own with
  | some (gen, cursor) => gen = state.gen && 0 < cursor && cursor ≤ state.cursor && !feed.partly
  | none => false

def Feed.start (feed : Feed) (session : Session) (state : Mirror) : Feed × Step :=
  let session := { session with mirror := state }
  -- The device first: nothing built yet, and a whole mirror to read.
  if feed.stand.isNone ∧ !session.early ∧ state.whole ∧ 0 < state.cursor then
    ({ feed with session := some { session with «at» := .rows, early := true, reachedHead := false } }, .readRows)
  else if feed.follows state then
    feed.ask { session with follows := true, since := (feed.own.map (·.2)).getD 0, filling := false }
  else
    let filling := state.cursor = 0 || state.filling.isSome
    ({ feed with pending := none } : Feed).ask { session with follows := false, since := state.cursor, filling }

def Feed.clear (feed : Feed) (session : Session) : Feed × Step :=
  let next : Mirror := { gen := session.mirror.gen + 1, cursor := 0, whole := false, filling := none }
  ({ feed with session := some { session with «at» := .clear next } },
    .commit { expect := session.mirror, clear := true, edits := fun _ => none, next })

/-- The pages waiting for the rest of them. -/
def Feed.before (feed : Feed) : Edits := (feed.pending.map (·.edits)).getD fun _ => none

/-- What something is, as far as this process knows. -/
def Feed.kind (feed : Feed) (id : Id) : Option Kind := ((feed.before id).getD (feed.tree id)).map (·.kind)

/-- What an entry does to a row. -/
def Feed.edit (feed : Feed) (id : Id) : Entry → Option Row
  | .item row => some row
  | .tombstone seq =>
    if feed.kind id = some .file then none
    else some { parent := none, kind := .gone, seq, trashed := false, epoch := 0 }

/-- At the end of the feed: markers nothing is under any more are dropped. -/
def Feed.settle (feed : Feed) (session : Session) : Feed × Step :=
  let empty := emptyMarker ids feed.tree
  if ids.any empty then
    ({ feed with session := some { session with «at» := .prune empty } },
      .commit { expect := session.mirror, clear := false, next := session.mirror
                edits := fun id => if empty id then some none else none })
  else feed.finish session

def Feed.judge (feed : Feed) (session : Session) : Feed × Step :=
  let missing := waiting ids feed.tree
  if session.filling ∨ session.refilled then
    ({ feed with vouched := missing, unjudged := false } : Feed).settle ids session
  else if ids.all fun id => !missing id || feed.vouched id then
    ({ feed with unjudged := false } : Feed).settle ids session
  else
    ({ feed with unjudged := true, partly := true } : Feed).clear { session with reachedHead := false }

/-- A page is on disk, by this process or another. -/
def Feed.kept (feed : Feed) (session : Session) (page : Kept) : Feed × Step :=
  if session.follows then
    let edits := feed.before.then page.edits
    if page.more then
      ({ feed with pending := some { cursor := page.next, edits } } : Feed).ask { session with since := page.next }
    else
      ({ feed with pending := none, stand := some (session.mirror.gen, page.next), tree := feed.tree.edit edits } : Feed).judge ids
        { session with since := page.next, reachedHead := true }
  else
    let session := { session with since := session.mirror.cursor }
    if page.more then feed.ask session
    else ({ feed with session := some { session with «at» := .rows, reachedHead := true } }, .readRows)

/-- What of a page is written where `c` is known already. Another process may have kept some of it. -/
def freshOver (c : Nat) (edit : Id → Entry → Option Row) (entries : Id → Option Entry) : Edits := fun id =>
  match entries id with
  | some entry => if c < entry.seq then some (edit id entry) else none
  | none => none

/-- Whether the mirror is as it was at the end of the feed, once this page is on it. -/
def Page.whole (page : Page) (base : Mirror) : Bool :=
  if page.next < base.cursor then base.whole
  else if page.next = base.cursor then base.whole || !page.more
  else !page.more

/-- Where the mirror stands once this page is on it. -/
def Page.over (page : Page) (base : Mirror) : Mirror :=
  { gen := base.gen
    cursor := max base.cursor page.next
    whole := page.whole base
    filling := if page.whole base then none else base.filling <|> (if base.cursor = 0 then some page.head else none) }

/-- Commits what a page adds to the mirror, if anything. -/
def Feed.keep (feed : Feed) (session : Session) (page : Page) : Feed × Step :=
  let kept : Kept := { edits := fun id => (page.entries id).map (feed.edit id), next := page.next, more := page.more }
  let fresh := freshOver session.mirror.cursor feed.edit page.entries
  let next := page.over session.mirror
  if next = session.mirror ∧ ids.all fun id => (fresh id).isNone then feed.kept ids session kept
  else
    ({ feed with session := some { session with «at» := .commit kept next } },
      .commit { expect := session.mirror, clear := false, edits := fresh, next })

/-- A fill from nothing has heard of every deletion of what it holds while none past where it began was dropped. -/
def Session.intact (session : Session) (page : Page) : Bool :=
  session.filling && (session.since = 0 || session.mirror.filling.any (page.dropped ≤ ·))

def Feed.page (feed : Feed) (session : Session) (page : Page) : Feed × Step :=
  if page.resync ∧ !session.intact page then
    if session.follows ∧ session.since < session.mirror.cursor then
      ({ feed with pending := none } : Feed).ask { session with follows := false, since := session.mirror.cursor }
    else feed.clear session
  else feed.keep ids session page

def Feed.moved (feed : Feed) (session : Session) : Feed × Step :=
  let session := { session with moves := session.moves + 1 }
  if crowded < session.moves then feed.failed session .crowded
  else ({ feed with session := some { session with «at» := .state } }, .readState)

def Feed.rows (feed : Feed) (session : Session) (state : Mirror) (rows : Rows) : Feed × Step :=
  if session.early ∧ !session.reachedHead ∧ session.failure = none ∧ !state.whole then feed.start session state
  else if session.reachedHead ∧ !state.whole then
    let session := { session with reachedHead := false, rereads := session.rereads + 1 }
    if crowded < session.rereads then feed.failed session .crowded else feed.start session state
  else if !session.reachedHead ∧ !state.whole ∧ session.failure ≠ some .unreachable then feed.finish session
  else
    let session := { session with mirror := state }
    let feed : Feed := { feed with stand := some (state.gen, state.cursor), partly := !state.whole, pending := none, tree := rows }
    if !session.reachedHead then
      ({ feed with unjudged := true, partly := feed.partly || ids.any (waiting ids rows) } : Feed).finish session
    else feed.judge ids session

def Feed.begin (feed : Feed) : Feed × Step := ({ feed with session := some {} }, .readState)

def Feed.cancel (feed : Feed) : Feed := { feed with session := none }

/-- `Feed::answer`; none for an answer the step didn't ask for. -/
def Feed.answer (feed : Feed) (answer : Answer) : Option (Feed × Step) := do
  let session ← feed.session
  match session.at, answer with
  | .prune _, .failed failure =>
    if failure = .signedOut then return feed.failed session failure
    else return feed.finish { session with failure := some failure }
  | _, .failed failure => return feed.failed session failure
  | .state, .state state => return feed.start session state
  | .page, .page page => return feed.page ids session page
  | .commit page next, .committed =>
    let session := { session with mirror := next }
    let session := if session.furthest < next.cursor then { session with furthest := next.cursor, moves := 0 } else session
    return feed.kept ids session page
  | .commit _ _, .moved => return feed.moved session
  | .clear next, .committed =>
    return ({ feed with pending := none } : Feed).ask
      { session with mirror := next, refilled := true, follows := false, filling := true, since := 0 }
  | .clear _, .moved => return feed.moved session
  | .prune markers, .committed =>
    return ({ feed with tree := fun id => if markers id then none else feed.tree id } : Feed).finish session
  | .prune _, .moved => return feed.finish session
  | .rows, .rows state rows => return feed.rows ids session state rows
  | _, _ => none

end

/-- The mirror on disk, as each app has to keep it. -/
structure Disk where
  state : Mirror := {}
  rows : Rows := fun _ => none

def Disk.commit (disk : Disk) (batch : Batch) : Option Disk :=
  if batch.expect = disk.state then
    let rows : Rows := if batch.clear then fun _ => none else disk.rows
    some { state := batch.next, rows := rows.edit batch.edits }
  else none

/-- Somebody else takes it all away. -/
def Disk.clear (disk : Disk) : Disk := { state := { gen := disk.state.gen + 1 }, rows := fun _ => none }

end Feed
