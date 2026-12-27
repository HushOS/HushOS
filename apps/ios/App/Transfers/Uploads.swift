import HushOSKit
import ImageIO
import PDFKit
import Photos
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import VisionKit

/*
 * Adding files to a folder: the document picker, the photo library, the camera, the document scanner, and
 * the name-clash question (DESIGN.md): asked per file, Replace, Keep
 * both or Skip, each saying what it does, with "Do the same for N others". Keep both
 * names the new copies in a sheet. Home's first-run buttons and every folder share it.
 * A picked folder comes in whole, as on the web: its folders merge with any of the same
 * name already there, at every depth, and each file whose name is taken in its folder
 * gets the same question. Files with free names go at once, picked files and folders alike.
 */
struct StagedFile: Sendable {
    let url: URL
    let name: String
    let type: UTType?
    /* A Live Photo's video, which goes with it; `videoLeft`: it has one that can't. */
    var video: URL?
    var videoLeft = false
    /* Picked on Photos: what its bytes say, for whether it will be there. */
    var said: PhotoSaid?
    /* A scan or a picture just taken: nowhere else. */
    var onlyCopy = false

    var copies: [URL] { [url] + [video].compactMap { $0 } }
    func discard() { for copy in copies { try? FileManager.default.removeItem(at: copy) } }
}

extension View {
    /*
     * `opened`: the row the folder's screen was opened by, which says whose folder it is. `fromPhotos`: pressed on Photos, which
     * won't have every picture: the person is told of those it leaves out.
     */
    func uploadFlow(into folderId: String?, opened: Opened? = nil, named folderName: String = "Files", fromPhotos: Bool = false, importer: Binding<Bool>, folder: Binding<Bool> = .constant(false), photos: Binding<Bool>, camera: Binding<Bool> = .constant(false), scan: Binding<Bool> = .constant(false)) -> some View {
        modifier(UploadFlow(folderId: folderId, opened: opened, folderName: folderName, fromPhotos: fromPhotos, showingImporter: importer, showingFolder: folder, showingPhotos: photos, showingCamera: camera, showingScanner: scan))
    }
}

private struct UploadFlow: ViewModifier {
    @Environment(DriveStore.self) private var store
    let folderId: String?
    let opened: Opened?
    let folderName: String
    let fromPhotos: Bool
    @Binding var showingImporter: Bool
    @Binding var showingFolder: Bool
    @Binding var showingPhotos: Bool
    @Binding var showingCamera: Bool
    @Binding var showingScanner: Bool
    @State private var photoItems: [PhotosPickerItem] = []
    /* Take photo or Scan document asked for a camera this device doesn't have: which one, for the alert's words. */
    @State private var noCamera = false
    /* Whether the open document picker is choosing a folder (its answer comes after the flags are reset). */
    @State private var importingFolder = false
    /*
     * The same-name questions, in an object: they are often set after an await (a folder placed,
     * photos copied out), and a sheet's content built from an earlier body read empty copies of
     * them when they were plain state.
     */
    @State private var questions = UploadQuestions()
    /* Where this folder is, as the screen said when adding began (`noted`). */
    @State private var place: Task<UploadPlace, Never>?

    private var adding: Bool { showingImporter || showingFolder || showingPhotos || showingCamera || showingScanner }
    private func noted() -> Task<UploadPlace, Never>? { place ?? folderId.map { store.uploadPlace($0, opened: opened) } }

