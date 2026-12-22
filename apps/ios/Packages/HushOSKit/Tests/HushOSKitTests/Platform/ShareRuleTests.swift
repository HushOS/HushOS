import Foundation
import Testing

/*
 * What Save to HushOS is offered for: the rule the share extension ships, asked as iOS asks it. SaveModel keeps one
 * address and copies every file at once, so more than it takes would be dropped without a word; and a recovery kit
 * inside the account it opens is no way back into it.
 */
@Suite struct ShareRuleTests {
    private let photo = ["public.jpeg"], address = ["public.url"], file = ["public.plain-text", "public.file-url"]
    private let kit = ["public.plain-text", "com.hushos.recovery-kit"]

    /* One group of attachments for each thing shared: apps send several files in one, or one in each. */
    private func offered(_ groups: [[String]]...) throws -> Bool {
        let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: Checkout.file("apps/ios/Share/Info.plist")), format: nil) as? [String: Any]
        let attributes = (info?["NSExtension"] as? [String: Any])?["NSExtensionAttributes"] as? [String: Any]
        let rule = try #require(attributes?["NSExtensionActivationRule"] as? String)
        let items = groups.map { ["attachments": $0.map { ["registeredTypeIdentifiers": $0] }] }
        return NSPredicate(format: rule).evaluate(with: ["extensionItems": items])
    }

    @Test func twentyFilesAndNotOneMore() throws {
        #expect(try offered(Array(repeating: photo, count: 20)))
        #expect(try offered(Array(repeating: file, count: 20)))
        #expect(try !offered(Array(repeating: photo, count: 21)))
        #expect(try !offered(Array(repeating: photo, count: 11), Array(repeating: file, count: 10)))
    }

    @Test func oneAddressAndNotTwo() throws {
        #expect(try offered([address]))
        #expect(try offered([photo, ["com.adobe.pdf"], address, ["public.plain-text"]]))
        #expect(try !offered([address, address]))
        #expect(try !offered([address], [address]))
    }

    @Test func neverTheRecoveryKit() throws {
        #expect(try offered([file]))
        #expect(try !offered([kit]))
        #expect(try !offered([photo], [kit]))
    }
}
