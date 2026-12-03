import Foundation
import Testing

/*
 * Where the kit may keep anything. On a Mac the system's own answers are the person's: a temporary folder shared with
 * everything they run, which a sign-out would empty, and a Library any program can be named a folder in.
 */
@Suite struct KitFoldersTests {
    @Test func onlyAppGroupAsksTheSystemForAFolder() throws {
        let sources = Checkout.file("apps/ios/Packages/HushOSKit/Sources/HushOSKit")
        let asks = ["temporaryDirectory", "NSTemporaryDirectory", "containerURL(", "NSHomeDirectory", "homeDirectoryForCurrentUser", "applicationSupportDirectory",
                    "cachesDirectory", "documentDirectory", "itemReplacementDirectory"]
        let files = try #require(FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil)).compactMap { $0 as? URL }.filter { $0.pathExtension == "swift" }
        #expect(files.contains { $0.lastPathComponent == "AppGroup.swift" }, "not the kit's sources")
        var found: [String] = []
        for file in files where file.lastPathComponent != "AppGroup.swift" {
            let text = try String(contentsOf: file, encoding: .utf8)
            for line in text.split(separator: "\n") where !line.drop(while: { $0 == " " }).hasPrefix("//") && !line.drop(while: { $0 == " " }).hasPrefix("*") {
                if let ask = asks.first(where: { line.contains($0) }) { found.append("\(file.lastPathComponent): \(ask)") }
            }
        }
        #expect(found.isEmpty, "use AppGroup.temporary, AppGroup.container or AppGroup.support")
    }
}