    func body(content: Self.Content) -> some View {
        content
            .onChange(of: adding, initial: true) { _, on in if on { place = folderId.map { store.uploadPlace($0, opened: opened) } } }
            // As the phone keeps them: converted for the app, a photo is another file, and a video says it was made as it was picked.
            .photosPicker(isPresented: $showingPhotos, selection: $photoItems, matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
            // One picker for files and folders: a second .fileImporter on the same view never presents.
            .fileImporter(
                isPresented: Binding(get: { showingImporter || showingFolder }, set: { if !$0 { showingImporter = false; showingFolder = false } }),
                allowedContentTypes: showingFolder ? [.folder] : [.item], allowsMultipleSelection: !showingFolder
            ) { result in
                guard case .success(let urls) = result else { return }
                if importingFolder {
                    if let url = urls.first { queueFolder(url) }
                } else {
                    var staged: [StagedFile] = []
                    var full = false
                    for url in urls {
                        do { staged.append(try Self.stage(url)) } catch { if Self.outOfSpace(error) { full = true } }
                    }
                    queue(staged)
                    sayMissing(urls.count - staged.count, full: full)
                }
            }
            .onChange(of: showingFolder) { _, on in if on { importingFolder = true } }
            .onChange(of: showingImporter) { _, on in if on { importingFolder = false } }
            .onChange(of: showingCamera) { _, on in
                // The simulator and some iPads have no camera: say so rather than open nothing.
                if on, !UIImagePickerController.isSourceTypeAvailable(.camera) {
                    showingCamera = false
                    noCamera = true
                // Without room for the photo it would be taken and lost.
                } else if on, !CameraPicker.hasRoom {
                    showingCamera = false
                    store.notify(CameraPicker.noRoom)
                }
            }
            .onChange(of: showingScanner) { _, on in
                if on, !VNDocumentCameraViewController.isSupported {
                    showingScanner = false
                    noCamera = true
                }
            }
            .fullScreenCover(isPresented: $showingCamera) {
                CameraPicker { file in queue([file], asks: false) } failed: { store.notify(CameraPicker.noRoom) }.ignoresSafeArea()
            }
            .fullScreenCover(isPresented: $showingScanner) {
                DocumentScanner { scan in queueScan(scan) } failed: { error in
                    if let words = ErrorWords.say(error, otherwise: "Couldn’t finish the scan. Try scanning again.") { store.notify(words) }
                }
                .ignoresSafeArea()
            }
            .alert("There’s no camera on this device", isPresented: $noCamera) {
                Button("OK", role: .cancel) {}
            }
            .sheet(item: Binding(get: { questions.asking }, set: { questions.asking = $0 })) { asked in
                ClashSheet(
                    name: asked.there, video: asked.replaces == nil ? nil : asked.replacesVideo?.name, folderName: asked.folderName,
                    others: questions.clashes.filter { $0.id != asked.id && questions.answers[$0.id] == nil }.map(\.there),
                    cancel: cancelQuestions
                ) { choice, same in decide(asked, choice, same: same) }
                // Each file starts from the defaults, not from the answer given for the one before.
                .id(asked.id)
                .environment(store)
                .interactiveDismissDisabled()
            }
            .sheet(isPresented: Binding(get: { questions.naming }, set: { questions.naming = $0 })) {
                KeepBothSheet(entries: questions.keeping, taken: questions.stillTaken) { names in
                    send(renamed: names)
                } cancel: { cancelQuestions() }
            }
            .onDisappear { leaveQuestions() }
            .onChange(of: photoItems) { _, items in
                guard !items.isEmpty else { return }
                photoItems = []
                queuePhotos(items)
            }
    }

    private func queuePhotos(_ items: [PhotosPickerItem]) {
        // Copying a long video out of Photos takes a while: a row (and the Live Activity, which can
        // only start while HushOS is on screen) says so from the moment the picker closes.
        let ticket = store.begin(.upload, items.count == 1 ? "1 file from Photos" : "\(items.count) files from Photos")
        store.markWaiting(ticket)
        let session = store.queueSession
        let place = noted()
        Task {
            var staged: [StagedFile] = []
            var full = false
            for item in items {
                do {
                    guard let file = try await PickedPhoto.read(item) else { continue }
                    staged.append(file)
                    guard session.stands else { break }
                } catch {
                    // Not brought down from iCloud, or no room for it here: counted below, and the rest goes on.
                    if Self.outOfSpace(error) { full = true }
                }
            }
            let into = await place?.value
            if fromPhotos, into != nil { staged = await Self.read(staged) }
            store.dismiss(ticket)
            // Signed out while a photo was on its way: what came goes, and nobody is told.
            guard session.keeps(staged.flatMap(\.copies)) else { return }
            var leftOut = 0
            if let into { leftOut = await queue(staged, into: into, in: session) }
            sayMissing(items.count - staged.count, of: " from Photos", full: full, then: photosLeftOut(count: UInt32(leftOut)))
        }
    }

    /*
     * A finished scan: its pages made into one PDF off the main thread (a row says so meanwhile,
     * as for Photos), then sent like a picked file.
     */
    private func queueScan(_ scan: VNDocumentCameraScan) {
        let pages = (0..<scan.pageCount).map { scan.imageOfPage(at: $0) }
        guard !pages.isEmpty else { return }
        let ticket = store.begin(.upload, pages.count == 1 ? "Scan, 1 page" : "Scan, \(pages.count) pages")
        store.markWaiting(ticket)
        // Nowhere else yet, and a sign-out says so.
        store.making(1)
        let session = store.queueSession
        let place = noted()
        Task {
            let file = await Task.detached(priority: .userInitiated) { ScannedPDF.write(pages) }.value
            let into = await place?.value
            store.making(-1)
            store.dismiss(ticket)
            guard session.keeps(file?.copies ?? []), let into else { return }
            if let file { await queue([file], into: into, in: session, asks: false) } else { store.notify("Couldn’t make a PDF of the scan. Try scanning again.") }
        }
    }

    /* Files that are here already: nothing is copied out for them first. `asks`: as below. */
    private func queue(_ files: [StagedFile], asks: Bool = true) {
        guard !files.isEmpty, let place = noted() else { return }
        let session = store.queueSession, count = files.reduce(0) { $0 + $1.copies.count }
        store.making(count)
        Task {
            let into = await place.value
            store.making(-count)
            await queue(files, into: into, in: session, asks: asks)
        }
    }

    /*
     * What the folder holds in the drive noted: as drawn, else asked for, unless this phone is known to be offline. A few seconds
     * at most, which a row says, with background time of its own.
     */
    private func holding(_ folderId: String, in place: UploadPlace, for files: [StagedFile], asks: Bool) async -> [Opened] {
        if let drawn = place.rows(store.folders[folderId], mine: store.myWorkspace) { return drawn }
        guard asks, !store.offline else { return [] }
        let ticket = store.begin(.upload, files.count == 1 ? files[0].name : "\(files.count) files")
        store.markWaiting(ticket)
        defer { store.dismiss(ticket) }
        return await store.inBackground {
            let asked = Task { try? await store.vault.contents(of: folderId, in: place.drive(mine: store.myWorkspace)).items }
            let limit = Task { try? await Task.sleep(for: .seconds(5)); asked.cancel() }
            defer { limit.cancel() }
            return await asked.value ?? []
        }
    }

    /*
     * Picked files for this folder: the free names go at once, each taken one is asked about. `asks`: false for a photo or a scan
     * just taken, which is nowhere else, so nothing is waited for before it is kept; it is named by the time it was taken.
     */
    @discardableResult private func queue(_ files: [StagedFile], into place: UploadPlace, in session: QueueSession, asks: Bool = true) async -> Int {
        guard !files.isEmpty, let folderId else { return 0 }
        let files = asks ? files : files.map { var file = $0; file.onlyCopy = true; return file }
        // Told by a sign-out while the names are asked for.
        let count = files.reduce(0) { $0 + $1.copies.count }
        store.making(count)
        defer { store.making(-count) }
        let children = await holding(folderId, in: place, for: files, asks: asks)
        guard session.keeps(files.flatMap(\.copies)) else { return 0 }
        var taken = children.map(\.name)
        let (free, clashing) = Self.sort(files, into: folderId, named: folderName, holding: children, taken: &taken)
        if !free.isEmpty { store.upload([(folderId, free)], into: place, in: session) }
        // The session ended while they were copied: there is no screen left to ask on.
        if store.closed, !clashing.isEmpty {
            leave(clashing, taken: [folderId: taken], into: place, in: session)
        } else {
            questions.start(clashing, taken: [folderId: taken], into: place, in: session)
        }
        return Self.leftOut(free)
    }

    /*
     * Picked files for one folder, each on its own: the ones whose name a file there has are
     * asked about (each its own question, even two picks of one name), and the rest go under
     * their own name, or the next free one when an earlier pick took it.
     */
    private static func sort(_ files: [StagedFile], into folderId: String, named folderName: String, holding children: [Opened], taken: inout [String]) -> (free: [DriveStore.Outgoing], clashing: [UploadClash]) {
        let existing = children.filter { !$0.isFolder }
        let placements = UploadNames.place(files.map { ($0.name, $0.video != nil) }, existingFiles: existing.map(\.name), taken: &taken)
        var free: [DriveStore.Outgoing] = []
        var clashing: [UploadClash] = []
        for (file, placement) in zip(files, placements) {
            switch placement {
            case .free(let name):
                free.append(DriveStore.Outgoing(file: file, name: name))
            case .clash:
                let replaces = UploadNames.both(file.name, file.video != nil).map(UploadNames.key).map { key in existing.first { UploadNames.key($0.name) == key } }
                clashing.append(UploadClash(file: file, folderId: folderId, folderName: folderName, replaces: replaces[0], replacesVideo: replaces.count > 1 ? replaces[1] : nil))
            }
        }
        return (free, clashing)
    }

    /* A picked folder copied into our temp directory, each file with the folders above it. */
    private struct PickedFolder: Sendable {
        let files: [(file: StagedFile, path: [String])]
        let folders: [[String]]
        let unread: Int
        /* Whether the phone had no room for one of them. */
        let full: Bool
    }

    /* A picked folder: copied out while a row says it is getting ready, then placed and uploaded. */
    private func queueFolder(_ url: URL) {
        guard let folderId else { return }
        // Hidden files and folders stay behind, as they do inside a pick: say so rather than add nothing silently.
        if FolderPick.hidden(url.lastPathComponent) {
            store.notify("“\(url.lastPathComponent)” is hidden, so it wasn’t uploaded.")
            return
        }
        let ticket = store.begin(.upload, url.lastPathComponent)
        store.markWaiting(ticket)
        let session = store.queueSession
        let place = noted()
        Task {
            let picked = await Task.detached { Self.stageFolder(url) }.value
            guard session.keeps(picked?.files.flatMap(\.file.copies) ?? []) else { return store.dismiss(ticket) }
            if let picked, let into = await place?.value {
                // Copied, and nowhere else yet while its folders are looked up and made.
                let count = picked.files.reduce(0) { $0 + $1.file.copies.count }
                store.making(count)
                await add(picked, to: folderId, into: into, in: session)
                store.making(-count)
                if session.stands { sayMissing(picked.unread, of: " in “\(url.lastPathComponent)”", full: picked.full) }
            } else {
                store.notify("Couldn’t open “\(url.lastPathComponent)”. Try choosing it again.")
            }
            store.dismiss(ticket)
        }
    }

    /*
     * The web's order: every folder the pick needs, parents first, reusing one of the same name
     * that is already there; then the files with free names go at once, and each taken name is
     * asked about in turn. The listings read here are the ones the upload checks names against. Every folder is asked for and
     * made in the drive `place` says.
     */
    private func add(_ picked: PickedFolder, to folderId: String, into place: UploadPlace, in session: QueueSession) async {
        // Nothing can be listed or made any more, once the session is over.
        let discard = {
            let copies = picked.files.flatMap(\.file.copies)
            if store.closed { store.sayStopped(dropping: copies, in: session) } else { for copy in copies { try? FileManager.default.removeItem(at: copy) } }
        }
        if store.closed { return discard() }
        await store.sync()
        let drive = place.drive(mine: store.myWorkspace)
        var listings: [String: [Opened]] = [:]
        var made: Set<String> = []
        func listing(_ id: String) async -> [Opened]? {
            if made.contains(id) { return [] }
            if let known = listings[id] { return known }
            do {
                let ticket = store.listingOrder.begin()
                let listed = try await store.vault.contents(of: id, in: drive ?? store.workspace(ofFolder: id))
                let children = listed.items
                listings[id] = children
                // A family folder's rows reach the screen only through refresh(folder:), under its guards; any folder's only
                // when no listing begun since showed first, and never over another drive's.
                if !store.isFamilyFolder(id), store.shows(id, of: drive), store.listingOrder.admits(ticket, of: id) { store.show(listed, in: id) }
                return children
            } catch {
                store.report(error)
                return nil
            }
        }
        var places: [[String]: (id: String, name: String)] = [[]: (folderId, folderName)]
        for path in FolderPick.plan(files: picked.files.map(\.path), folders: picked.folders) {
            guard let name = path.last, let parent = places[Array(path.dropLast())] else { continue }
            guard let children = await listing(parent.id) else { return discard() }
            if let same = children.first(where: { $0.isFolder && $0.name == name }) {
                places[path] = (same.id, same.name)
                continue
            }
            guard let created = await store.createFolder(named: name, in: parent.id, of: drive) else { return discard() }
            made.insert(created.id)
            places[path] = (created.id, created.name)
        }
        // Grouped by destination in pick order; each group is sorted as picked files are.
        var order: [String] = []
        var groups: [String: (name: String, children: [Opened], files: [StagedFile])] = [:]
        for entry in picked.files {
            guard let place = places[entry.path], let children = await listing(place.id) else {
                entry.file.discard()
                continue
            }
            if groups[place.id] == nil {
                order.append(place.id)
                groups[place.id] = (place.name, children, [])
            }
            groups[place.id]?.files.append(entry.file)
        }
        var ready: [(folder: String, items: [DriveStore.Outgoing])] = []
        var clashing: [UploadClash] = []
        var taken: [String: [String]] = [:]
        for id in order {
            guard let group = groups[id] else { continue }
            var names = group.children.map(\.name)
            let sorted = Self.sort(group.files, into: id, named: group.name, holding: group.children, taken: &names)
            taken[id] = names
            if !sorted.free.isEmpty { ready.append((id, sorted.free)) }
            clashing += sorted.clashing
        }
        // Before the questions too: asked about, they would wait on the phone for an answer nobody gives.
        guard session.stands, !store.closed else { return discard() }
        store.upload(ready, into: place, in: session)
        questions.start(clashing, taken: taken, into: place, in: session)
    }

    /*
     * One answer, or one for every file still unasked; keep both suggests the next free name in
     * that folder. Once all are answered, the kept-both names can be changed before anything goes.
     */
    private func decide(_ asked: UploadClash, _ choice: DriveStore.Conflict, same: Bool) {
        let questions = self.questions
        let answering = same ? questions.clashes.filter { $0.id == asked.id || questions.answers[$0.id] == nil } : [asked]
        var free: [String: FreeNames] = [:]
        for clash in answering {
            var name = clash.file.name
            if choice == .keepBoth {
                let taken = free[clash.folderId] ?? FreeNames(taken: questions.claimed[clash.folderId] ?? [])
                free[clash.folderId] = taken
                name = taken.next(name, live: clash.live)
                questions.claimed[clash.folderId, default: []] += UploadNames.both(name, clash.live)
            }
            questions.answers[clash.id] = (choice, name)
        }
        questions.asking = nil
        if let next = questions.clashes.first(where: { questions.answers[$0.id] == nil }) {
            // The next file's question, once this sheet has gone.
            Task { try? await Task.sleep(for: .milliseconds(350)); questions.asking = next }
        } else if !questions.keeping.isEmpty {
            Task { try? await Task.sleep(for: .milliseconds(350)); questions.naming = true }
        } else {
            send(renamed: [:])
        }
    }

    /* Each destination folder gets its replacements and its kept-both copies under their chosen names. */
    private func send(renamed: [UUID: String]) {
        let answered = questions.clashes
        let answers = questions.answers
        guard let place = questions.place, let session = questions.session else { return }
        questions.reset()
        // Each file by its own answer, never by its name: two picks of one name can be answered differently.
        var order: [String] = []
        var outgoing: [String: [DriveStore.Outgoing]] = [:]
        for clash in answered {
            if outgoing[clash.folderId] == nil { order.append(clash.folderId); outgoing[clash.folderId] = [] }
            switch answers[clash.id]?.choice ?? .skip {
            case .skip:
                clash.file.discard()
            case .replace:
                outgoing[clash.folderId]?.append(DriveStore.Outgoing(file: clash.file, name: clash.file.name, replacing: clash.replaces, replacingVideo: clash.replacesVideo))
            case .keepBoth:
                outgoing[clash.folderId]?.append(DriveStore.Outgoing(file: clash.file, name: renamed[clash.id] ?? answers[clash.id]?.name ?? clash.file.name))
            }
        }
        store.upload(order.map { (folder: $0, items: outgoing[$0] ?? []) }.filter { !$0.items.isEmpty }, into: place, in: session)
        if let words = photosLeftOut(count: UInt32(Self.leftOut(Array(outgoing.values.joined())))) { store.notify(words) }
    }

    /* The session ended by itself under an open question: its files can't be asked about any more. */
    private func leaveQuestions() {
        guard store.closed, let session = questions.session, let place = questions.place else { return }
        leave(questions.clashes, taken: questions.claimed, into: place, in: session)
        questions.reset()
    }

    /* Where only the app was locked, what is nowhere else goes on under the next free name, as Keep both would. */
    private func leave(_ clashes: [UploadClash], taken: [String: [String]], into place: UploadPlace, in session: QueueSession) {
        var taken = taken
        for clash in clashes where store.lockedAway && clash.file.onlyCopy {
            let name = UploadNames.freeName(clash.file.name, live: clash.live, among: taken[clash.folderId] ?? [])
            taken[clash.folderId, default: []] += UploadNames.both(name, clash.live)
            store.upload([(clash.folderId, [DriveStore.Outgoing(file: clash.file, name: name)])], into: place, in: session)
        }
        store.sayStopped(dropping: clashes.filter { !store.lockedAway || !$0.file.onlyCopy }.flatMap(\.file.copies), in: session)
    }

    /* Cancel adds none of the files that were asked about; the ones with free names have gone already. */
    private func cancelQuestions() {
        for clash in questions.clashes { clash.file.discard() }
        questions.reset()
    }

    /* Reads the picked folder through a file coordinator, so a provider brings its files down first. */
    nonisolated private static func stageFolder(_ url: URL) -> PickedFolder? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var picked: PickedFolder?
        var problem: NSError?
        NSFileCoordinator().coordinate(readingItemAt: url, options: [], error: &problem) { url in
            let found = FolderPick.read(url)
            var files: [(file: StagedFile, path: [String])] = []
            var full = false
            for file in found.files {
                do { files.append((try stage(file.url), file.path)) } catch { if outOfSpace(error) { full = true } }
            }
            picked = PickedFolder(files: files, folders: found.folders, unread: found.files.count - files.count, full: full)
        }
        return picked
    }

