import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Settings › Photos as it works: `BackupDesk` behind the screens of BackupViews.swift. Android's is BackupPages.kt.
 *
 * `open` keeps it out of the app until all of photo backup was gone over once more: with it false nothing leads here, so the
 * phone's question is never asked, nothing is ever chosen, and no photo is read or sent.
 */
enum PhotoBackup {
    static let open = false
    @MainActor private static let library = PhoneLibrary()

    @MainActor static func desk(_ vault: Vault) -> BackupDesk {
        let here = ThisPhone(mobileData: { false })
        return BackupDesk(vault, library, photos: { asking in
            try await library.photos {
                try AppLock.shared.requireOpen()
                try asking()
            }
        }, carrier: PhotoCarrier.shared, phone: { here.running(mobileData: $0, asked: $1) }, notices: BackupNotice()) {
            await Thumbnails.make(for: $0, name: $1, mime: $2)
        }
    }

    /* When a pass begins, and how long it works, is decided there; here it only hears what happens. */
    @MainActor private static let passes = BackupPasses<Vault>(open: open, stands: {
        try AppLock.shared.requireOpen()
        // Not served any more, it would be refused all the same: until the update, or the server's other word.
        if AppUpdate.owed($0.api.session.origin) { throw DriveAPIError.server(426, AppUpdate.words) }
    }, time: OffScreen()) { vault, turn in try await desk(vault).pass(turn) }

    private final class OffScreen: BackupTime {
        var away: Bool { UIApplication.shared.applicationState == .background }
        // On the screen it is a number without an end.
        var left: Duration { .seconds(min(UIApplication.shared.backgroundTimeRemaining, 3600)) }
        func hold(_ over: @escaping @MainActor () -> Void) -> (@MainActor () -> Void)? {
            let time = BackgroundTime("photo backup", over: over)
            guard time.isHeld else { return nil }
            return { time.end() }
        }
    }

    /* As the app starts, before iOS says anything of what it sent. */
    @MainActor static func start() {
        guard open else { return }
        PhotoCarrier.shared.whenHeard = { until in
            // Before a drive is opened, too.
            await passes.sent({ (try? AppLock.shared.requireOpen()) == nil ? nil : Vault.fromKeychain() }, within: .seconds(until.timeIntervalSinceNow))
        }
        library.whenChanged { Task { @MainActor in passes.photosChanged() } }
        ThisPhone.follow { passes.phone(is: $0, charging: $1) }
        AppLock.shared.onChange { now in Task { @MainActor in if [.off, .open].contains(now) { passes.look() } else { passes.stop() } } }
        func hear(_ name: Notification.Name, _ then: @escaping @MainActor () -> Void) {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { _ in MainActor.assumeIsolated(then) }
        }
        hear(UIApplication.willEnterForegroundNotification) { passes.look() }
        hear(AppUpdate.changed) { passes.look() }
        hear(UIApplication.didEnterBackgroundNotification) { Task { await passes.left() } }
    }

    /* The drive on screen, nil once it is closed. */
    @MainActor static func use(_ vault: Vault?) { passes.use(vault) }
    /* Something was chosen or answered. `asked`: by the person, so a low battery doesn't hold it up. */
    @MainActor static func go(asked: Bool = false) { if asked { passes.ask() } else { passes.changed() } }
    /* Turned off: what goes on ends here. */
    @MainActor static func stop() { passes.stop() }
}

@MainActor @Observable
final class BackupModel {
    private let vault: Vault
    let desk: BackupDesk
    private(set) var view: BackupView?
    private(set) var loaded = false
    private var missed = false
    /* What is chosen before Turn on. */
    private var draft = BackupDraft()
    var choice: BackupChoice { draft.choice }
    var goal: BackupGoal? { draft.goal }
    var fromToday: Bool { draft.fromToday }
    private(set) var takes: BackupTakes?
    /* The choices, on top of what it does. */
    var choosing = false
    /* The older photos' question was put away: it stays on the page. */
    var putAway = false
    /* The backup record can't be used, and Turn on needs a new one: asked first. */
    var anew = false
    var problem: String?
    /* Something the person pressed is being done: no second press meanwhile. */
    private(set) var busy = false
    private var measuring: Task<Void, Never>?
    private var targets: SaveTargets?

