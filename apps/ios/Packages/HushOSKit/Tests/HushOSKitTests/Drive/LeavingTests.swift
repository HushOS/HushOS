import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The question before a file that came through a link, and that can run on a computer, leaves HushOS
 * (docs/editable-links-design.md): about the file that really leaves.
 */
struct LeavingTests {
    private func row(_ name: String, version: String = "v1", byLink: Bool = true, id: String = "f1", workspace: String = "w") -> Opened {
        let node = NodeView(id: id, workspaceId: workspace, parentId: "p", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "",
                            currentVersion: VersionView(id: version, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "",
                                                        plaintextSize: "3", ciphertextSize: "3", readyAt: nil), trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: nil, size: 3, modified: nil, attributes: byLink ? ["sent-link": "l"] : [:]), nodeKey: nil)
    }

    /* A yes holds for that name and version. Fails if a file renamed, replaced or fetched under another name goes on an earlier yes. */
    @Test func aYesIsForTheNameAndTheVersionThatLeave() {
        var agreed = RunAgreed()
        #expect(!agreed.asks(Leaving(row("Notes.txt"))))
        let renamed = Leaving(row("Notes.js"))
        #expect(agreed.asks(renamed))
        agreed.agree(renamed)
        #expect(!agreed.asks(renamed))
        #expect(agreed.asks(Leaving(row("Notes.js", version: "v2"))))
        #expect(agreed.asks(Leaving(row("Notes.js"), version: "v0")))
        #expect(agreed.asks(Leaving(row("Notes.txt"), file: URL(fileURLWithPath: "/tmp/Notes.exe"))))
        #expect(!agreed.asks(Leaving(row("Notes.js", byLink: false))))
        // An item of an archive came as the archive did, and is asked about by its own name.
        let archive = Leaving(row("Photos.zip"))
        #expect(!agreed.asks(archive.holding("Beach.jpg", at: 0)))
        #expect(agreed.asks(archive.holding("Beach.exe", at: 1)))
    }

    /*
     * A copy kept on this phone, whose row may not be here: it goes by what was written down as it was kept. Fails if one that
     * came through a link, or one kept before that was written down, leaves without a word.
     */
    @Test func aKeptCopyIsAskedAboutWithoutItsRow() throws {
        let phone = try KeptStoreTests.Phone()
        try Offline.$home.withValue(phone.home) {
            let sent = try phone.place(), own = try phone.place(sent.nodeId)
            func of(_ place: KeptPlace, byLink: Bool) -> Opened { row("Setup.exe", version: place.versionId, byLink: byLink, id: place.nodeId, workspace: place.workspaceId) }
            func kept(_ place: KeptPlace) throws -> Offline.Entry { try #require(Offline.entries().first { $0.versionId == place.versionId }) }
            let agreed = RunAgreed()
            try phone.put(sent, "sent")
            KeptLists.opened(try phone.key(), userId: phone.userId)
            #expect(Offline.remember(of(sent, byLink: true)))
            #expect(agreed.asks(Leaving(try kept(sent), row: nil)))
            try phone.put(own, "own")
            #expect(Offline.remember(of(own, byLink: false)))
            var entry = try kept(own)
            #expect(!agreed.asks(Leaving(entry, row: nil)))
            entry.byLink = nil
            #expect(agreed.asks(Leaving(entry, row: nil)))
            #expect(!agreed.asks(Leaving(entry, row: of(own, byLink: false))))
            // Of another version its row says nothing.
            #expect(agreed.asks(Leaving(entry, row: row("Setup.exe", version: "v3", byLink: false, id: own.nodeId, workspace: own.workspaceId))))
        }
    }

    /*
     * Where the app hands something to another app: each of these is reached through the question, or is no file of the drive.
     * Fails as soon as another way out is added.
     */
    @Test func everyWayOutIsKnown() throws {
        let app = Checkout.file("apps/ios/App")
        let ways = /UIActivityViewController\(|UIDocumentInteractionController\(url|HandedCopy\.(?:sheet|present)\(|\.fileExporter\(|forExporting/
        var found: [String: Int] = [:]
        for case let file as URL in try #require(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil)) where file.pathExtension == "swift" {
            let count = try String(contentsOf: file, encoding: .utf8).matches(of: ways).count
            if count > 0 { found[file.lastPathComponent] = count }
        }
        #expect(found == [
            // DriveStore.sendCopy and the sheet it puts up, OpenIn's inside handOver, and the kept copy's behind it; and a link's address.
            "Arrivals.swift": 2, "NodeActions.swift": 2, "Viewer.swift": 1,
            // A link's visitor, who isn't asked.
            "Received.swift": 1,
            // The recovery kit and the backup codes.
            "AccountView.swift": 1, "TwoStep.swift": 1,
        ])
    }
}

/* What is deleted for good is what the question counted. */
struct DeletionAskTests {
    /* Something else was picked, or asked about, while it counted. Fails if the count is put to a question about other rows. */
    @Test func aCountIsForItsOwnRowsOnly() {
        var ask = DeletionAsk<[String]>()
        let first = ask.begin()
        let second = ask.begin()
        ask.counted(["Inbox"], first)
        #expect(!ask.shown)
        ask.counted(["Taxes"], second)
        #expect(ask.shown && ask.what == ["Taxes"])
        // Let go of while it counts: the selection changed, or another list is shown.
        let third = ask.begin()
        ask.letGo()
        ask.counted(["Inbox"], third)
        #expect(!ask.shown && ask.what == ["Taxes"])
        // Try again counts while the question it was tapped in closes.
        let again = ask.begin()
        ask.shown = false
        ask.counted(["Work"], again)
        #expect(ask.shown && ask.what == ["Work"])
    }

    /* A folder that doesn't open here is still in its place: what waits below it is found by the way down to each link's folder. */
    @Test func aLinkIsInAFolderAnywhereAboveIt() {
        let count = WaitingCount(linkId: "l", workspaceId: "w", nodeId: "inbox", path: ["top", "work", "inbox"], trashed: [], files: 2, until: "")
        #expect(count.isIn(NodeRef(workspaceId: "W", nodeId: "Work")))
        #expect(count.isIn(NodeRef(workspaceId: "w", nodeId: "inbox")))
        #expect(!count.isIn(NodeRef(workspaceId: "w", nodeId: "taxes")))
        #expect(!count.isIn(NodeRef(workspaceId: "other", nodeId: "work")))
    }
}
