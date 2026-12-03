import Foundation
import Testing
@testable import HushOSKit

extension OnFakeDrive {
    /*
     * An upload into a folder someone shared whose share ended, or became a viewer's, while the file went up: its completion is
     * refused, and this phone lets go of what it reserved, which is the owner's room (a full drive for them until it expired).
     * A family manager's pause ended nothing, so that one stays. Fails if a refused completion leaves its upload open,
     * or a pause gives one up.
     */
    @Suite struct UploadAccessTests {
        @Test(arguments: [(404, "not-found", true), (403, "forbidden", true), (403, "held", false)])
        func aCompletionRefusedForLostAccessIsAborted(status: Int, code: String, released: Bool) async throws {
            let server = try FakeDrive()
            let vault = try await AttributesTests().readyVault(server)
            let file = try AttributesTests().file()
            server.intercept = { method, parts, _ in
                method == "POST" && parts.last == "complete" ? (status, ["code": code, "message": "You can’t add to this folder any more."]) : nil
            }
            await #expect(throws: DriveAPIError.self) {
                _ = try await vault.upload(fileURL: file, name: "g.txt", mime: "text/plain", in: server.a, replacing: nil)
            }
            #expect(server.begins.count == 1)
            #expect(server.aborted.count == (released ? 1 : 0))
        }
    }
}