    init(_ vault: Vault) { (self.vault, desk) = (vault, PhotoBackup.desk(vault)) }

    /* Which look is the newest: one that began before a press may end after it, and would say what was. */
    private var looks = 0

    func look() async {
        looks += 1
        let mine = looks
        do {
            let now = try await desk.look()
            guard mine == looks else { return }
            if view != nil, now == nil {
                measuring?.cancel()
                draft = draft.after(was: true, on: false)
                (takes, putAway) = (nil, false)
            }
            view = now
        } catch {
            // What was chosen couldn't be read: that isn't "off", and the page stays empty until it is known.
            if !Task.isCancelled, !loaded, !missed { (missed, problem) = (true, Self.words(error)) }
            return
        }
        loaded = true
    }

    /* `work`, then the page as it is after it. `done` runs only where it said nothing was wrong. */
    private func act(_ done: @escaping () -> Void = {}, _ work: @escaping () async throws -> String?) {
        guard !busy else { return }
        busy = true
        looks += 1
        Task {
            var said: String?, failed = false
            do { said = try await work() } catch { (said, failed) = (Self.words(error), true) }
            await look()
            busy = false
            if let said { problem = said } else if !failed { done() }
        }
    }
    /* Nil where it was only called off. */
    static func words(_ error: any Error) -> String? { error is PhotosClosed ? "HushOS can’t see your photos. Allow it in Settings." : ErrorWords.say(error) }
    private static func words(_ saved: BackupSaved) -> String? {
        switch saved {
        case .saved, .off: nil
        // Who can open it changed meanwhile: the page shows who it is now, and is asked again.
        case .askAgain: "Who can see this folder has just changed. Check it and try again."
        case .full: "Too many devices back up already. Turn it off on one of them first."
        case .wait(.later): "Update HushOS to back up photos."
        case .wait: "Something went wrong. Try again in a moment."
        }
    }

    // MARK: Turning it on

    /* False where the phone gave none of its photos: only its own Settings can change that. */
    func allowed() async -> Bool {
        let access = PhoneLibrary.access == .unasked ? await PhoneLibrary.ask() : PhoneLibrary.access
        guard access == .all || access == .some else { return false }
        choosing = true
        measure()
        if goal == nil {
            let its = (try? await desk.suggested()) ?? BackupGoal(name: BackupDesk.photos, unknown: true)
            // Late, it never takes the place of one the person picked.
            if goal == nil {
                draft.goal = its
                measure()
            }
        }
        return true
    }
    private func measure() {
        measuring?.cancel()
        takes = nil
        // What is in the folder already doesn't count: `allowed` measures once it is known.
        if goal == nil, !fromToday { return }
        let (videos, today, place) = (choice.videos, fromToday, goal?.place)
        measuring = Task {
            do {
                let its = today ? BackupTakes(photos: 0, bytes: 0) : try await desk.takes(videos: videos, at: place)
                if !Task.isCancelled { takes = its }
            } catch { if !Task.isCancelled { problem = Self.words(error) } }
        }
    }
    func start(today: Bool) {
        draft.fromToday = today
        measure()
    }
    /* `anew`: the person said yes to a new record. `to`: the folder, with who can open it, as the page had it. */
    func turnOn(_ to: BackupGoal?, today: Bool, anew: Bool = false) {
        guard let to else { return }
        guard to == goal else { return changed() }
        act({ [self] in if !self.anew { choosing = false; PhotoBackup.go() } }) { [self] in
            var now = to
            if anew {
                if let said = Self.words(try await desk.startAgain()) { return said }
                // The yes is to the new record, and to who was named.
                if let place = to.place, !to.unknown {
                    let its = try await desk.goal(place, name: to.name)
                    if its.question?.folders == to.question?.folders, !its.unknown { (now, draft.goal) = (its, its) }
                }
            }
            let shown = now
            // Never on an unread answer: who can open it is asked again, and shown before the next press.
            if to.unknown { now = if let place = to.place { try await desk.goal(place, name: to.name) } else { try await desk.suggested() } }
            if now.unknown { return "Couldn’t check who can open \(to.name). Try again in a moment." }
            if now != shown {
                draft.goal = now
                if now.question != nil { return Self.words(.askAgain) }
            }
            let place = if let its = now.place { its } else { try await desk.photosFolder() }
            let saved = try await desk.choose(choice, at: place, answering: now.question, fromToday: today)
            if saved == .askAgain { draft.goal = try await desk.goal(place, name: now.name) }
            if saved.wantsNewRecord, !anew {
                self.anew = true
                return nil
            }
            return Self.words(saved)
        }
    }

