import Feed.Disk

/-
**What the proofs come to.** Whatever happens, in any order, with any number of processes: everything said in
`World.Ok` stays true. So a sync that says it reached the end has the server's workspace, and one cut off
anywhere leaves nothing behind that a later one gets wrong.
-/
namespace Feed

variable {ids : List Id} {server changed : Server} {mirrored after : Mirrored} {began asked : Nat}

/-! ### What others do -/

/-- The mirror went on, or was cleared. -/
def Moves (server : Server) (mirrored after : Mirrored) : Prop :=
  after.disk.state.gen = mirrored.disk.state.gen ∧ mirrored.disk.state.cursor ≤ after.disk.state.cursor ∧ after.born = mirrored.born ∧
    (0 < mirrored.disk.state.cursor → after.filled = mirrored.filled) ∨
  mirrored.disk.state.gen < after.disk.state.gen ∧ after.born = server.seq

theorem Current.moves {state} (from_ : began ≤ server.seq) (moves : Moves server mirrored after)
    (current : Current server mirrored began state) : Current server after began state := by
  obtain ⟨gen, same, later, filling⟩ := current
  rcases moves with ⟨_, _, born, _⟩ | ⟨_, born⟩
  · exact ⟨by omega, fun is => by have := same (by omega); rw [born]; exact ⟨by omega, this.2⟩, fun is => by have := later (by omega); omega, filling⟩
  · exact ⟨by omega, fun is => by omega, fun _ => by omega, filling⟩

theorem Asking.moves {feed session} (current : Current server mirrored began session.mirror) (moves : Moves server mirrored after)
    (asking : Asking mirrored feed session) : Asking after feed session := by
  refine ⟨asking.follows, asking.reads, fun filling gen => ?_⟩
  have := current.gen; have := current.same
  rcases moves with ⟨_, _, _, filled⟩ | _
  · rcases asking.fills filling (by omega) with zero | young
    · exact .inl zero
    · by_cases zero : session.mirror.cursor = 0
      · exact .inl zero
      · have := (current.same (by omega)).1; rw [filled (by omega)]; exact .inr young
  · omega

theorem Proc.Ok.moves {proc : Proc} (moves : Moves server mirrored after) (ok : proc.Ok server mirrored) : proc.Ok server after := by
  obtain ⟨feed, rest⟩ := ok
  refine ⟨feed, ?_⟩
  cases running : proc.feed.session with
  | none =>
    cases told : proc.step with
    | none => trivial
    | some step => cases step <;> simp_all
  | some session =>
    cases told : proc.step with
    | none => simp [running, told] at rest
    | some step =>
      simp only [running, told] at rest ⊢
      obtain ⟨time, from_, last, rest⟩ := rest
      refine ⟨time, from_, last, ?_⟩
      cases «at» : session.at with
      | state => simpa [«at»] using rest
      | page => simp only [«at»] at rest ⊢; exact ⟨rest.1, rest.2.1.moves from_ moves, rest.2.2.moves rest.2.1 moves⟩
      | commit kept next =>
        simp only [«at»] at rest ⊢
        obtain ⟨current, batch, is, writing⟩ := rest
        refine ⟨current.moves from_ moves, batch, is, { writing with asking := writing.asking.moves current moves, whole := ?_, filled := ?_ }⟩
        · intro whole gen
          have := current.gen; have := current.same
          rcases moves with ⟨_, _, born, _⟩ | _
          · rw [born]; exact writing.whole whole (by omega)
          · omega
        · intro gen some_
          have := current.gen
          rcases moves with ⟨_, _, _, filled⟩ | _
          · have := (current.same (by omega)).1; rw [filled (by omega)]; exact writing.filled (by omega) some_
          · omega
      | clear next => simp only [«at»] at rest ⊢; exact ⟨rest.1.moves from_ moves, rest.2⟩
      | rows => simp only [«at»] at rest ⊢; exact ⟨rest.1, fun head => ⟨(rest.2 head).1.moves from_ moves, (rest.2 head).2⟩⟩
      | prune markers => simpa [«at»] using rest