    /* A security-scoped file copied into our temp directory so the upload can read it at leisure. */
    nonisolated private static func stage(_ url: URL) throws -> StagedFile {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        return try place(named: url.lastPathComponent, type: UTType(filenameExtension: url.pathExtension)) { try FileManager.default.copyItem(at: url, to: $0) }
    }

    /* A file of ours for an upload, in a folder of its own, filled by `fill`; a failure leaves nothing of it behind. */
    nonisolated private static func place(named name: String, type: UTType?, _ fill: (URL) throws -> Void) throws -> StagedFile {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try fill(url)
        } catch {
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
            throw error
        }
        return StagedFile(url: url, name: name, type: type)
    }

    @concurrent nonisolated private static func read(_ files: [StagedFile]) async -> [StagedFile] {
        files.map { file in
            var file = file
            file.said = saidOfPhoto(file.url, name: file.name, mime: file.type?.preferredMIMEType)
            return file
        }
    }

    /* How many of those that go up from Photos it won't have, by the names they go under. */
    private static func leftOut(_ files: [DriveStore.Outgoing]) -> Int {
        files.count { file in file.file.said.map { photoLeftOut(name: file.name, mime: file.file.type?.preferredMIMEType, said: $0) } == true }
    }

    /* Whether `error`, or what it came from, is a full phone. */
    nonisolated static func outOfSpace(_ error: Error) -> Bool {
        let error = error as NSError
        if error.domain == NSCocoaErrorDomain, error.code == NSFileWriteOutOfSpaceError { return true }
        if error.domain == NSPOSIXErrorDomain, error.code == Int(ENOSPC) { return true }
        return error.underlyingErrors.contains(where: outOfSpace)
    }

    /* Picked files that didn't come along, said until it is read: whoever picked them would take them for uploaded. */
    private func sayMissing(_ count: Int, of source: String = "", full: Bool, then more: String? = nil) {
        guard count > 0 else {
            if let more { store.notify(more) }
            return
        }
        let more = more.map { " " + $0 } ?? ""
        let files = (count == 1 ? "1 file" : "\(count) files") + source
        if full || !CameraPicker.hasRoom {
            store.notify(count == 1 ? "\(files) wasn’t added. Free up some space, then add it again.\(more)" : "\(files) weren’t added. Free up some space, then add them again.\(more)", untilRead: true)
        } else {
            store.notify("\(files) couldn’t be read, so \(count == 1 ? "it wasn’t" : "they weren’t") added.\(more)", untilRead: true)
        }
    }
}