    // MARK: While it is on

    /*
     * A press answers what was on the page it was pressed on: each hands on what it was drawn with. The page is looked at anew
     * every few seconds, and may be about another question or folder by then: that one is shown, and nothing is saved.
     */
    private func changed() { problem = Self.words(.askAgain) }

    func turnOff() {
        act({ PhotoBackup.go(asked: true) }) { [self] in
            try await desk.turnOff { await PhotoBackup.stop() }
            return nil
        }
    }
    func change(_ to: @escaping @Sendable (inout BackupChoice) -> Void) {
        if view == nil {
            to(&draft.choice)
            measure()
        } else { act({ [self] in PhotoBackup.go() }) { [self] in try await desk.change(to); return nil } }
    }
    func answer(_ drawn: BackupView) {
        guard case .question(let question) = drawn.asks else { return }
        guard drawn.asks == view?.asks, drawn.place == view?.place else { return changed() }
        act({ [self] in PhotoBackup.go() }) { [self] in Self.words(try await desk.answer(question)) }
    }
    func again() { act({ [self] in PhotoBackup.go() }) { [self] in Self.words(try await desk.startAgain()) } }
    /* Just the photos it was said of, each as it was then. */
    func anyway(_ which: BackupWait, _ drawn: BackupView) {
        guard let found = drawn.found, let place = drawn.place else { return }
        guard place == view?.place else { return changed() }
        act({ [self] in PhotoBackup.go(asked: true) }) { [self] in
            switch which {
            case .maybe: try await vault.backUpAnyway(found.asked, to: place)
            case .placeInVideo: try await vault.backUpAnyway(found.placeInVideo, to: place)
            case .placeUnread: try await vault.backUpAnyway(found.placeUnread, to: place)
            case .room, .tooLarge, .again: break
            }
            return nil
        }
    }
    func older(all: Bool, _ drawn: BackupView) {
        guard let place = drawn.place else { return }
        guard place == view?.place else { return changed() }
        putAway = true
        act({ [self] in PhotoBackup.go(asked: all) }) { [self] in try await desk.older(all: all, at: place); return nil }
    }
    func once() { PhotoBackup.go(asked: true) }
    /* `elsewhere`: it lies in a folder that is in the Trash itself. */
    func putBack(_ elsewhere: @escaping () -> Void) {
        guard let place = view?.place else { return }
        act { [self] in
            if try await desk.putBack(place) { PhotoBackup.go() } else { elsewhere() }
            return nil
        }
    }

    // MARK: The folder picker