theorem Feed.Ok.next {feed : Feed} (sound : Sound ids server) (next : server.Next changed) (ok : feed.Ok server) : feed.Ok changed :=
  ⟨fun gen c is => (ok.tree gen c is).next sound next, fun gen c is => (ok.held gen c is).next sound next, ok.unbuilt⟩

theorem Mirrored.Ok.next (sound : Sound ids server) (next : server.Next changed) (ok : mirrored.Ok server) : mirrored.Ok changed := by
  have := next.later
  exact ⟨ok.knows.next sound next, ok.empty, ok.since.next next ok.filled, fun t is => ⟨by have := (ok.filling t is).1; omega, (ok.filling t is).2⟩, ok.whole,
    by have := ok.born; omega, by have := ok.filled; omega⟩

theorem Proc.Ok.next {proc : Proc} (sound : Sound ids server) (next : server.Next changed) (ok : proc.Ok server mirrored) : proc.Ok changed mirrored := by
  have later := next.later
  have current : ∀ {began state}, Current server mirrored began state → Current changed mirrored began state :=
    fun is => ⟨is.gen, is.same, is.later, fun t held => by have := is.filling t held; omega⟩
  obtain ⟨feed, rest⟩ := ok
  refine ⟨feed.next sound next, ?_⟩
  cases running : proc.feed.session with
  | none =>
    cases told : proc.step with
    | none => trivial
    | some step => cases step <;> simp_all
  | some session =>
    cases told : proc.step with
    | none => simp [running, told] at rest
    | some step =>
      simp only [running, told] at rest ⊢
      obtain ⟨time, from_, last, rest⟩ := rest
      refine ⟨by omega, by omega, by omega, ?_⟩
      cases «at» : session.at with
      | state => simpa [«at»] using rest
      | page => simp only [«at»] at rest ⊢; exact ⟨rest.1, current rest.2.1, rest.2.2⟩
      | commit kept after =>
        simp only [«at»] at rest ⊢
        obtain ⟨now, batch, is, writing⟩ := rest
        obtain ⟨entries, edit, writes, sent, page⟩ := writing.page
        exact ⟨current now, batch, is, { writing with page := ⟨entries, edit, writes, sent.next sound next, page⟩ }⟩
      | clear after => simp only [«at»] at rest ⊢; exact ⟨current rest.1, rest.2⟩
      | rows => simp only [«at»] at rest ⊢; exact ⟨rest.1, fun head => ⟨current (rest.2 head).1, (rest.2 head).2⟩⟩
      | prune markers =>
        simp only [«at»] at rest ⊢
        obtain ⟨done, batch, is, pruning⟩ := rest
        refine ⟨done, batch, is, ⟨fun id marker => ?_, pruning.is⟩⟩
        -- What is deleted for good stays so.
        have := pruning.gone id marker
        cases next <;> grind

/-! ### What a process does -/

theorem Mirrored.Ok.moves {batch} (wrote : mirrored.commit server asked batch = some after) (gen : batch.next.gen = batch.expect.gen + if batch.clear then 1 else 0)
    (cursor : batch.clear = false → batch.expect.cursor ≤ batch.next.cursor) : Moves server mirrored after := by
  obtain ⟨expect, state, _, born, filled⟩ := Mirrored.committed wrote
  unfold Moves
  rw [← expect, state, born, filled, gen]
  cases clear : batch.clear with
  | true => right; simp
  | false => left; simp only [clear] at cursor ⊢; exact ⟨by simp, cursor trivial, by simp, fun some_ => by simp [Nat.ne_of_gt some_]⟩