/* What an upload still asks about: the files whose names are taken where they are going, and the answers so far. */
@MainActor @Observable
private final class UploadQuestions {
    var clashes: [UploadClash] = []
    var answers: [UUID: (choice: DriveStore.Conflict, name: String)] = [:]
    /* Names in each destination folder before any answer: what is there, and the files with free names going in. */
    var taken: [String: [String]] = [:]
    /* The same, with the kept-both names suggested so far. */
    var claimed: [String: [String]] = [:]
    var asking: UploadClash?
    /* All answered, and some are kept both: their names are being chosen. */
    var naming = false
    /* Where the files were being added, and the session they were picked in: the answers change neither. */
    var place: UploadPlace?
    var session: QueueSession?

    func start(_ clashes: [UploadClash], taken: [String: [String]], into place: UploadPlace, in session: QueueSession) {
        guard !clashes.isEmpty else { return }
        self.clashes = clashes
        self.place = place
        self.session = session
        answers = [:]
        self.taken = taken
        claimed = taken
        naming = false
        asking = clashes.first
    }

    /* The files to keep both of, each with the name suggested when it was answered. */
    var keeping: [KeepBothSheet.Entry] {
        clashes.compactMap { clash in
            guard let answer = answers[clash.id], answer.choice == .keepBoth else { return nil }
            return KeepBothSheet.Entry(id: clash.id, original: clash.there, folderId: clash.folderId, folderName: clash.folderName, suggested: answer.name, live: clash.live)
        }
    }

