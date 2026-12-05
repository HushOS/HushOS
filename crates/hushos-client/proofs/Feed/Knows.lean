import Feed.Server

/-
What a device knows, and that it stays true.

`Knows server c rows`: whatever changed last at or before `c` is in `rows` exactly as the server has it. Of
what changed after `c` nothing is said. Both the mirror on disk and the tree in each process are like this at
their own cursor, always.
-/
namespace Feed

/-- What is held is the item as the server has it. Of something deleted for good, nothing, or the marker where it stood. -/
def Agrees (item : Item) (held : Option Row) : Prop :=
  if item.purged then held = none ∨ ∃ row, held = some row ∧ row.kind = .gone else held = some item.row

structure Knows (server : Server) (c : Nat) (rows : Rows) : Prop where
  upto : c ≤ server.seq
  stranger : ∀ id, server.items id = none → rows id = none
  right : ∀ id item, server.items id = some item → item.row.seq ≤ c → Agrees item (rows id)
  marker : ∀ id row, rows id = some row → row.kind = .gone → ∃ item, server.items id = some item ∧ item.purged = true

/-- What is true of a server, whatever happened to it. `ids` are all there will ever be. -/
structure Sound (ids : List Id) (server : Server) : Prop where
  known : ∀ id item, server.items id = some item → id ∈ ids
  first : ∀ id item, server.items id = some item → 0 < item.row.seq
  upto : ∀ id item, server.items id = some item → item.row.seq ≤ server.seq
  kind : ∀ id item, server.items id = some item → item.row.kind ≠ .gone
  expired : ∀ id item, server.items id = some item → item.expired = true →
    item.purged = true ∧ item.row.seq ≤ server.dropped
  dropped : server.dropped ≤ server.seq

/-- Rows that came from the feed since the server was at `began`: whatever of them was deleted for good was deleted
after, so its deletion has a higher number. -/
def Since (server : Server) (began : Nat) (rows : Rows) : Prop :=
  ∀ id row item, rows id = some row → row.kind ≠ .gone → server.items id = some item → item.purged = true → began < item.row.seq

/-- A page somebody holds, against the server as it is now, which may have changed since it was sent. `asked`: where
the server was when it was sent. `dropped`: how far deletions had been dropped then. -/
structure Sent (server : Server) (since next : Nat) (filling : Bool) (asked dropped : Nat) (entries : Id → Option Entry) : Prop where
  upto : next ≤ server.seq
  /-- What hasn't changed since is on it. Only while a mirror is filled may a deletion be missing that has left the feed. -/
  has : ∀ id item, server.items id = some item → since < item.row.seq → item.row.seq ≤ next →
    entries id = some item.entry ∨ (filling = true ∧ item.expired = true ∧ item.row.seq ≤ dropped ∧ entries id = none)
  old : ∀ id entry, entries id = some entry → since < entry.seq ∧ entry.seq ≤ next ∧
    ∃ item, server.items id = some item ∧ entry.seq ≤ item.row.seq
  dead : ∀ id seq, entries id = some (.tombstone seq) → ∃ item, server.items id = some item ∧ item.purged = true
  live : ∀ id row, entries id = some (.item row) → row.kind ≠ .gone ∧
    ∀ item, server.items id = some item → item.purged = true → asked < item.row.seq
  asked : asked ≤ server.seq

variable {ids : List Id} {server after : Server}

/-! ### The server changes -/

theorem Sound.next (sound : Sound ids server) (next : server.Next after) (known : ∀ id item, after.items id = some item → id ∈ ids) :
    Sound ids after := by
  have := sound.first; have := sound.upto; have := sound.kind; have := sound.expired; have := sound.dropped
  cases next <;> refine ⟨known, ?_, ?_, ?_, ?_, ?_⟩ <;> grind

theorem Knows.next {c rows} (sound : Sound ids server) (next : server.Next after) (knows : Knows server c rows) : Knows after c rows := by
  have := knows.upto; have := knows.stranger; have := knows.right; have := knows.marker; have := sound.upto
  cases next <;> refine ⟨?_, ?_, ?_, ?_⟩ <;> grind [Agrees]

theorem Since.next {began rows} (next : server.Next after) (time : began ≤ server.seq) (since : Since server began rows) :
    Since after began rows := by
  unfold Since at *
  cases next <;> grind

theorem Sent.next {since upto filling asked dropped entries} (sound : Sound ids server) (next : server.Next after)
    (sent : Sent server since upto filling asked dropped entries) : Sent after since upto filling asked dropped entries := by
  have := sent.upto; have := sent.has; have := sent.old; have := sent.dead; have := sent.live; have := sent.asked
  have := sound.upto
  cases next <;> refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩ <;> grind [Item.entry]

theorem Server.Next.later (next : server.Next after) : server.seq ≤ after.seq ∧ server.dropped ≤ after.dropped := by
  cases next <;> grind

end Feed