/-- What a step leaves on disk is as it should be, and takes nothing from the others. -/
theorem Reply.ok {session : Session} {feed : Feed} {step answer} (sound : Sound ids server) (disk : mirrored.Ok server)
    (ok : session.Ok server mirrored began asked feed step) (soon : server.now < session.now + sessionFor)
    (reply : Reply server mirrored asked step answer after) : after.Ok server ∧ (after = mirrored ∨ Moves server mirrored after) := by
  obtain ⟨time, from_, last, ok⟩ := ok
  have wrote : ∀ batch, step = .commit batch → mirrored.commit server asked batch = some after → after.Ok server ∧ Moves server mirrored after := by
    intro batch is wrote
    cases «at» : session.at with
    | commit kept next =>
      simp only [«at»] at ok
      obtain ⟨_, _, is', writing⟩ := ok
      obtain rfl : _ = batch := by simpa [is] using is'.symm
      have := writing.to; have := writing.gen; have := writing.cursor; have := writing.expect; have := writing.clear
      exact ⟨writing.ok sound disk soon wrote, Mirrored.Ok.moves wrote (by simp_all) (fun _ => by simp_all; omega)⟩
    | clear next =>
      simp only [«at»] at ok
      obtain ⟨_, rfl, is'⟩ := ok
      obtain rfl : _ = batch := by simpa [is] using is'.symm
      exact ⟨Clearing.ok sound disk time last wrote, Mirrored.Ok.moves wrote (by simp) nofun⟩
    | prune markers =>
      simp only [«at»] at ok
      obtain ⟨_, _, is', pruning⟩ := ok
      obtain rfl : _ = batch := by simpa [is] using is'.symm
      have := pruning.is
      exact ⟨pruning.ok disk last wrote, Mirrored.Ok.moves wrote (by simp_all) (fun _ => by simp_all)⟩
    | state => simp_all
    | page => simp_all
    | rows => simp_all
  cases reply with
  | committed batch _ is => exact ⟨(wrote batch rfl is).1, .inr (wrote batch rfl is).2⟩
  | unheard batch _ failure is => exact ⟨(wrote batch rfl is).1, .inr (wrote batch rfl is).2⟩
  | state => exact ⟨disk, .inl rfl⟩
  | page => exact ⟨disk, .inl rfl⟩
  | moved => exact ⟨disk, .inl rfl⟩
  | rows => exact ⟨disk, .inl rfl⟩
  | failed => exact ⟨disk, .inl rfl⟩

theorem Feed.Ok.unmark {feed : Feed} {markers : Id → Bool} {gen c} (ok : feed.Ok server) (pending : feed.pending = none) (stand : feed.stand = some (gen, c))
    (gone : ∀ id, markers id = true → ∃ item, server.items id = some item ∧ item.purged = true) :
    ({ feed with tree := fun id => if markers id then none else feed.tree id } : Feed).Ok server := by
  have knows := ok.tree gen c stand
  have now : Knows server c fun id => if markers id then none else feed.tree id := by
    refine ⟨knows.upto, ?_, ?_, ?_⟩
    · intro id there; have := knows.stranger id there; split <;> simp_all
    · intro id item there seq
      have := knows.right id item there seq
      cases marker : markers id with
      | false => simpa [marker] using this
      | true => have := gone id marker; simp_all [Agrees]
    · intro id row here kind; split at here; · simp at here
      exact knows.marker id row here kind
  refine ⟨?_, ?_, fun none_ => by simp [stand] at none_⟩
  · intro gen' c' is; simp [stand] at is; rw [← is.2]; exact now
  · intro gen' c' is; simp [Feed.own, stand, pending] at is; rw [← is.2]; simp only [Feed.held, Feed.before, pending]; exact now

