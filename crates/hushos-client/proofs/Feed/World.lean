import Feed.Page

/-
One workspace: the server, the mirror on one disk, and any number of processes over it, each at any step.
Everything that may happen is here, in any order: the server changes, a process begins, is given up or starts
again from nothing, a step is done or fails, a write lands and nobody hears of it, the mirror is cleared.
-/
namespace Feed

/-- How long a session lasts at most. The crate says "shorter than that", and this is how much: what the 90 days
of a tombstone leave after the 30 a fill may go on for. -/
def sessionFor : Nat := 60 * day

/-- A process. `began` and `asked` are for the proofs alone: how far the server was when its session began, and
the time of the last page it was sent. -/
structure Proc where
  feed : Feed := {}
  step : Option Step := none
  began : Nat := 0
  asked : Nat := 0

/-- `born` and `filled` are for the proofs alone: how far the server was when the mirror was last cleared, and the
time the first page after that was sent. -/
structure Mirrored where
  disk : Disk := {}
  born : Nat := 0
  filled : Nat := 0

structure World where
  server : Server := {}
  mirrored : Mirrored := {}
  procs : Nat → Proc := fun _ => {}

/-- One transaction, if the mirror stands where the batch expects. -/
def Mirrored.commit (mirrored : Mirrored) (server : Server) (asked : Nat) (batch : Batch) : Option Mirrored :=
  (mirrored.disk.commit batch).map fun disk =>
    { disk
      born := if batch.clear then server.seq else mirrored.born
      filled := if batch.expect.cursor = 0 then asked else mirrored.filled }

def Mirrored.wipe (mirrored : Mirrored) (server : Server) : Mirrored :=
  { mirrored with disk := mirrored.disk.clear, born := server.seq }

/-- How a step can go, and what it leaves on disk. -/
inductive Reply (server : Server) (mirrored : Mirrored) (asked : Nat) : Step → Answer → Mirrored → Prop where
  | state : Reply server mirrored asked .readState (.state mirrored.disk.state) mirrored
  | page (since) (page) (serves : Serves server since page) : Reply server mirrored asked (.ask since) (.page page) mirrored
  | committed (batch) (after) (wrote : mirrored.commit server asked batch = some after) :
      Reply server mirrored asked (.commit batch) .committed after
  | moved (batch) (other : mirrored.commit server asked batch = none) : Reply server mirrored asked (.commit batch) .moved mirrored
  | rows : Reply server mirrored asked .readRows (.rows mirrored.disk.state mirrored.disk.rows) mirrored
  | failed (step) (failure) : Reply server mirrored asked step (.failed failure) mirrored
  /-- It was written, and the process heard of a failure. -/
  | unheard (batch) (after) (failure) (wrote : mirrored.commit server asked batch = some after) :
      Reply server mirrored asked (.commit batch) (.failed failure) after

def World.put (world : World) (i : Nat) (proc : Proc) : World :=
  { world with procs := fun j => if j = i then proc else world.procs j }

/-- The time of the last page: now, when this is one. -/
def Answer.asked (server : Server) (asked : Nat) : Answer → Nat
  | .page _ => server.now
  | _ => asked

inductive World.Next (ids : List Id) (world : World) : World → Prop where
  | server (after : Server) (next : world.server.Next after) (known : ∀ id item, after.items id = some item → id ∈ ids) :
      World.Next ids world { world with server := after }
  | wipe : World.Next ids world { world with mirrored := world.mirrored.wipe world.server }
  | opens (i : Nat) (idle : (world.procs i).feed.session = none) : World.Next ids world (world.put i
      { feed := ((world.procs i).feed.begin world.server.now).1, step := some ((world.procs i).feed.begin world.server.now).2
        began := world.server.seq, asked := world.server.now })
  | cancel (i : Nat) : World.Next ids world (world.put i { world.procs i with feed := (world.procs i).feed.cancel, step := none })
  | restart (i : Nat) : World.Next ids world (world.put i {})
  | act (i : Nat) (session : Session) (step : Step) (answer : Answer) (mirrored : Mirrored) (feed : Feed) (next : Step)
      (running : (world.procs i).feed.session = some session) (told : (world.procs i).step = some step)
      (soon : world.server.now < session.now + sessionFor)
      (reply : Reply world.server world.mirrored (world.procs i).asked step answer mirrored)
      (answered : (world.procs i).feed.answer ids answer = some (feed, next)) :
      World.Next ids world { world with
        mirrored
        procs := fun j => if j = i then { world.procs i with feed, step := some next, asked := answer.asked world.server (world.procs i).asked }
                          else world.procs j }

/-- What can come of nothing. -/
inductive World.Reached (ids : List Id) : World → Prop where
  | start : World.Reached ids {}
  | next (world after : World) (reached : World.Reached ids world) (next : world.Next ids after) : World.Reached ids after

/-! ### What is true at every step -/

structure Mirrored.Ok (server : Server) (mirrored : Mirrored) : Prop where
  knows : Knows server mirrored.disk.state.cursor mirrored.disk.rows
  empty : mirrored.disk.state.cursor = 0 → ∀ id, mirrored.disk.rows id = none
  since : Since server mirrored.filled mirrored.disk.rows
  filling : ∀ t, mirrored.disk.state.filling = some t → t ≤ server.now ∧ (0 < mirrored.disk.state.cursor → t ≤ mirrored.filled)
  whole : mirrored.disk.state.whole = true → mirrored.born ≤ mirrored.disk.state.cursor
  born : mirrored.born ≤ server.seq
  filled : mirrored.filled ≤ server.now