    func folders(in here: Places.Folder?) async throws -> (BackupFolders, [String: Places.Folder]) {
        let to: SaveTargets
        if let targets, targets.stands() { to = targets } else {
            guard let sync = FamilySync.shared(for: vault) else { throw SaveTargets.SessionEnded() }
            // In the app itself: with App lock on it is open, or nobody would see this.
            to = SaveTargets(vault: vault, families: sync) { (try? AppLock.shared.requireOpen()) == nil ? nil : SharedKeychain.session }
            targets = to
        }
        let now = view.flatMap { its in its.place.map { BackupGoal(name: its.folder ?? "", place: $0, group: its.group) } } ?? goal
        let others = (try? await desk.others()) ?? [:], own = try await vault.loadWorkspace().workspaceId
        /* The same id in two drives is two folders. */
        func place(_ one: Places.Folder) -> BackupPlace { BackupPlace(space: (one.workspaceId ?? own).lowercased(), folder: one.id.lowercased()) }
        let chosen = now?.place.map { BackupPlace(space: $0.space.lowercased(), folder: $0.folder.lowercased()) }
        var at: [String: Places.Folder] = [:]
        func row(_ one: Places.Folder) -> BackupFolder {
            let its = place(one), id = "\(its.space) \(its.folder)"
            at[id] = one
            return BackupFolder(id: id, name: one.name, also: others[its]?.joined(separator: " and "), picked: its == chosen)
        }
        func inside(_ folder: Places.Folder) async throws -> [BackupFolder] {
            try await to.folders(in: folder).map { row(Places.Folder(id: $0.id, name: $0.name, groupId: folder.groupId, workspaceId: folder.workspaceId)) }
        }
        if let here {
            let family = here.groupId == nil ? nil : try? await to.listFamilies().first { $0.groupId == here.groupId }?.name
            return (BackupFolders(name: here.name, groups: [(nil, try await inside(here))], usable: true, family: family ?? nil), at)
        }
        // The one picked stands first, above whose folders the others are.
        let picked = now.flatMap { goal in goal.place.map { row(Places.Folder(id: $0.folder, name: goal.name, groupId: goal.group, workspaceId: goal.group == nil ? nil : $0.space)) } }
        guard let root = try await vault.loadWorkspace().root?.id else { throw SaveTargets.SessionEnded() }
        var groups: [(title: String?, folders: [BackupFolder])] = [(nil, picked.map { [$0] } ?? [])]
        groups.append(("My files", try await inside(Places.Folder(id: root, name: "My files")).filter { $0.id != picked?.id }))
        for family in (try? await to.listFamilies()) ?? [] { groups.append((family.name, family.folders.map(row).filter { $0.id != picked?.id })) }
        return (BackupFolders(groups: groups, usable: picked != nil), at)
    }
    func newFolder(_ name: String, in here: Places.Folder?) async -> String? {
        do {
            let parent: String
            if let here { parent = here.id } else {
                guard let root = try await vault.loadWorkspace().root?.id else { throw SaveTargets.SessionEnded() }
                parent = root
            }
            _ = try await vault.createFolder(in: parent, of: here?.workspaceId, name: name)
            return nil
        } catch { return Self.words(error) }
    }
    /*
     * "Use this folder". Before Turn on, who can open it is shown on its row; once backup is on, the press is the yes to who is
     * named, so it is given back where somebody has to be. `done`: the picker may close.
     */
    func use(_ here: Places.Folder, _ done: @escaping () -> Void) async -> BackupGoal? {
        do {
            let space = if let its = here.workspaceId { its } else { try await vault.loadWorkspace().workspaceId }
            let to = try await desk.goal(BackupPlace(space: space, folder: here.id), name: here.name)
            if view == nil {
                draft.goal = to
                measure()
                done()
            } else if to.unknown { problem = "Couldn’t check who can open \(to.name). Try again in a moment." } else if to.question != nil { return to } else { move(to, done) }
        } catch { problem = Self.words(error) }
        return nil
    }
    func move(_ to: BackupGoal, _ done: @escaping () -> Void) {
        guard let choice = view?.choice, let place = to.place else { return }
        putAway = false
        act({ [self] in done(); PhotoBackup.go() }) { [self] in Self.words(try await desk.choose(choice, at: place, answering: to.question, fromToday: false)) }
    }

    // MARK: Words

    /* What the card says, from what the desk found. */
    static func status(_ view: BackupView, family: String?) -> BackupStatus {
        let folder = view.folder ?? "the folder"
        switch view.asks {
        case .question(let question):
            let who = BackupWords.named(question.folders.flatMap(\.who), family: family)
            return .folder(name: folder, matter: question.isFirst ? .newPhone(who: who) : .morePeople(with: who, by: nil))
        case .update: return .folder(name: folder, matter: .needsUpdate)
        case .again: return .folder(name: folder, matter: .unchecked)
        case nil: break
        }
        if view.place == nil { return .folder(name: folder, matter: .gone) }
        if PhoneLibrary.access == .none { return .unseen }
        guard let found = view.found else { return .begun }
        // Asked, and not yet known by whom: it can't be said now.
        let its = BackupStatus(found, folder: folder) { at in
            let day = changedLabel(at) ?? ""
            return "Last photo " + day.prefix(1).lowercased() + day.dropFirst()
        } ?? .folder(name: folder, matter: .unchecked)
        if PhoneLibrary.access == .some, case .done(_, let photos, _) = its { return .somePhotos(photos: photos) }
        return its
    }
}