/-- **Whatever a step comes to, the process goes on as it should.** -/
theorem Proc.Ok.act {proc : Proc} {session step answer feed next} (sound : Sound ids server) (disk : mirrored.Ok server) (ok : proc.Ok server mirrored)
    (running : proc.feed.session = some session) (told : proc.step = some step) (soon : server.now < session.now + sessionFor)
    (reply : Reply server mirrored proc.asked step answer after) (answered : proc.feed.answer ids answer = some (feed, next)) :
    ({ proc with feed, step := some next, asked := answer.asked server proc.asked } : Proc).Ok server after := by
  obtain ⟨good, rest⟩ := ok
  simp only [running, told] at rest
  have left := Reply.ok sound disk rest soon reply
  obtain ⟨time, from_, last, rest⟩ := rest
  have fine : ∀ {out : Feed × Step} {asked}, Fine server after proc.began asked out → out = (feed, next) → asked = answer.asked server proc.asked →
      ({ proc with feed, step := some next, asked := answer.asked server proc.asked } : Proc).Ok server after := by
    rintro out asked ok rfl rfl; exact ok
  have same : ∀ {out : Feed × Step}, Fine server after proc.began proc.asked out → out = (feed, next) →
      ({ proc with feed, step := some next, asked := proc.asked } : Proc).Ok server after := by
    rintro out ok rfl; exact ok
  have sent : answer.asked server proc.asked ≤ server.now := by cases answer <;> simp [Answer.asked] <;> omega
  simp only [Feed.answer, running, Option.bind_eq_bind, Option.bind_some] at answered
  cases «at» : session.at with
  | state =>
    simp only [«at»] at rest; subst rest
    cases reply with
    | state => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.start_ok good disk time from_ last) answered rfl
    | failed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
  | page =>
    simp only [«at»] at rest
    obtain ⟨rfl, current, asking⟩ := rest
    cases reply with
    | page _ _ serves => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.page_ok sound good disk time from_ current asking serves) answered rfl
    | failed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
  | rows =>
    simp only [«at»] at rest
    obtain ⟨rfl, head⟩ := rest
    cases reply with
    | rows => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.rows_ok good disk time from_ last head) answered rfl
    | failed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
  | clear to =>
    simp only [«at»] at rest
    obtain ⟨current, rfl, rfl⟩ := rest
    cases reply with
    | failed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
    | unheard => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
    | moved => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.moved_ok good time from_ last) answered rfl
    | committed _ _ wrote =>
      simp only [«at», Option.pure_def, Option.some.injEq] at answered
      have state := (Mirrored.committed wrote).2.1
      refine fine (Feed.ask_ok (feed := { proc.feed with pending := none })
        (session := { session with mirror := _, refilled := true, follows := false, filling := true, since := 0 }) good.unpend time from_ last ?_ ?_) answered rfl
      · have now := left.1.current (began := proc.began); rw [state] at now; exact now
      · exact ⟨nofun, fun _ => ⟨rfl, rfl, fun _ => rfl⟩, fun _ _ => .inl rfl⟩
  | prune markers =>
    simp only [«at»] at rest
    obtain ⟨done, batch, rfl, pruning⟩ := rest
    have ⟨pending, gen, c, stand, far⟩ := done
    have failed : ∀ failure, (if failure = .signedOut then some (proc.feed.failed session failure) else some (proc.feed.finish { session with failure := some failure }))
        = some (feed, next) → ({ proc with feed, step := some next, asked := proc.asked } : Proc).Ok server after := by
      intro failure answered
      split at answered <;> simp only [Option.some.injEq] at answered
      · exact same (Feed.failed_ok good time from_ last _) answered
      · exact same (Feed.finish_ok good fun _ => done) answered
    cases reply with
    | failed => simp only [«at», Option.pure_def] at answered; exact failed _ answered
    | unheard => simp only [«at», Option.pure_def] at answered; exact failed _ answered
    | moved => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.finish_ok good fun _ => done) answered rfl
    | committed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.finish_ok (good.unmark pending stand pruning.gone) fun _ => done) answered rfl
  | commit kept to =>
    simp only [«at»] at rest
    obtain ⟨current, batch, rfl, writing⟩ := rest
    cases reply with
    | failed => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
    | unheard => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.failed_ok good time from_ last _) answered rfl
    | moved => simp only [«at», Option.pure_def, Option.some.injEq] at answered; exact fine (Feed.moved_ok good time from_ last) answered rfl
    | committed _ _ wrote =>
      simp only [«at», Option.pure_def, Option.some.injEq] at answered
      obtain ⟨entries, edit, writes, sent, _, edits⟩ := writing.page
      have ⟨expect, state, _, _, filled⟩ := Mirrored.committed wrote
      rw [writing.expect] at expect filled
      rw [writing.to] at state
      have now := left.1.current (began := proc.began); rw [state] at now
      have cursor := writing.cursor
      have kept' : ∀ session' : Session, session'.mirror = to → session'.now = session.now → session'.since = session.since → session'.filling = session.filling →
          session'.follows = session.follows → Fine server after proc.began proc.asked (proc.feed.kept ids session' kept) := by
        intro session' mirror when_ since filling follows
        refine Feed.kept_ok sound good (by omega) from_ last (by rw [mirror]; exact now) ?_ ?_ ?_ writes (by rw [since, filling]; exact sent) edits (by rw [mirror]; omega)
          (fun some_ => by have := writing.from_; omega) ?_ writing.head
        · intro is; rw [since, filling]; have := writing.asking.follows (by rw [← follows]; exact is); exact ⟨this.1, this.2.1, this.2.2.2⟩
        · intro is; exact (writing.asking.reads (by rw [← follows]; exact is)).2.1
        · intro is _
          rw [filling] at is; rw [mirror, when_, filled]
          by_cases zero : session.mirror.cursor = 0
          · right; simp only [zero, ite_true]; have := writing.time; simp only [fillGoodFor, day]; omega
          · right; simp only [zero, ite_false]
            rcases writing.asking.fills is (by rw [← expect]) with none_ | young
            · exact absurd none_ zero
            · exact young
        · intro zero
          rw [mirror] at zero; rw [filling]
          cases is : session.follows with
          | true => have := writing.asking.follows is; omega
          | false => exact (writing.asking.reads is).2.2 (by omega)
      split at answered
      all_goals
        refine fine ?_ answered rfl
        exact kept' _ rfl rfl rfl rfl rfl