/-- The tree with the pages waiting for it. -/
def Feed.held (feed : Feed) : Rows := feed.tree.edit feed.before

structure Feed.Ok (server : Server) (feed : Feed) : Prop where
  tree : ∀ gen c, feed.stand = some (gen, c) → Knows server c feed.tree
  held : ∀ gen c, feed.own = some (gen, c) → Knows server c feed.held
  unbuilt : feed.stand = none → feed.pending = none

/-- Where the mirror stood when this session read or wrote it last, against where it is. -/
structure Current (server : Server) (mirrored : Mirrored) (began : Nat) (state : Mirror) : Prop where
  gen : state.gen ≤ mirrored.disk.state.gen
  same : mirrored.disk.state.gen = state.gen → state.cursor ≤ mirrored.disk.state.cursor ∧ (state.whole = true → mirrored.born ≤ state.cursor)
  later : state.gen < mirrored.disk.state.gen → began ≤ mirrored.born
  filling : ∀ t, state.filling = some t → t ≤ server.now

/-- What a session asks from, and what it may skip. -/
structure Asking (mirrored : Mirrored) (feed : Feed) (session : Session) : Prop where
  follows : session.follows = true → (∃ gen, feed.own = some (gen, session.since)) ∧ 0 < session.since ∧
    session.since ≤ session.mirror.cursor ∧ session.filling = false
  reads : session.follows = false → session.since = session.mirror.cursor ∧ feed.pending = none ∧
    (session.mirror.cursor = 0 → session.filling = true)
  fills : session.filling = true → mirrored.disk.state.gen = session.mirror.gen →
    session.mirror.cursor = 0 ∨ session.now < mirrored.filled + fillGoodFor

/-- The tree is as the server was after this session began. -/
def Done (began : Nat) (feed : Feed) : Prop := feed.pending = none ∧ ∃ gen c, feed.stand = some (gen, c) ∧ began ≤ c

/-- A page on its way to disk. -/
structure Writing (server : Server) (mirrored : Mirrored) (began asked : Nat) (feed : Feed) (session : Session)
    (kept : Kept) (next : Mirror) (batch : Batch) : Prop where
  asking : Asking mirrored feed session
  page : ∃ entries edit, Writes edit ∧ Sent server session.since kept.next session.filling asked entries ∧
    batch.edits = freshOver session.mirror.cursor edit entries ∧ kept.edits = fun id => (entries id).map (edit id)
  expect : batch.expect = session.mirror
  clear : batch.clear = false
  to : batch.next = next
  gen : next.gen = session.mirror.gen
  cursor : next.cursor = max session.mirror.cursor kept.next
  whole : next.whole = true → mirrored.disk.state.gen = session.mirror.gen → mirrored.born ≤ next.cursor
  filling : ∀ t, next.filling = some t →
    session.mirror.cursor = 0 ∧ t ≤ asked ∨ 0 < session.mirror.cursor ∧ session.mirror.filling = some t
  filled : mirrored.disk.state.gen = session.mirror.gen → 0 < session.mirror.cursor → mirrored.filled ≤ asked
  from_ : session.since ≤ kept.next
  head : kept.more = false → began ≤ kept.next
  time : session.now ≤ asked

structure Pruning (server : Server) (session : Session) (markers : Id → Bool) (batch : Batch) : Prop where
  gone : ∀ id, markers id = true → ∃ item, server.items id = some item ∧ item.purged = true
  is : batch = { expect := session.mirror, clear := false, next := session.mirror, edits := fun id => if markers id then some none else none }

def Session.Ok (server : Server) (mirrored : Mirrored) (began asked : Nat) (feed : Feed) (session : Session) (step : Step) : Prop :=
  session.now ≤ server.now ∧ began ≤ server.seq ∧ asked ≤ server.now ∧
  match session.at with
  | .state => step = .readState
  | .page => step = .ask session.since ∧ Current server mirrored began session.mirror ∧ Asking mirrored feed session
  | .commit kept next => Current server mirrored began session.mirror ∧
      ∃ batch, step = .commit batch ∧ Writing server mirrored began asked feed session kept next batch
  | .clear next => Current server mirrored began session.mirror ∧ next = { gen := session.mirror.gen + 1, cursor := 0, whole := false, filling := some session.now } ∧
      step = .commit { expect := session.mirror, clear := true, edits := fun _ => none, next }
  | .rows => step = .readRows ∧ (session.reachedHead = true → Current server mirrored began session.mirror ∧ began ≤ session.mirror.cursor)
  | .prune markers => Done began feed ∧ ∃ batch, step = .commit batch ∧ Pruning server session markers batch

/-- A process, between any two of its steps. -/
def Proc.Ok (server : Server) (mirrored : Mirrored) (proc : Proc) : Prop :=
  proc.feed.Ok server ∧
  match proc.feed.session, proc.step with
  | some session, some step => session.Ok server mirrored proc.began proc.asked proc.feed step
  | some _, none => False
  | none, some (.finished report) => report.reachedHead = true → Done proc.began proc.feed
  | none, _ => True

structure World.Ok (ids : List Id) (world : World) : Prop where
  sound : Sound ids world.server
  mirrored : world.mirrored.Ok world.server
  procs : ∀ i, (world.procs i).Ok world.server world.mirrored

end Feed
