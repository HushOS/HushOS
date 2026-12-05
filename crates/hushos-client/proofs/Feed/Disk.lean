import Feed.Steps

/-
What a write leaves on disk, and that nobody else's write takes away what a process relies on.
-/
namespace Feed

variable {ids : List Id} {server : Server} {mirrored after : Mirrored} {began asked : Nat}

theorem Mirrored.committed {batch} (wrote : mirrored.commit server asked batch = some after) :
    batch.expect = mirrored.disk.state ∧ after.disk.state = batch.next ∧
    after.disk.rows = Rows.edit (if batch.clear then fun _ => none else mirrored.disk.rows) batch.edits ∧
    after.born = (if batch.clear then server.seq else mirrored.born) ∧
    after.filled = if batch.expect.cursor = 0 then asked else mirrored.filled := by
  by_cases same : batch.expect = mirrored.disk.state
  · simp only [Mirrored.commit, Disk.commit, ite_eq_left same, Option.map_some, Option.some.injEq] at wrote
    subst wrote
    exact ⟨same, rfl, rfl, rfl, rfl⟩
  · simp [Mirrored.commit, Disk.commit, same] at wrote

/-- **A page written to disk, while the server goes on changing and others write too.** What is missing from a fill
because it left the feed was deleted at or before `dropped`, which is no further than where the fill began. Whatever
the disk holds was deleted after that, if at all. No clock is asked. -/
theorem Writing.ok {feed : Feed} {session kept next batch} (sound : Sound ids server) (disk : mirrored.Ok server)
    (writing : Writing server mirrored began asked feed session kept next batch)
    (wrote : mirrored.commit server asked batch = some after) : after.Ok server := by
  obtain ⟨entries, edit, dropped, writes, sent, drops, edits, _⟩ := writing.page
  obtain ⟨expect, state, rows, born, filled⟩ := Mirrored.committed wrote
  have same : mirrored.disk.state = session.mirror := by rw [← expect, writing.expect]
  have to := writing.to; have cursor := writing.cursor; have time := sent.asked
  rw [writing.clear] at rows born
  simp only [Bool.false_eq_true, ite_false] at rows born
  rw [writing.expect] at filled
  have reaches : session.since ≤ mirrored.disk.state.cursor := by
    rw [same]
    cases follows : session.follows with
    | true => exact (writing.asking.follows follows).2.2.1
    | false => exact Nat.le_of_eq (writing.asking.reads follows).1
  have filledIn : session.filling = true → ∀ id item, server.items id = some item → item.expired = true →
      mirrored.disk.state.cursor < item.row.seq → item.row.seq ≤ dropped →
      mirrored.disk.rows id = none ∨ ∃ row, mirrored.disk.rows id = some row ∧ row.kind = .gone := by
    intro filling id item there expired later within
    cases held : mirrored.disk.rows id with
    | none => exact .inl rfl
    | some row =>
      refine .inr ⟨row, rfl, ?_⟩
      refine Classical.byContradiction fun live => ?_
      have old := sound.expired id item there expired
      have since := disk.since id row item held live there old.1
      have nonzero : mirrored.disk.state.cursor ≠ 0 := fun zero => by have := disk.empty zero id; simp [held] at this
      -- A fill reads from where the mirror is.
      have reads : session.since = mirrored.disk.state.cursor := by
        rw [same]
        cases follows : session.follows with
        | true => have := (writing.asking.follows follows).2.2.2; simp_all
        | false => exact (writing.asking.reads follows).1
      rcases drops filling (by omega) with below | ⟨t, from_, upto⟩
      · omega
      · have := (disk.filling t (by rw [same]; exact from_)).2 (by omega); omega
  have knows := disk.knows.page sound writes sent reaches filledIn
  have entered : ∀ id row, after.disk.rows id = some row →
      mirrored.disk.rows id = some row ∧ freshOver session.mirror.cursor edit entries id = none ∨
      ∃ entry, entries id = some entry ∧ session.mirror.cursor < entry.seq ∧ edit id entry = some row := by
    intro id row held
    rw [rows, edits] at held
    cases on : entries id with
    | none => left; simp_all [Rows.edit, freshOver]
    | some entry =>
      by_cases newer : session.mirror.cursor < entry.seq
      · right; exact ⟨entry, rfl, newer, by simpa [Rows.edit, freshOver, on, newer] using held⟩
      · left; simp_all [Rows.edit, freshOver]
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · rw [state, to, cursor, rows, edits, ← same]; exact knows
  · intro zero id
    rw [state, to, cursor] at zero
    cases held : after.disk.rows id with
    | none => rfl
    | some row =>
      rcases entered id row held with ⟨was, _⟩ | ⟨entry, on, _⟩
      · have := disk.empty (by rw [same]; omega) id; simp_all
      · have := sent.old id entry on; omega
  · intro id row item held live there purged
    rcases entered id row held with ⟨was, _⟩ | ⟨entry, on, _, put⟩
    · have := disk.since id row item was live there purged
      have : session.mirror.cursor ≠ 0 := fun zero => by have := disk.empty (by rw [same]; exact zero) id; simp_all
      rw [filled]; simp [this]; assumption
    · cases entry with
      | tombstone seq => rcases writes.2 id seq with none_ | ⟨_, gone, kind⟩ <;> simp_all
      | item newer =>
        have := (sent.live id newer on).2 item there purged
        have := writing.filled (by rw [same])
        rw [filled]; split <;> omega
  · intro t filling
    rw [state, to] at filling ⊢
    rw [filled]
    rcases writing.filling t filling with ⟨zero, early⟩ | ⟨some_, was⟩
    · simp only [zero, ite_true]; exact ⟨by omega, fun _ => early⟩
    · have := disk.filling t (by rw [same]; exact was)
      simp only [Nat.ne_of_gt some_, ite_false]
      exact ⟨this.1, fun _ => this.2 (by rw [same]; exact some_)⟩
  · intro whole
    rw [state, to] at whole ⊢
    rw [born]
    exact writing.whole whole (by rw [same])
  · rw [born]; exact disk.born
  · have := disk.filled; rw [filled]; split <;> omega

