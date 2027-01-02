import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

extension OnFakeDrive {
    /*
     * The question before an image editor's save (who can open the file now), over a Drive server whose answers change or
     * come late: what another device changed is in them, a close, a lock or the screen going while one is asked leaves
     * nothing that can still save, and Save on top asks again.
     */
    @MainActor @Suite(.timeLimit(.minutes(10))) struct ImageDecisionsTests {
        /* Holds one answer until it is let go of, and says when it is being waited for. */
        final class Late: @unchecked Sendable {
            private let gate = DispatchSemaphore(value: 0)
            private let lock = NSLock()
            private var waited = false
            var waiting: Bool { lock.withLock { waited } }
            func wait() {
                lock.withLock { waited = true }
                _ = gate.wait(timeout: .now() + 20)
            }
            func letGo() { gate.signal() }
        }

        private static let removing = ImageEdit(removeDetails: true)

        private func ready(_ server: FakeDrive) async throws -> (Vault, Opened) {
            let vault = try await CompressWalkTests().readyVault(server)
            // G, inside B, inside the top folder: judged as the file a save writes.
            return (vault, try await vault.resolve(server.g))
        }

        /* What the account shares, as the server lists it from now on: a link on each of `nodes`. */
        nonisolated private func link(_ nodes: [String], on server: FakeDrive, late: Late? = nil) {
            server.intercept = { method, parts, _ in
                guard method == "GET", parts.suffix(2) == ["shares", "given"] else { return nil }
                late?.wait()
                let rows: [Any] = try nodes.map { id in
                    ["id": "link-\(id)", "keyEpoch": 1, "hasPassword": false, "useCount": 0, "createdAt": "2026-12-01T00:00:00Z",
                     "node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(server.nodes[id]!))] as [String: Any]
                }
                return (200, ["shares": [Any](), "links": rows, "people": [Any]()])
            }
        }

        /* What the server says now: who can open the file as it lists it, and `versions`. */
        private func now(_ vault: Vault, _ file: Opened, versions: [String] = ["opened"]) -> ImageDecisions.Ask {
            { _ in .init(audience: try await vault.asked(of: file, family: false, versions: false, firstName: { $0.name }).audience, versions: versions, mayReplace: true) }
        }

        private func editor() -> ImageDecisions {
            let editor = ImageDecisions()
            editor.state = .on()
            editor.marking.remove(true)
            return editor
        }

        private func until(_ check: () -> Bool) async throws {
            for _ in 0..<2000 where !check() { try await Task.sleep(for: .milliseconds(5)) }
            #expect(check())
        }

        /* Nothing changes but B's parent, and this phone's rows still say it is under the top folder. */
        @Test func aFolderMovedByAnotherDeviceIsJudgedWhereItIsNow() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            link([server.a], on: server)
            #expect(try await vault.sharingNow(of: file, firstName: { $0.name }) == .init(shared: false, who: nil))
            var moved = try JSONSerialization.jsonObject(with: JSONEncoder().encode(server.nodes[server.b]!)) as! [String: Any]
            moved["parentId"] = server.a
            let b = try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: moved))
            server.locked { server.nodes[server.b] = b }
            #expect(try await vault.sharingNow(of: file, firstName: { $0.name }) == .init(shared: true, who: "Anyone with the link"))
            let editor = editor()
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            try await until { !steps.isEmpty }
            #expect(steps == [.ask(.init(reason: .location, who: "Anyone with the link", onTopOf: nil, mayReplace: true))])
        }

        /* Only this person can open the file, so the answer, when it comes, would have saved it behind the question. */
        @Test func aCloseWhileWhoCanOpenItIsAskedLeavesNothingThatSaves() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            let late = Late()
            link([], on: server, late: late)
            let editor = editor()
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            try await until { late.waiting }
            // The save is about this edit: nothing changes it meanwhile.
            editor.marking.remove(false)
            #expect(editor.asking && editor.marking.list.removeDetails)
            #expect(editor.close() == .askDiscard)
            #expect(!editor.asking)
            late.letGo()
            // Keep editing: the edit is free again, and its next save asks for itself.
            link([], on: server)
            editor.marking.add(.rotate(turns: 1))
            #expect(editor.marking.list.operations.count == 1)
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            try await until { !steps.isEmpty }
            try await Task.sleep(for: .milliseconds(300))
            #expect(steps == [.version(onTopOf: nil)])
        }

        /*
         * Save in the middle of a drag, or of a text: what is held or typed is in the edit that is asked about, and no finger, key
         * or menu changes that edit until it is answered. Fails if a save is asked about without the box as it was dragged, or if
         * a redaction can be moved under its own question.
         */
        @Test func whatIsDraggedOrTypedIsInTheEditAskedAboutAndNothingChangesItAfter() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            let late = Late()
            link([], on: server, late: late)
            let editor = ImageDecisions()
            editor.state = .on()
            editor.marking = ImageMarking(width: 256, height: 192)
            editor.marking.add(.redact(left: 10, top: 10, width: 40, height: 30, colour: 0))
            editor.marking.select(0)
            editor.marking.pressed(at: CGPoint(x: 30, y: 25), unit: 1)
            editor.marking.dragged(to: CGPoint(x: 90, y: 85), unit: 1)
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            let asked = ImageEdit([.redact(left: 70, top: 70, width: 40, height: 30, colour: 0)])
            #expect(editor.marking.list.asking == asked)
            editor.marking.dragged(to: CGPoint(x: 10, y: 10), unit: 1)
            editor.marking.released(unit: 1)
            editor.marking.pressed(at: CGPoint(x: 90, y: 85), unit: 1)
            editor.marking.dragged(to: CGPoint(x: 20, y: 20), unit: 1)
            editor.marking.released(unit: 1)
            editor.marking.recolour(0xFFFFFF)
            editor.marking.nudge(x: 5, y: 0, unit: 1)
            editor.marking.delete()
            editor.marking.undo()
            editor.marking.editText(0)
            #expect(editor.marking.edit == asked && editor.marking.typing == nil && editor.marking.live == nil)
            late.letGo()
            try await until { !steps.isEmpty }
            // And with the question up.
            editor.marking.delete()
            #expect(steps == [.ask(.init(reason: .redaction, who: nil, onTopOf: nil, mayReplace: true))] && editor.marking.edit == asked)
            editor.marking.answered()

            editor.marking.choose(.text)
            editor.marking.pressed(at: CGPoint(x: 150, y: 150), unit: 1)
            editor.marking.released(unit: 1)
            editor.marking.typed("Hi")
            let typed = editor.marking.ask()
            #expect(typed.operations.count == 2 && editor.marking.typing == nil)
            editor.marking.typed("Hidden")
            #expect(editor.marking.edit == typed)
        }

        /* The file was this person's alone at the first save, and is shared while "This file changed" is up. */
        @Test func saveOnTopAsksAgainWhoCanOpenIt() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            link([], on: server)
            let editor = editor()
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            try await until { !steps.isEmpty }
            // That save came back stale; the list is still held for the choices.
            let late = Late()
            link([server.g], on: server, late: late)
            editor.saveOnTop(of: "theirs", after: .version, ask: now(vault, file, versions: ["theirs", "opened"])) { steps.append($0) }
            try await until { late.waiting }
            editor.marking.remove(false)
            #expect(editor.asking && editor.marking.list.removeDetails)
            late.letGo()
            try await until { steps.count == 2 }
            #expect(steps == [.version(onTopOf: nil), .ask(.init(reason: .location, who: "Anyone with the link", onTopOf: "theirs", mayReplace: true))])
            #expect(editor.marking.list.asking == Self.removing)
            // Replace and delete was confirmed before the stale answer: its confirmation again, whoever can open it.
            editor.saveOnTop(of: "theirs", after: .replace(.redaction), ask: { _ in .init(audience: .init(shared: false, who: nil), versions: nil, mayReplace: true, changes: 5) }) { steps.append($0) }
            try await until { steps.count == 3 }
            #expect(steps.last == .confirm(.init(reason: .redaction, who: nil, onTopOf: "theirs", mayReplace: true, changes: 5)))
            // Theirs isn't this person's to delete: asked again, with a new file as the only answer.
            editor.saveOnTop(of: "theirs", after: .replace(.redaction), ask: { _ in .init(audience: .init(shared: false, who: nil), versions: nil, mayReplace: false) }) { steps.append($0) }
            try await until { steps.count == 4 }
            #expect(steps.last == .ask(.init(reason: .redaction, who: nil, onTopOf: "theirs", mayReplace: false)))
        }

        /* What the server says of each version decides whether Replace is offered. Fails if one of somebody else's is passed over. */
        @Test(arguments: [([true, true], true), ([true, false], false), ([nil, nil], true)] as [([Bool?], Bool)])
        func replaceIsOfferedOnlyWhenEveryVersionIsTheirs(_ may: [Bool?], _ offered: Bool) async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            server.intercept = { @Sendable method, parts, _ in
                guard method == "GET", parts.last == "versions" else { return nil }
                let rows = may.enumerated().map { index, may in
                    var row: [String: Any] = ["id": "v\(index)", "objectId": "o\(index)", "contentKeyEnvelope": "", "status": "ready", "contentSuite": 3,
                                              "contentNonce": "", "current": index == 0, "createdAt": "2026-12-01T00:00:00Z"]
                    if let may { row["mayDelete"] = may }
                    return row
                }
                return (200, ["versions": rows])
            }
            let now = try await vault.asked(of: file, family: true, versions: true, firstName: { $0.name })
            #expect(now.versions == ["v0", "v1"] && now.mayReplace == offered)
        }

        /*
         * The location settled (a new file without it), then someone else saves that file: their version is in its history,
         * so the next save asks, on top of it, or over this session's own once they restored that.
         */
        @Test func theirVersionIsAskedAboutWhateverWasSettledBefore() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            link([server.g], on: server)
            let editor = editor()
            editor.state.landed(editor.marking.edit, as: "mine", .newFile)
            editor.marking.add(.rotate(turns: 1))
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "mine", ask: now(vault, file, versions: ["mine"])) { steps.append($0) }
            try await until { !steps.isEmpty }
            editor.saveOnTop(of: "theirs", after: .version, ask: now(vault, file, versions: ["theirs", "mine"])) { steps.append($0) }
            try await until { steps.count == 2 }
            editor.marking.answered()
            editor.save(over: "mine", ask: now(vault, file, versions: ["theirs", "mine"])) { steps.append($0) }
            try await until { steps.count == 3 }
            let who = "Anyone with the link"
            #expect(steps == [.version(onTopOf: nil), .ask(.init(reason: .location, who: who, onTopOf: "theirs", mayReplace: true)), .ask(.init(reason: .location, who: who, onTopOf: nil, mayReplace: true))])
        }

        /* A refusal of the session, to either question: thrown, so it is ended, and the edit is let go of with nothing decided. */
        @Test(arguments: ["given", "versions"]) func aRefusedSessionDecidesNothing(_ path: String) async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            server.intercept = { @Sendable _, parts, _ in parts.last == path ? (401, ["message": "Sign in"]) : nil }
            let editor = editor()
            var steps: [ImageDecisions.Step] = []
            var refused: [Error] = []
            editor.save(over: "opened", ask: { versions in
                do { return try await vault.asked(of: file, family: false, versions: versions, firstName: { $0.name }) } catch {
                    refused.append(error)
                    throw error
                }
            }) { steps.append($0) }
            try await until { !editor.asking }
            #expect(refused.count == 1 && refused.allSatisfy { endsSession($0, current: server.session) })
            #expect(steps.isEmpty && !editor.marking.list.frozen)
        }

        /* A HEIC's first save makes a new JPEG beside it: who can open it is asked for the name, its versions never. */
        @Test func aHeicsVersionsAreNeverAskedFor() async throws {
            let editor = ImageDecisions()
            editor.state = .on(apart: true)
            editor.marking.remove(true)
            var asked: [Bool] = []
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: { versions in
                asked.append(versions)
                return .init(audience: .unknown, versions: nil, mayReplace: false)
            }) { steps.append($0) }
            try await until { !steps.isEmpty }
            #expect(asked == [false] && steps == [.newFile(.noLocation)])
            // The same photo without a location: nothing for the name to say.
            editor.marking.answered()
            editor.state = .on(apart: true, hasLocation: false)
            editor.save(over: "opened", ask: { _ in .init(audience: .unknown, versions: nil, mayReplace: false) }) { steps.append($0) }
            try await until { steps.count == 2 }
            #expect(steps.last == .newFile(.none))
        }

        /* No answer is possibly shared: asked, never a plain version. */
        @Test func noAnswerIsAskedAbout() async throws {
            let server = try FakeDrive()
            let (vault, file) = try await ready(server)
            server.intercept = { @Sendable _, parts, _ in parts.suffix(2) == ["shares", "given"] ? (500, ["message": "down"]) : nil }
            let editor = editor()
            var steps: [ImageDecisions.Step] = []
            editor.save(over: "opened", ask: now(vault, file)) { steps.append($0) }
            try await until { !steps.isEmpty }
            #expect(steps == [.ask(.init(reason: .location, who: ImageEditing.peopleWhoCanOpen, onTopOf: nil, mayReplace: true))])
        }
    }
}