/-! ### And so always -/

theorem World.Ok.next {world changed : World} (ok : world.Ok ids) (next : world.Next ids changed) : changed.Ok ids := by
  obtain ⟨sound, disk, procs⟩ := ok
  cases next with
  | server after next known => exact ⟨sound.next next known, disk.next sound next, fun i => (procs i).next sound next⟩
  | wipe =>
    have cleared : (world.mirrored.wipe world.server).Ok world.server := by
      refine ⟨⟨Nat.zero_le _, fun _ _ => rfl, fun id item there seq => ?_, nofun⟩, fun _ _ => rfl, nofun, nofun, nofun, Nat.le_refl _, disk.filled⟩
      have := sound.first id item there; simp only [Mirrored.wipe, Disk.clear] at seq; omega
    exact ⟨sound, cleared, fun i => (procs i).moves (.inr ⟨Nat.lt_succ_self _, rfl⟩)⟩
  | opens i idle =>
    refine ⟨sound, disk, fun j => ?_⟩
    simp only [World.put]
    split
    · have feed := (procs i).1
      exact ⟨⟨feed.tree, feed.held, feed.unbuilt⟩, Nat.le_refl _, Nat.le_refl _, Nat.le_refl _, rfl⟩
    · exact procs j
  | cancel i =>
    refine ⟨sound, disk, fun j => ?_⟩
    simp only [World.put]
    split
    · have feed := (procs i).1
      exact ⟨⟨feed.tree, feed.held, feed.unbuilt⟩, trivial⟩
    · exact procs j
  | restart i =>
    refine ⟨sound, disk, fun j => ?_⟩
    simp only [World.put]
    split
    · exact ⟨⟨nofun, nofun, fun _ => rfl⟩, trivial⟩
    · exact procs j
  | act i session step answer mirrored feed next running told soon reply answered =>
    have mine := procs i
    have left : mirrored.Ok world.server ∧ (mirrored = world.mirrored ∨ Moves world.server world.mirrored mirrored) := by
      have rest := mine.2
      simp only [running, told] at rest
      exact Reply.ok sound disk rest soon reply
    refine ⟨sound, left.1, fun j => ?_⟩
    dsimp only
    split
    · exact mine.act sound disk running told soon reply answered
    · rcases left.2 with rfl | moves
      · exact procs j
      · exact (procs j).moves moves