    /* What the new names are checked against: without a name that was held for a Live Photo which isn't going under it after all. */
    var stillTaken: [String: [String]] {
        var left = taken
        for clash in clashes where answers[clash.id]?.choice != .replace {
            for name in clash.held { if let at = left[clash.folderId]?.lastIndex(of: name) { left[clash.folderId]?.remove(at: at) } }
        }
        return left
    }

    func reset() {
        clashes = []
        answers = [:]
        taken = [:]
        claimed = [:]
        asking = nil
        naming = false
        place = nil
        session = nil
    }
}

/* One added file whose name its destination folder already has. */
private struct UploadClash: Identifiable {
    let id = UUID()
    let file: StagedFile
    let folderId: String
    let folderName: String
    /* The file there whose name it has: Replace makes a new version of this one. A Live Photo's video may have one too. */
    let replaces: Opened?
    let replacesVideo: Opened?
    var live: Bool { file.video != nil }
    /* The names it would add there, held for it while it is asked about (`UploadNames.place`). */
    var held: [String] {
        live ? zip([replaces, replacesVideo], UploadNames.both(file.name, true)).compactMap { there, name in there == nil ? name : nil } : []
    }
    /* What is there already, by name: the video's when only that is. */
    var there: String { replaces == nil ? replacesVideo?.name ?? file.name : file.name }
}

