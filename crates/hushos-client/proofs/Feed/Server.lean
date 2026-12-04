import Feed.Model

/-
The server's side of the feed, as `listChanges` in `packages/db/src/drive.ts` serves it: each item once, at
its latest change, and a deletion for 90 days.
-/
namespace Feed

/-- An item the server has or had. Its id is never another's. -/
structure Item where
  row : Row
  /-- Deleted for good: a tombstone. Nothing changes it any more. -/
  purged : Bool := false
  purgedAt : Nat := 0
  /-- The tombstone was dropped from the feed. -/
  expired : Bool := false
deriving DecidableEq, Repr, Inhabited

structure Server where
  items : Id → Option Item := fun _ => none
  /-- The newest change there ever was. -/
  seq : Nat := 0
  /-- The newest tombstone that was dropped. -/
  dropped : Nat := 0
  /-- The time there and on every device, in milliseconds. -/
  now : Nat := 0

/-- How long a tombstone stays in the feed, at least. -/
def keptFor : Nat := 90 * day

def Item.entry (item : Item) : Entry := if item.purged then .tombstone item.row.seq else .item item.row

/-- What the server may answer when asked for what changed since then. How many it sends is its own business. -/
structure Serves (server : Server) (since : Nat) (page : Page) : Prop where
  from_ : since ≤ page.next
  upto : page.next ≤ server.seq
  last : page.more = false → page.next = server.seq
  resync : page.resync = true ↔ 0 < since ∧ since < server.dropped
  entries : ∀ id, page.entries id = (server.items id).bind fun item =>
    if since < item.row.seq ∧ item.row.seq ≤ page.next ∧ item.expired = false then some item.entry else none

/-- What may happen at the server. -/
inductive Server.Next (server : Server) : Server → Prop where
  /-- An item is made, or changed in any way that leaves it there. -/
  | change (id : Id) (row : Row) (there : ∀ item, server.items id = some item → item.purged = false)
      (seq : row.seq = server.seq + 1) (kind : row.kind ≠ .gone) :
      Server.Next server { server with
        items := fun other => if other = id then some { row } else server.items other, seq := server.seq + 1 }
  /-- One is deleted for good. -/
  | purge (id : Id) (item : Item) (there : server.items id = some item) (live : item.purged = false) :
      Server.Next server { server with
        items := fun other => if other = id then some { row := { item.row with seq := server.seq + 1 }, purged := true, purgedAt := server.now }
                              else server.items other
        seq := server.seq + 1 }
  /-- A tombstone old enough is dropped. -/
  | expire (id : Id) (item : Item) (there : server.items id = some item) (gone : item.purged = true)
      (old : item.purgedAt + keptFor ≤ server.now) :
      Server.Next server { server with
        items := fun other => if other = id then some { item with expired := true } else server.items other
        dropped := max server.dropped item.row.seq }
  /-- A number is taken and nothing changes: a write that was refused after it took one. -/
  | skip : Server.Next server { server with seq := server.seq + 1 }
  /-- Time passes. -/
  | wait (now : Nat) (later : server.now ≤ now) : Server.Next server { server with now }

end Feed