/* Opened from Settings. */
struct BackupPages: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var model: BackupModel
    @State private var page: Page?
    @State private var refused = false
    let onPlan: () -> Void
    let onTrash: () -> Void

    private enum Page: Hashable { case folder, who }

    init(vault: Vault, onPlan: @escaping () -> Void, onTrash: @escaping () -> Void) {
        _model = State(initialValue: BackupModel(vault))
        (self.onPlan, self.onTrash) = (onPlan, onTrash)
    }

    var body: some View {
        Group {
            if let view = model.view { status(view) } else if model.loaded {
                BackupIntroView { Task { refused = await !model.allowed() } }
                    .navigationDestination(isPresented: $model.choosing) { choices.navigationDestination(item: $page, destination: opened) }
            } else { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Alpine.ground) }
        }
        .task {
            // Followed for as long as it is on the screen.
            while !Task.isCancelled {
                if !model.busy { await model.look() }
                try? await Task.sleep(for: .seconds(5))
            }
        }
        .alert("HushOS can’t see your photos", isPresented: $refused) {
            Button("Open Settings", action: phoneSettings)
            Button("Cancel", role: .cancel) {}
        }
        .onChange(of: model.problem) { if let problem = model.problem { store.notify(problem); model.problem = nil } }
    }

    private func status(_ view: BackupView) -> some View {
        let its = BackupModel.status(view, family: family(view.group))
        var older: Int? { if case .older(let photos, _, _, _, _) = its { photos } else { nil } }
        return BackupStatusView(card: BackupWords.card(its), rows: rows, press: press, actions: actions(its, view)) { model.anyway($0, view) }
            .navigationDestination(item: $page, destination: opened)
            .sheet(isPresented: Binding { older != nil && !model.putAway } set: { if !$0 { model.putAway = true } }) {
                BackupOlderView(photos: older ?? 0, onAll: { model.older(all: true, view) }, onNew: { model.older(all: false, view) })
            }
    }

    private var turnsOnToday: Bool { model.fromToday || !size.fits }
    private var choices: some View {
        let goal = model.goal, today = turnsOnToday
        return BackupChoicesView(rows: rows, size: size, press: press, onTurnOn: { model.turnOn(goal, today: today) }, onPlan: onPlan)
            .alert("Set up photo backup again?", isPresented: $model.anew) {
                Button("Set up again") { model.turnOn(goal, today: today, anew: true) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("HushOS can’t use what your devices chose before. Your other devices will ask you again.")
            }
    }

    @ViewBuilder private func opened(_ page: Page) -> some View {
        switch page {
        case .folder: BackupFolderPage(model: model, here: nil) { self.page = nil }
        case .who:
            let who: [BackupOpener] = if case .others(let its) = model.view?.audience { its } else { [] }
            BackupWhoView(folder: rows.place, people: BackupWords.people(who, family: family(model.view?.group))) { self.page = .folder }
        }
    }

    private func family(_ group: String?) -> String? { store.familyList?.first { $0.id == group }?.name }
    private func phoneSettings() { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }

    private var press: BackupPresses {
        BackupPresses(onBackup: { if !$0 { model.turnOff() } }, onFolder: { page = .folder }, onStart: { model.start(today: !model.fromToday) }, onWho: { page = .who },
                      onVideos: { on in model.change { $0.videos = on } }, onMobileData: { on in model.change { $0.mobileData = on } })
    }

    /* The rows as they stand: what is on, or what is chosen before Turn on. */
    private var rows: BackupRows {
        let what = PhoneLibrary.access == .some ? "Chosen photos" : "Everything"
        guard let view = model.view else {
            let who = model.goal.map { $0.unknown ? "Couldn’t check" : BackupWords.who($0.question?.folders.flatMap(\.who) ?? []) } ?? ""
            return BackupRows(what: what, place: model.goal?.name ?? "", who: who, consent: BackupWords.consent(model.goal?.question?.folders.flatMap(\.who) ?? [], family: family(model.goal?.group)), fromToday: model.fromToday, videos: model.choice.videos, mobileData: model.choice.mobileData)
        }
        let others: String? = if case .others(let who) = view.audience { BackupWords.who(who) } else { nil }
        return BackupRows(what: what, place: view.place == nil ? "None" : view.folder ?? "", who: others ?? "Only you", others: others, videos: view.choice.videos, mobileData: view.choice.mobileData)
    }

    private var size: BackupSize {
        let takes = model.takes ?? BackupTakes(photos: 0, bytes: 0), left = store.accountAllowance.flatMap { Int64($0.availableBytes) }
        let fits = left.map { takes.bytes <= UInt64(max(0, $0)) } ?? true
        let room = fits || takes.bytes == 0 ? nil : left.map { Int(UInt64(max(0, $0)) / max(takes.bytes / UInt64(takes.photos), 1)) }
        return BackupSize(photos: takes.photos, size: formatSpace(Int64(clamping: takes.bytes)), free: left.map(formatSpace) ?? "Couldn’t check", fits: fits, room: room, known: model.takes != nil)
    }

    /* What can be done about how it stands: the approved buttons, the blue one first. */
    private func actions(_ status: BackupStatus, _ view: BackupView) -> [BackupAction] {
        let another = BackupAction(label: "Choose another folder") { page = .folder }
        switch status {
        case .older: return [BackupAction(label: "Back up all") { model.older(all: true, view) }, BackupAction(label: "Only new ones") { model.older(all: false, view) }]
        case .full: return [BackupAction(label: "Storage and plan", act: onPlan)]
        case .held(.battery, _, _, _): return [BackupAction(label: "Back up now", quiet: true) { model.once() }]
        case .somePhotos: return [BackupAction(label: "Allow all photos", act: phoneSettings)]
        case .unseen: return [BackupAction(label: "Open Settings", act: phoneSettings)]
        case .folder(_, let matter):
            switch matter {
            case .morePeople: return [BackupAction(label: "Keep backing up here") { model.answer(view) }, another]
            case .newPhone: return [BackupAction(label: "Keep backing up") { model.answer(view) }]
            case .inTrash: return [BackupAction(label: "Put it back") { model.putBack(onTrash) }, another]
            case .gone, .cannotAdd, .cannotOpen: return [another]
            case .unchecked: return view.asks == .again ? [BackupAction(label: "Choose again") { model.again() }] : []
            default: return []
            }
        default: return []
        }
    }
}

