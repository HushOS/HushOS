import Feed.World

/-
Each of the feed's functions leaves a process as it should be. One theorem for each, in the order they call
each other.
-/
namespace Feed

variable {ids : List Id} {server : Server} {mirrored : Mirrored} {began asked : Nat}

/-- What a function hands back: the feed and the step it gives. -/
abbrev Fine (server : Server) (mirrored : Mirrored) (began asked : Nat) (out : Feed × Step) : Prop :=
  ({ feed := out.1, step := some out.2, began, asked } : Proc).Ok server mirrored

theorem Feed.finish_ok {feed : Feed} {session} (ok : feed.Ok server) (done : session.reachedHead = true → Done began feed) :
    Fine server mirrored began asked (feed.finish session) := by
  refine ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, ?_⟩
  exact done

theorem Feed.ask_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (current : Current server mirrored began session.mirror) (asking : Asking mirrored feed session) :
    Fine server mirrored began asked (feed.ask session) :=
  ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, rfl, current, ⟨asking.follows, asking.reads, asking.fills⟩⟩

theorem Feed.clear_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (current : Current server mirrored began session.mirror) : Fine server mirrored began asked (feed.clear session) :=
  ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, current, rfl, rfl⟩

theorem Feed.failed_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (failure) : Fine server mirrored began asked (feed.failed session failure) := by
  unfold Feed.failed
  dsimp only
  split
  · exact Feed.finish_ok ok (by simp)
  · split
    · exact ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, rfl, by simp⟩
    · exact Feed.finish_ok ok (by simp)

theorem Mirrored.Ok.current (ok : mirrored.Ok server) : Current server mirrored began mirrored.disk.state :=
  ⟨Nat.le_refl _, fun _ => ⟨Nat.le_refl _, ok.whole⟩, fun later => absurd later (Nat.lt_irrefl _), fun t held => (ok.filling t held).1⟩

theorem Rows.edit_none (rows : Rows) : rows.edit (fun _ => none) = rows := rfl

theorem Feed.Ok.unpend {feed : Feed} (ok : feed.Ok server) : ({ feed with pending := none } : Feed).Ok server :=
  ⟨ok.tree, fun gen c own => ok.tree gen c (by simpa [Feed.own] using own), fun _ => rfl⟩

theorem Feed.start_ok {feed : Feed} {session} (ok : feed.Ok server) (disk : mirrored.Ok server) (time : session.now ≤ server.now)
    (from_ : began ≤ server.seq) (last : asked ≤ server.now) : Fine server mirrored began asked (feed.start session mirrored.disk.state) := by
  unfold Feed.start
  dsimp only
  split
  · rename_i follows
    have ⟨gen, c, own, some_, within⟩ : ∃ gen c, feed.own = some (gen, c) ∧ 0 < c ∧ c ≤ mirrored.disk.state.cursor := by
      unfold Feed.follows at follows
      split at follows <;> grind
    refine Feed.ask_ok (session := { session with follows := true, mirror := mirrored.disk.state, since := _, filling := false })
      ok time from_ last disk.current ⟨fun _ => ?_, nofun, nofun⟩
    simp only [own, Option.map_some, Option.getD_some]
    exact ⟨⟨gen, rfl⟩, some_, within, trivial⟩
  · refine Feed.ask_ok (session := { session with follows := false, mirror := mirrored.disk.state, since := _, filling := _ })
      ok.unpend time from_ last disk.current ⟨nofun, fun _ => ⟨rfl, rfl, fun none_ => by simp_all⟩, ?_⟩
    intro filling _
    by_cases none_ : mirrored.disk.state.cursor = 0
    · exact .inl none_
    · right
      cases held : mirrored.disk.state.filling with
      | none => simp [held, none_] at filling
      | some t =>
        have := disk.filling t held
        simp [held, none_, young] at filling
        dsimp only
        omega

theorem Feed.moved_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now) :
    Fine server mirrored began asked (feed.moved session) := by
  unfold Feed.moved
  dsimp only
  split
  · exact Feed.failed_ok (session := { session with moves := session.moves + 1 }) ok time from_ last _
  · exact ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, rfl⟩