theorem Clearing.ok {mirror : Mirror} (sound : Sound ids server) (disk : mirrored.Ok server) (last : asked ≤ server.seq)
    (wrote : mirrored.commit server asked { expect := mirror, clear := true, edits := fun _ => none
                                            next := { gen := mirror.gen + 1, cursor := 0, whole := false, filling := none } } = some after) :
    after.Ok server := by
  obtain ⟨expect, state, rows, born, filled⟩ := Mirrored.committed wrote
  simp only [ite_true] at rows born
  have none_ : ∀ id, after.disk.rows id = none := fun id => by rw [rows]; rfl
  refine ⟨?_, fun _ => none_, ?_, ?_, ?_, ?_, ?_⟩
  · rw [state]
    exact ⟨Nat.zero_le _, fun id _ => none_ id, fun id item there seq => by have := sound.first id item there; dsimp only at seq; omega,
      fun id row held => by simp [none_] at held⟩
  · intro id row item held; simp [none_] at held
  · intro t' filling; rw [state] at filling; simp at filling
  · intro whole; rw [state] at whole; simp at whole
  · rw [born]; exact Nat.le_refl _
  · have := disk.filled; rw [filled]; split <;> omega

theorem Pruning.ok {session : Session} {markers batch} (disk : mirrored.Ok server) (last : asked ≤ server.seq)
    (pruning : Pruning server session markers batch) (wrote : mirrored.commit server asked batch = some after) : after.Ok server := by
  obtain ⟨gone, rfl⟩ := pruning
  obtain ⟨expect, state, rows, born, filled⟩ := Mirrored.committed wrote
  simp only [Bool.false_eq_true, ite_false] at rows born
  dsimp only at expect state
  rw [expect] at state
  have held : ∀ id, after.disk.rows id = if markers id then none else mirrored.disk.rows id := by
    intro id; rw [rows]; simp only [Rows.edit]; cases markers id <;> simp
  have knows := disk.knows
  refine ⟨⟨by rw [state]; exact knows.upto, ?_, ?_, ?_⟩, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · intro id there; rw [held]; have := knows.stranger id there; split <;> simp_all
  · intro id item there seq
    rw [state] at seq
    have := knows.right id item there seq
    rw [held]
    cases marker : markers id with
    | false => simpa using this
    | true => have := gone id marker; simp_all [Agrees]
  · intro id row here kind; rw [held] at here; split at here; · simp at here
    exact knows.marker id row here kind
  · intro zero id; rw [state] at zero; rw [held]; have := disk.empty zero id; split <;> simp_all
  · intro id row item here live there purged
    rw [held] at here
    split at here; · simp at here
    have := disk.since id row item here live there purged
    have some_ : mirrored.disk.state.cursor ≠ 0 := fun zero => by have := disk.empty zero id; simp_all
    rw [filled, expect]; simp [some_]; assumption
  · intro t filling
    rw [state] at filling ⊢
    have := disk.filling t filling
    refine ⟨this.1, fun some_ => ?_⟩
    rw [filled]; simp only [expect, Nat.ne_of_gt some_, ite_false]
    exact this.2 some_
  · intro whole; rw [state] at whole ⊢; rw [born]; exact disk.whole whole
  · rw [born]; exact disk.born
  · have := disk.filled; rw [filled]; split <;> omega

end Feed