/* One level of the folder picker; the next is pushed on top. `done`: a folder was taken. */
private struct BackupFolderPage: View {
    let model: BackupModel
    let here: Places.Folder?
    let done: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var at: BackupFolders?
    @State private var inside: [String: Places.Folder] = [:]
    @State private var next: Places.Folder?
    @State private var asked: BackupGoal?
    @State private var naming = false
    @State private var name = ""

    var body: some View {
        BackupFolderView(at: at ?? BackupFolders(name: here?.name, groups: [], usable: false, makes: false, reading: true), onOpen: { next = inside[$0.id] }, onNew: { (name, naming) = ("", true) }, onUse: use)
            .navigationDestination(item: $next) { BackupFolderPage(model: model, here: $0, done: done) }
            .task { await list() }
            .alert("New folder", isPresented: $naming) {
                TextField("Name", text: $name)
                Button("Create") { Task { if let said = await model.newFolder(name.trimmingCharacters(in: .whitespaces), in: here) { model.problem = said } else { await list() } } }
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                Button("Cancel", role: .cancel) {}
            }
            // Another folder that others can open, chosen while backup is on: they are named before anything goes there.
            .alert("Back up to \(asked?.name ?? "")?", isPresented: Binding { asked != nil } set: { if !$0 { asked = nil } }, presenting: asked) { to in
                Button("Use this folder") { model.move(to, done) }
                Button("Cancel", role: .cancel) {}
            } message: { to in
                Text(BackupWords.consent(to.question?.folders.flatMap(\.who) ?? [], family: at?.family).joined(separator: " "))
            }
    }

    private func list() async {
        do { (at, inside) = try await model.folders(in: here) } catch { if !Task.isCancelled { model.problem = BackupModel.words(error) } }
    }
    /* At the top it is the one that is picked already. */
    private func use() {
        guard let here else { return done() }
        Task { asked = await model.use(here, done) }
    }
}