/* One clashing file: what should happen to the one being added, and whether the rest follow. */
private struct ClashSheet: View {
    let name: String
    /* A Live Photo's video that is there as well: the answer is for both. */
    let video: String?
    let folderName: String
    let others: [String]
    let cancel: () -> Void
    let decide: (DriveStore.Conflict, Bool) -> Void
    @State private var choice: DriveStore.Conflict = .replace
    @State private var same = true

    var body: some View {
        NavigationStack {
            List {
                Section {
                    option(.replace, "Replace")
                    option(.keepBoth, "Keep both")
                    option(.skip, "Skip")
                } footer: {
                    if let video { Text("\(DriveStore.names([video])) is already here too.") }
                }
                if !others.isEmpty {
                    Section {
                        Toggle("Do the same for \(others.count == 1 ? "1 other" : "\(others.count) others")", isOn: $same).tint(Alpine.primaryFill).alpineRow()
                    } footer: {
                        Text("\(DriveStore.names(others)) \(others.count == 1 ? "is" : "are") already here too.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .alpineGrouped()
            .navigationTitle(name)
            .navigationSubtitle(Text("Already in “\(folderName)”"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
                ToolbarItem(placement: .confirmationAction) { Button("Continue") { decide(choice, same && !others.isEmpty) } }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func option(_ value: DriveStore.Conflict, _ label: String) -> some View {
        Button { choice = value } label: {
            HStack {
                Text(label).fontWeight(choice == value ? .semibold : .regular).foregroundStyle(Alpine.ink)
                Spacer()
                if choice == value { Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Alpine.primary) }
            }
            .contentShape(Rectangle())
        }
        .accessibilityAddTraits(choice == value ? .isSelected : [])
        .alpineRow(selected: choice == value)
    }
}

/*
 * Keeping both: each clashing file gets the name it will carry, suggested free and editable,
 * grouped by the folder it is going to when a picked folder sends them to more than one.
 */
struct KeepBothSheet: View {
    struct Entry: Identifiable {
        let id: UUID
        let original: String
        let folderId: String
        let folderName: String
        let suggested: String
        /* A Live Photo: its video gets the name too. */
        var live = false
    }

    @Environment(\.dismiss) private var dismiss
    let entries: [Entry]
    /* Names already in each destination folder, the files with free names going in included. */
    let taken: [String: [String]]
    let done: ([UUID: String]) -> Void
    var cancel: () -> Void = {}
    @State private var names: [UUID: String] = [:]

    private var folders: [String] {
        var seen: Set<String> = []
        return entries.map(\.folderId).filter { seen.insert($0).inserted }
    }

    private func name(_ entry: Entry) -> String { (names[entry.id] ?? entry.suggested).trimmingCharacters(in: .whitespaces) }

    /* Why a name can't be used: empty, already in that folder, or given to another file going there. */
    private func problem(_ entry: Entry) -> String? {
        let name = name(entry)
        if name.isEmpty { return "Enter a name." }
        let keys = UploadNames.both(name, entry.live).map(UploadNames.key)
        if let there = (taken[entry.folderId] ?? []).first(where: { keys.contains(UploadNames.key($0)) }) { return "“\(there)” is already here too. Try another name." }
        let twice = entries.contains { other in
            other.id != entry.id && other.folderId == entry.folderId && UploadNames.both(self.name(other), other.live).contains { keys.contains(UploadNames.key($0)) }
        }
        return twice ? "Another file going here has this name." : nil
    }

    var body: some View {
        NavigationStack {
            Form {
                ForEach(folders, id: \.self) { folder in
                    let here = entries.filter { $0.folderId == folder }
                    Section {
                        ForEach(here) { entry in
                            VStack(alignment: .leading, spacing: 2) {
                                TextField("Name", text: Binding(get: { names[entry.id] ?? entry.suggested }, set: { names[entry.id] = $0 }))
                                    .textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(Alpine.ink)
                                Text(problem(entry) ?? "Already here: \(entry.original)").font(Theme.Text.footnote)
                                    .foregroundStyle(problem(entry) == nil ? Alpine.inkMuted : Alpine.danger)
                            }
                            .alpineRow()
                        }
                    } header: {
                        SectionTitle(folders.count == 1 ? "New names" : "In “\(here.first?.folderName ?? "")”")
                    }
                }
            }
            .alpineGrouped()
            .navigationTitle("Keep both")
            .navigationSubtitle(Text(entries.count == 1 ? "1 file" : "\(entries.count) files"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss(); cancel() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Upload") { dismiss(); done(Dictionary(uniqueKeysWithValues: entries.map { ($0.id, name($0)) })) }
                        .disabled(entries.contains { problem($0) != nil })
                }
            }
        }
    }
}

/* Take photo: the system camera, the picture saved as a JPEG (`CameraPhoto`). */
private struct CameraPicker: UIViewControllerRepresentable {
    let taken: (StagedFile) -> Void
    /* The photo couldn't be written here. */
    let failed: () -> Void
    @Environment(\.dismiss) private var dismiss

    static let noRoom = "Free up some space, then try again."
    /* Room for a photo, counting what iOS would clear for it; Android asks for as much. */
    static var hasRoom: Bool {
        let room = try? FileManager.default.temporaryDirectory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
        return room.map { $0 >= 32 * 1024 * 1024 } ?? true
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}
    static func dismantleUIViewController(_ picker: UIImagePickerController, coordinator: Coordinator) { coordinator.held() }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let held = AppLock.shared.holds()
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage {
                if let photo = CameraPhoto.write(image, details: info[.mediaMetadata] as? [String: Any] ?? [:]) { parent.taken(photo) } else { parent.failed() }
            }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}

/* Scan document: the system's document camera (edges found, pages straightened), every page of one scan kept. A failure is said; Cancel says nothing. */
private struct DocumentScanner: UIViewControllerRepresentable {
    let scanned: (VNDocumentCameraScan) -> Void
    let failed: (Error) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let camera = VNDocumentCameraViewController()
        camera.delegate = context.coordinator
        return camera
    }

    func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {}
    static func dismantleUIViewController(_ camera: VNDocumentCameraViewController, coordinator: Coordinator) { coordinator.held() }

    /* VisionKit's delegate isn't marked for the main actor, but it calls on the main thread (checked at run time). */
    @MainActor final class Coordinator: NSObject, @preconcurrency VNDocumentCameraViewControllerDelegate {
        let held = AppLock.shared.holds()
        let parent: DocumentScanner
        init(_ parent: DocumentScanner) { self.parent = parent }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
            parent.scanned(scan)
            parent.dismiss()
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) { parent.dismiss() }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
            parent.failed(error)
            parent.dismiss()
        }
    }
}

/* A scan's pages as one PDF in the temporary folder, named "Scan <date> <time>.pdf" as on Android. */
enum ScannedPDF {
    /* Every page is as wide as A4 and as tall as its picture is in proportion; the pictures go in as JPEG. */
    static let pageWidth: CGFloat = 595

    static func write(_ pages: [UIImage]) -> StagedFile? {
        let document = PDFDocument()
        for image in pages {
            guard image.size.width > 0 else { continue }
            let box = CGRect(x: 0, y: 0, width: pageWidth, height: (pageWidth * image.size.height / image.size.width).rounded())
            guard let page = PDFPage(image: image, options: [.mediaBox: NSValue(cgRect: box), .compressionQuality: 0.8, .upscaleIfSmaller: true]) else { return nil }
            document.insert(page, at: document.pageCount)
        }
        guard document.pageCount == pages.count, let data = document.dataRepresentation() else { return nil }
        let name = "Scan \(DatedName.stamp(Date())).pdf"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent(name)
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url)
        } catch { return nil }
        return StagedFile(url: url, name: name, type: .pdf)
    }
}

/*
 * A photo or video picked in Photos: the file as the phone keeps it, under its own name, and a Live Photo's video beside it.
 * Always as files, never in memory: a long video is hundreds of megabytes.
 */
private struct PickedPhoto: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .movie, importing: copied)
        FileRepresentation(importedContentType: .image, importing: copied)
    }

    /* Out of the picker's temporary folder before it goes. */
    private static func copied(_ received: ReceivedTransferredFile) throws -> PickedPhoto {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("picked-" + UUID().uuidString, isDirectory: true)
        let copy = folder.appendingPathComponent(received.file.lastPathComponent)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: received.file, to: copy)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        return PickedPhoto(url: copy)
    }

    /* Nil when Photos has no file for it. */
    static func read(_ item: PhotosPickerItem) async throws -> StagedFile? {
        guard let picked = try await item.loadTransferable(type: PickedPhoto.self) else { return nil }
        let type = UTType(filenameExtension: picked.url.pathExtension) ?? item.supportedContentTypes.first
        var file = StagedFile(url: picked.url, name: picked.url.lastPathComponent, type: type)
        guard type?.conforms(to: .image) == true else { return file }
        do {
            // Nil for any other photo.
            guard let live = try await item.loadTransferable(type: PHLivePhoto.self) else { return file }
            file.video = try await video(of: live, beside: file)
        } catch {
            // Not fetched, or no room for both: added again, it can still come whole.
            guard !UploadFlow.outOfSpace(error), LivePhoto.isLost(error) else {
                file.discard()
                throw error
            }
        }
        file.videoLeft = file.video == nil
        return file
    }

    private static func video(of live: PHLivePhoto, beside picture: StagedFile) async throws -> URL? {
        let resources = PHAssetResource.assetResources(for: live)
        // An edited one's as it looks now, as its picture is.
        guard let resource = resources.first(where: { $0.type == .fullSizePairedVideo }) ?? resources.first(where: { $0.type == .pairedVideo }) else { return nil }
        let url = picture.url.deletingLastPathComponent().appendingPathComponent(LivePhoto.videoName(beside: picture.name))
        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true
        do {
            try await PHAssetResourceManager.default().writeData(for: resource, toFile: url, options: options)
            if await LivePhoto.videoMayGo(url, with: picture.url) {
                // Its own is the day it came into the library; by the picture's the two stay side by side in a list.
                if let date = try? FileManager.default.attributesOfItem(atPath: picture.url.path)[.modificationDate] {
                    try? FileManager.default.setAttributes([.modificationDate: date], ofItemAtPath: url.path)
                }
                return url
            }
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
        try? FileManager.default.removeItem(at: url)
        return nil
    }
}