theorem Feed.settle_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (done : Done began feed) : Fine server mirrored began asked (feed.settle ids session) := by
  unfold Feed.settle
  dsimp only
  split
  · refine ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, done, _, rfl, ?_, rfl⟩
    intro id marker
    obtain ⟨_, gen, c, stand, _⟩ := done
    cases held : feed.tree id with
    | none => simp [emptyMarker, held] at marker
    | some row => exact (ok.tree gen c stand).marker id row held (by simp [emptyMarker, held] at marker; exact marker.1)
  · exact Feed.finish_ok ok fun _ => done

theorem Feed.judge_ok {feed : Feed} {session} (ok : feed.Ok server) (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (current : Current server mirrored began session.mirror) (done : Done began feed) :
    Fine server mirrored began asked (feed.judge ids session) := by
  unfold Feed.judge
  dsimp only
  split
  · exact Feed.settle_ok ⟨ok.tree, ok.held, ok.unbuilt⟩ time from_ last done
  · split
    · exact Feed.settle_ok ⟨ok.tree, ok.held, ok.unbuilt⟩ time from_ last done
    · exact Feed.clear_ok (session := { session with reachedHead := false }) ⟨ok.tree, ok.held, ok.unbuilt⟩ time from_ last current

theorem Feed.rows_ok {feed : Feed} {session} (ok : feed.Ok server) (disk : mirrored.Ok server) (time : session.now ≤ server.now)
    (from_ : began ≤ server.seq) (last : asked ≤ server.now)
    (head : session.reachedHead = true → Current server mirrored began session.mirror ∧ began ≤ session.mirror.cursor) :
    Fine server mirrored began asked (feed.rows ids session mirrored.disk.state mirrored.disk.rows) := by
  unfold Feed.rows
  dsimp only
  split
  · split
    · exact Feed.failed_ok (session := { session with reachedHead := false, rereads := session.rereads + 1 }) ok time from_ last _
    · exact Feed.start_ok (session := { session with reachedHead := false, rereads := session.rereads + 1 }) ok disk time from_ last
  · rename_i halfway
    split
    · rename_i early
      exact Feed.finish_ok ok (by simp_all)
    · have now : ({ feed with stand := some (mirrored.disk.state.gen, mirrored.disk.state.cursor), partly := !mirrored.disk.state.whole
                              pending := none, tree := mirrored.disk.rows } : Feed).Ok server :=
        ⟨by rintro gen c ⟨⟩; exact disk.knows, by rintro gen c ⟨⟩; exact disk.knows, nofun⟩
      split
      · rename_i short
        exact Feed.finish_ok (session := { session with mirror := mirrored.disk.state }) ⟨now.tree, now.held, nofun⟩ (by simp_all)
      · rename_i reached
        have reached : session.reachedHead = true := by simpa using reached
        have whole : mirrored.disk.state.whole = true := by simp_all
        obtain ⟨current, far⟩ := head reached
        refine Feed.judge_ok (session := { session with mirror := mirrored.disk.state }) now time from_ last disk.current
          ⟨rfl, _, _, rfl, ?_⟩
        -- The mirror is at the end of the feed as it was after this session began, whoever brought it there.
        have := disk.whole whole; have := current.gen; have := current.same; have := current.later
        rcases Nat.lt_or_ge session.mirror.gen mirrored.disk.state.gen with later | _
        · have := current.later later; omega
        · have := current.same (by omega); omega

/-- `edit` writes as a page has to be written. -/
theorem Feed.edit_writes (feed : Feed) : Writes feed.edit := by
  refine ⟨fun _ _ => rfl, fun id seq => ?_⟩
  by_cases file : feed.kind id = some Kind.file <;> simp [Feed.edit, file]

theorem Rows.edit_then (rows : Rows) (first second : Edits) : rows.edit (first.then second) = (rows.edit first).edit second := by
  funext id
  simp only [Rows.edit, Edits.then]
  cases second id <;> simp

/-- A page the tree follows: everything on it is newer than where it stands. -/
theorem Feed.follow_knows {feed : Feed} {since next filling entries edit gen} (sound : Sound ids server) (ok : feed.Ok server)
    (writes : Writes edit) (sent : Sent server since next filling asked entries) (strict : filling = false)
    (own : feed.own = some (gen, since)) :
    Knows server next (feed.held.edit fun id => (entries id).map (edit id)) := by
  have knows := (ok.held gen since own).page sound writes sent (Nat.le_refl _) (by simp [strict])
  have : freshOver since edit entries = fun id => (entries id).map (edit id) := by
    funext id
    cases on : entries id with
    | none => simp [freshOver, on]
    | some entry => simp [freshOver, on, (sent.old id entry on).1]
  rw [this] at knows
  -- Never back: what stands at `since` was asked for what comes after it.
  rcases Nat.le_total since next with on | back
  · rwa [Nat.max_eq_right on] at knows
  · rw [Nat.max_eq_left back] at knows
    exact ⟨sent.upto, knows.stranger, fun id item there seq => knows.right id item there (by omega), knows.marker⟩

/-- A page is on disk, by this process or another. -/
theorem Feed.kept_ok {feed : Feed} {session page entries edit} (sound : Sound ids server) (ok : feed.Ok server) (time : session.now ≤ server.now)
    (from_ : began ≤ server.seq) (last : asked ≤ server.now) (current : Current server mirrored began session.mirror)
    (follow : session.follows = true → (∃ gen, feed.own = some (gen, session.since)) ∧ 0 < session.since ∧ session.filling = false)
    (read : session.follows = false → feed.pending = none)
    (fills : session.filling = true → mirrored.disk.state.gen = session.mirror.gen →
      session.mirror.cursor = 0 ∨ session.now < mirrored.filled + fillGoodFor)
    (writes : Writes edit) (sent : Sent server session.since page.next session.filling asked entries)
    (edits : page.edits = fun id => (entries id).map (edit id)) (reached : page.next ≤ session.mirror.cursor)
    (further : 0 < session.since → 0 < page.next) (again : session.mirror.cursor = 0 → session.filling = true)
    (head : page.more = false → began ≤ page.next) : Fine server mirrored began asked (feed.kept ids session page) := by
  unfold Feed.kept
  split
  · rename_i follows
    obtain ⟨⟨gen, own⟩, some_, strict⟩ := follow follows
    have knows := Feed.follow_knows sound ok writes sent strict own
    obtain ⟨at_, stand⟩ : ∃ at_, feed.stand = some (gen, at_) := by
      cases stand : feed.stand with
      | none => simp [Feed.own, stand] at own
      | some at_ => simp [Feed.own, stand] at own; exact ⟨at_.2, by simp [← own.1]⟩
    have held : feed.tree.edit (feed.before.then page.edits) = feed.held.edit fun id => (entries id).map (edit id) := by rw [Rows.edit_then, edits]; rfl
    dsimp only
    split
    · refine Feed.ask_ok (session := { session with since := page.next })
        (feed := { feed with pending := some { cursor := page.next, edits := _ } }) ⟨ok.tree, ?_, by simp [stand]⟩ time from_ last current
        ⟨fun _ => ⟨⟨gen, by simp [Feed.own, stand]⟩, further some_, reached, strict⟩, by simp [follows], by simp [strict]⟩
      intro gen c own
      simp [Feed.own, stand] at own
      show Knows server c (feed.tree.edit (feed.before.then page.edits))
      rw [held]
      exact own.2 ▸ knows
    · rename_i done
      refine Feed.judge_ok (session := { session with since := page.next, reachedHead := true })
        (feed := { feed with pending := none, stand := some _, tree := _ }) ⟨?_, ?_, nofun⟩ time from_ last current
        ⟨rfl, _, _, rfl, head (by simpa using done)⟩
      · rintro gen c ⟨⟩; rw [held]; exact knows
      · rintro gen c ⟨⟩; show Knows server page.next (feed.tree.edit (feed.before.then page.edits)); rw [held]; exact knows
  · rename_i reads
    have reads : session.follows = false := by simpa using reads
    dsimp only
    split
    · refine Feed.ask_ok (session := { session with since := session.mirror.cursor }) ok time from_ last current
        ⟨by simp [reads], fun _ => ⟨rfl, read reads, again⟩, fills⟩
    · rename_i done
      exact ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, rfl, fun _ => ⟨current, Nat.le_trans (head (by simpa using done)) reached⟩⟩

/-- A page that came goes to disk, or is there already. -/
theorem Feed.keep_ok {feed : Feed} {session page} (sound : Sound ids server) (ok : feed.Ok server) (disk : mirrored.Ok server)
    (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (current : Current server mirrored began session.mirror)
    (asking : Asking mirrored feed session) (serves : Serves server session.since page) (heeded : page.resync = true → session.filling = true) :
    Fine server mirrored began server.now (feed.keep ids session page) := by
  have last : server.now ≤ server.now := Nat.le_refl _
  have first : session.mirror.cursor = 0 → session.filling = true := by
    intro none_
    cases follows : session.follows with
    | true => have := asking.follows follows; omega
    | false => exact (asking.reads follows).2.2 none_
  have start : session.since = 0 → session.filling = true ∨ server.dropped = 0 := by
    intro zero
    cases follows : session.follows with
    | true => have := asking.follows follows; omega
    | false => have := asking.reads follows; exact .inl (first (by omega))
  have sent := serves.sent sound heeded start
  have head : page.more = false → began ≤ page.next := fun more => by have := serves.last more; omega
  unfold Feed.keep
  dsimp only
  split
  · rename_i same
    have cursor : max session.mirror.cursor page.next = session.mirror.cursor := congrArg Mirror.cursor same.1
    exact Feed.kept_ok (page := { edits := _, next := page.next, more := page.more }) sound ok time from_ last current
      (fun follows => have is := asking.follows follows; ⟨is.1, is.2.1, is.2.2.2⟩) (fun reads => (asking.reads reads).2.1) asking.fills
      feed.edit_writes sent rfl (by dsimp only; omega) (fun some_ => Nat.lt_of_lt_of_le some_ serves.from_) first head
  · refine ⟨⟨ok.tree, ok.held, ok.unbuilt⟩, time, from_, last, current, _, rfl, ?_⟩
    refine ⟨⟨asking.follows, asking.reads, asking.fills⟩, ⟨page.entries, feed.edit, feed.edit_writes, sent, rfl, rfl⟩, rfl, rfl, rfl, rfl, rfl, ?_, ?_, fun _ _ => disk.filled,
      serves.from_, head, time⟩
    · intro whole gen
      have := current.same gen; have := disk.born; have := serves.last
      simp only [Page.over, Page.whole] at whole ⊢
      cases more : page.more <;> grind
    · intro t filling
      have := current.filling t
      simp only [Page.over] at filling
      by_cases zero : session.mirror.cursor = 0
      · left; cases base : session.mirror.filling <;> grind
      · right; cases base : session.mirror.filling <;> grind

theorem Feed.page_ok {feed : Feed} {session page} (sound : Sound ids server) (ok : feed.Ok server) (disk : mirrored.Ok server)
    (time : session.now ≤ server.now) (from_ : began ≤ server.seq) (current : Current server mirrored began session.mirror)
    (asking : Asking mirrored feed session) (serves : Serves server session.since page) :
    Fine server mirrored began server.now (feed.page ids session page) := by
  have last : server.now ≤ server.now := Nat.le_refl _
  unfold Feed.page
  split
  · rename_i resync
    split
    · rename_i behind
      have := asking.follows behind.1
      exact Feed.ask_ok (session := { session with follows := false, since := session.mirror.cursor }) (feed := { feed with pending := none })
        ok.unpend time from_ last current ⟨nofun, fun _ => ⟨rfl, rfl, fun zero => by have := behind.2; dsimp only at zero; omega⟩, asking.fills⟩
    · exact Feed.clear_ok ok time from_ last current
  · rename_i fine
    exact Feed.keep_ok sound ok disk time from_ current asking serves (by simpa using fine)

end Feed
