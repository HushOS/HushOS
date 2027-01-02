import Foundation
@testable import HushOSKit

/* The current version of a file at a path of the test's, as the app brings it down into the copy it opens (`DriveStore.fetch`). */
extension Vault {
    func downloadCurrent(_ item: Opened, to destination: @Sendable (Opened) async throws -> URL) async throws -> (item: Opened, file: URL) {
        let (row, file) = try await current(item) { row in
            let file = try await destination(row)
            try await self.download(row.id, ref: row.ref, expectedVersionId: row.node.currentVersion?.id, to: file)
            return file
        }
        return (row, file)
    }
}