/* What the camera took, as a JPEG that keeps the camera's details: when it was taken, the lens, and no place, which HushOS doesn't ask for. */
enum CameraPhoto {
    static func write(_ image: UIImage, details: [String: Any]) -> StagedFile? {
        guard let picture = image.cgImage else { return nil }
        let now = Date()
        var said = details
        said[kCGImagePropertyGPSDictionary as String] = nil
        said[kCGImagePropertyOrientation as String] = CGImagePropertyOrientation(image.imageOrientation).rawValue
        said[kCGImageDestinationLossyCompressionQuality as String] = 0.9
        var exif = said[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
        // The camera's clock is the phone's: its zone goes with it, or the photo sorts hours off elsewhere.
        for (key, format) in [(kCGImagePropertyExifDateTimeOriginal, "yyyy:MM:dd HH:mm:ss"), (kCGImagePropertyExifOffsetTimeOriginal, "xxx")] where exif[key as String] == nil {
            exif[key as String] = DatedName.format(format).string(from: now)
        }
        said[kCGImagePropertyExifDictionary as String] = exif
        let name = "Photo \(DatedName.stamp(now)).jpg"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathComponent(name)
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard let file = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(file, picture, said as CFDictionary)
        return CGImageDestinationFinalize(file) ? StagedFile(url: url, name: name, type: .jpeg) : nil
    }
}

private extension CGImagePropertyOrientation {
    init(_ orientation: UIImage.Orientation) {
        self = switch orientation {
        case .up: .up
        case .down: .down
        case .left: .left
        case .right: .right
        case .upMirrored: .upMirrored
        case .downMirrored: .downMirrored
        case .leftMirrored: .leftMirrored
        case .rightMirrored: .rightMirrored
        @unknown default: .up
        }
    }
}

/* The day and time in the name of what is taken here, by the phone's own clock and zone. Android writes the same. */
private enum DatedName {
    static func stamp(_ date: Date) -> String { format("yyyy-MM-dd HH.mm.ss").string(from: date) }

    static func format(_ pattern: String) -> DateFormatter {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = pattern
        return format
    }
}
