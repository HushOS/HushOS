import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * How an upload waits before it is sent again. Tests give the vault a pause of nothing (`Vault.withoutPauses`); a build that
 * did would ask a server in trouble again as fast as it answers, from every phone at once.
 */
extension Vault {
    /* Uploads of this vault are sent again at once. `asked` hears how long the app would have waited. */
    func withoutPauses(_ asked: @escaping @Sendable (Double) -> Void = { _ in }) { retryPause = { asked($0) } }
}

extension OnFakeDrive {
    @Suite struct RetryPauseTests {
        private let folder = FileManager.default.temporaryDirectory.appendingPathComponent("retry-\(UUID().uuidString)", isDirectory: true)

        @Test func aVaultNobodyChangedReallyWaits() async throws {
            let vault = try await RotationTests().readyVault(try FakeDrive())
            let began = ContinuousClock.now
            try await vault.retryPause(0.1)
            #expect(ContinuousClock.now - began >= .milliseconds(100))
        }

        /* At its shortest and longest, for each try: half a second to one, doubling, never past a minute. */
        @Test func eachTryWaitsTwiceAsLongUpToAMinute() {
            let shortest = (1 ... 9).map { Resumable.delay(attempt: $0, random: 0) }
            #expect(shortest == [0.5, 1, 2, 4, 8, 16, 30, 30, 30])
            #expect((1 ... 9).map { Resumable.delay(attempt: $0, random: 1) } == shortest.map { $0 * 2 })
        }

        /* Fails if a part, or a completion no answer came to, is sent again with no wait or always the same one. */
        @Test func aPartAndACompletionAreSentAgainAfterWaitsThatGrow() async throws {
            let server = try FakeDrive()
            let vault = try await RotationTests().readyVault(server)
            _ = try await vault.listChildren(of: server.root)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: folder) }
            let file = folder.appendingPathComponent("a.raw")
            try LargeFile.plain(0, 1000).write(to: file)
            let store = try await LoopbackUploads(into: folder)
            server.storeAt = store.url
            store.drops(3)
            let waits = Locked<[Double]>([])
            await vault.withoutPauses { seconds in waits.value.append(seconds) }
            server.intercept = { _, path, _ in
                if path.last == "complete" { throw URLError(.networkConnectionLost) }
                return nil
            }
            await #expect(throws: DriveAPIError.self) {
                _ = try await vault.upload(source: .file(file), name: "a.raw", mime: nil, in: server.a, replacing: nil, thumbnail: nil, signing: (.own, .own),
                                           attributes: [:], moveOf: nil, progress: { _ in }, settles: true)
            }
            #expect(store.sent.count == 4)
            let part = waits.value.prefix(3), bounds = [0.5 ... 1, 1 ... 2, 2 ... 4]
            #expect(part.count == 3 && zip(part, bounds).allSatisfy { $1.contains($0) }, "\(waits.value)")
            #expect(Array(waits.value.dropFirst(3)) == [1, 2, 3])
        }
    }
}