theorem World.Reached.ok {world : World} (reached : World.Reached ids world) : world.Ok ids := by
  induction reached with
  | start =>
    exact ⟨⟨nofun, nofun, nofun, nofun, nofun, Nat.le_refl _⟩,
      ⟨⟨Nat.le_refl _, fun _ _ => rfl, nofun, nofun⟩, fun _ _ => rfl, nofun, nofun, nofun, Nat.le_refl _, Nat.le_refl _⟩,
      fun _ => ⟨⟨nofun, nofun, fun _ => rfl⟩, trivial⟩⟩
  | next world after _ next ok => exact ok.next next

/-- **1. A finished sync has what the server had.** A process said it reached the end. Then its tree is right up to some
change `c`, no earlier than where the server was when the session began. So whatever hasn't changed since the session
began is in it as the server has it: what is there is there, with this folder, this change, this key, and what had been
deleted for good by then isn't. What changes during the session may be there as it was or as it is. -/
theorem a_finished_sync_has_what_the_server_has {world : World} {i report} (reached : World.Reached ids world)
    (said : (world.procs i).step = some (.finished report)) (ended : (world.procs i).feed.session = none) (head : report.reachedHead = true) :
    ∃ c, (world.procs i).began ≤ c ∧ Knows world.server c (world.procs i).feed.tree := by
  obtain ⟨feed, rest⟩ := reached.ok.procs i
  simp only [ended, said] at rest
  obtain ⟨_, gen, c, stand, far⟩ := rest head
  exact ⟨c, far, feed.tree gen c stand⟩

/-- The same, of a server nothing has happened to since: the tree is the workspace, item for item. -/
theorem and_all_of_it_when_nothing_changed {world : World} {i report} (reached : World.Reached ids world)
    (said : (world.procs i).step = some (.finished report)) (ended : (world.procs i).feed.session = none) (head : report.reachedHead = true)
    (still : world.server.seq = (world.procs i).began) (id) :
    match world.server.items id with
    | none => (world.procs i).feed.tree id = none
    | some item => Agrees item ((world.procs i).feed.tree id) := by
  obtain ⟨c, far, knows⟩ := a_finished_sync_has_what_the_server_has reached said ended head
  cases there : world.server.items id with
  | none => exact knows.stranger id there
  | some item => exact knows.right id item there (by have := reached.ok.sound.upto id item there; omega)

/-- **2. Being cut off leaves nothing wrong on disk.** At any moment, whatever was interrupted, whatever is half done:
the mirror is right up to its cursor. So asking for what comes after that misses nothing. -/
theorem the_mirror_is_right_up_to_its_cursor {world : World} (reached : World.Reached ids world) :
    Knows world.server world.mirrored.disk.state.cursor world.mirrored.disk.rows := reached.ok.mirrored.knows

/-- **3. And it never goes back**, whoever does what: it stands where it stood or further, or it was cleared, and says so. -/
theorem the_mirror_never_goes_back {world changed : World} (reached : World.Reached ids world) (next : world.Next ids changed) :
    world.mirrored.disk.state.gen < changed.mirrored.disk.state.gen ∨
    changed.mirrored.disk.state.gen = world.mirrored.disk.state.gen ∧ world.mirrored.disk.state.cursor ≤ changed.mirrored.disk.state.cursor := by
  have ok := reached.ok
  cases next with
  | act i session step answer mirrored feed next running told soon reply answered =>
    have rest := (ok.procs i).2
    simp only [running, told] at rest
    rcases (Reply.ok ok.sound ok.mirrored rest soon reply).2 with rfl | ⟨gen, cursor, _⟩ | ⟨gen, _⟩
    · exact .inr ⟨rfl, Nat.le_refl _⟩
    · exact .inr ⟨gen, cursor⟩
    · exact .inl gen
  | wipe => exact .inl (Nat.lt_succ_self _)
  | _ => exact .inr ⟨rfl, Nat.le_refl _⟩

/-- **4. Every tree is right as far as it stands**, with the pages waiting for the rest of them. -/
theorem every_tree_is_right_as_far_as_it_stands {world : World} {i gen c} (reached : World.Reached ids world)
    (stands : (world.procs i).feed.own = some (gen, c)) : Knows world.server c (world.procs i).feed.held := (reached.ok.procs i).1.held gen c stands

end Feed
