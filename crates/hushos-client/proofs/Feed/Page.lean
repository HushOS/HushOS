import Feed.Knows

/-
A page, as it comes and as it is written over what a device holds.
-/
namespace Feed

variable {ids : List Id} {server : Server}

/-- What the server sends now, without `resync` unless it is heeded by filling from nothing. -/
theorem Serves.sent {since page filling} (sound : Sound ids server) (serves : Serves server since page)
    (heeded : page.resync = true → filling = true) (start : since = 0 → filling = true ∨ server.dropped = 0) :
    Sent server since page.next filling server.seq page.dropped page.entries := by
  have := serves.upto; have := serves.resync; have := serves.entries; have := serves.dropped
  have := sound.first; have := sound.expired; have := sound.kind
  have on : ∀ id entry, page.entries id = some entry → ∃ item, server.items id = some item ∧ entry = item.entry ∧
      since < item.row.seq ∧ item.row.seq ≤ page.next := by
    intro id entry held
    rw [serves.entries] at held
    cases there : server.items id <;> simp_all <;> grind
  have seq : ∀ item : Item, item.entry.seq = item.row.seq := by grind [Item.entry, Entry.seq]
  refine ⟨by omega, ?_, ?_, ?_, ?_, Nat.le_refl _⟩
  · intro id item there later upto
    have := serves.entries id
    grind
  · grind
  · intro id seq held
    obtain ⟨item, there, entry, _⟩ := on id _ held
    grind [Item.entry]
  · intro id row held
    obtain ⟨item, there, entry, _⟩ := on id _ held
    grind [Item.entry]

/-- How an entry is written: a row as it is, something deleted as nothing or as a marker. -/
def Writes (edit : Id → Entry → Option Row) : Prop :=
  (∀ id row, edit id (.item row) = some row) ∧
  ∀ id seq, edit id (.tombstone seq) = none ∨ ∃ row, edit id (.tombstone seq) = some row ∧ row.kind = .gone

/-- **A page moves what is known on to its end.** `filled`: what left the feed unheard of was never here. -/
theorem Knows.page {c since next filling asked dropped entries rows edit} (sound : Sound ids server) (writes : Writes edit)
    (knows : Knows server c rows) (sent : Sent server since next filling asked dropped entries) (reaches : since ≤ c)
    (filled : filling = true → ∀ id item, server.items id = some item → item.expired = true → c < item.row.seq →
      item.row.seq ≤ dropped → rows id = none ∨ ∃ row, rows id = some row ∧ row.kind = .gone) :
    Knows server (max c next) (rows.edit (freshOver c edit entries)) := by
  obtain ⟨write, gone⟩ := writes
  have := knows.upto; have := knows.stranger; have := knows.right; have := knows.marker
  have := sent.upto; have := sent.has; have := sent.old; have := sent.dead; have := sent.live
  have := sound.kind; have := sound.expired
  refine ⟨?_, ?_, ?_, ?_⟩
  · omega
  · grind [Rows.edit, freshOver]
  · intro id item there seq
    by_cases known : item.row.seq ≤ c
    · -- As it was: the page has nothing newer of it.
      have : freshOver c edit entries id = none := by grind [freshOver]
      grind [Rows.edit]
    · have := sent.has id item there (by omega) (by omega)
      cases purged : item.purged <;> grind [Rows.edit, freshOver, Item.entry, Entry.seq, Agrees]
  · intro id row held kind
    cases on : entries id with
    | none => grind [Rows.edit, freshOver]
    | some entry =>
      cases entry with
      | item newer => have := sent.live id newer on; have := write id newer; grind [Rows.edit, freshOver]
      | tombstone seq => exact sent.dead id seq on

end Feed
