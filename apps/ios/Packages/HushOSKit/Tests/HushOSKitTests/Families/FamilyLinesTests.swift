import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The words of a family folder item's mark and Info, over verdicts as the core returns them
 * (the twins of integrity-lines.test.ts): what a server could steer by what it serves must
 * never read as clean, vouched for, or someone's fault.
 */
@Suite struct FamilyLinesTests {
    let group = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a"
    let me = "00000001-abcd-4abc-8abc-abcdefabcdef"
    let maya = "00000002-abcd-4abc-8abc-abcdefabcdef"
    let sam = "00000003-abcd-4abc-8abc-abcdefabcdef"

    var names: FamilyNames {
        FamilyNames(userId: me, checked: [:], family: "Lindqvist family",
                    members: [maya: .init(name: "Maya Lindqvist", email: "maya@example.com"), sam: .init(name: "Sam Lindqvist", email: "sam@example.com")])
    }

    func judged(_ verdict: GroupVerdict, by signer: String, via: String? = nil, note: RekeyNote? = nil, _ record: FamilyRecordKind = .metadata) -> FamilyJudged {
        FamilyJudged(record: record, verdict: verdict, via: via, signer: signer, note: note)
    }

    /*
     * Someone nobody checked (a family taken on first use): no mark, and Info names who added the
     * content (the version's writer before the name's), as the family serves them. Fails if the
     * writer goes unnamed, if the name's writer stands in for the content's, or if one is named
     * where a mark speaks, where the family vouches, or for this account's own records.
     */
    @Test func anUncheckedWriterIsNamedOnlyWhenNothingElseSpeaks() {
        let added = FamilySync.verdict([judged(.seen, by: sam), judged(.seen, by: maya, .version)], names: names, groupId: group)
        #expect(added.mark == nil)
        #expect(added.seen == FamilySeen(name: "Maya Lindqvist", userId: maya, email: "maya@example.com"))
        #expect(FamilySync.verdict([judged(.seen, by: sam)], names: names, groupId: group).seen?.userId == sam)

        // A mark speaks instead: no "Added by" beside it.
        let marked = FamilySync.verdict([judged(.seen, by: sam), judged(.formerMember, by: maya, .version)], names: names, groupId: group)
        #expect(marked.mark != nil && marked.seen == nil)
        // Nor a maker, whom only a content that checked names: this account's own as a file made of a sent one is signed, too.
        #expect(marked.maker == nil && added.maker == nil)
        #expect(FamilySync.verdict([judged(.savedFromLink, by: me), judged(.savedFromLink, by: me, .version)], names: names, groupId: group).maker == "You")
        // Vouched for by the family, this account's own, a re-key, or someone nobody can name: none.
        #expect(FamilySync.verdict([judged(.verified, by: sam, via: group)], names: names, groupId: group).seen == nil)
        #expect(FamilySync.verdict([judged(.seen, by: me)], names: names, groupId: group).seen == nil)
        #expect(FamilySync.verdict([judged(.seen, by: "00000009-abcd-4abc-8abc-abcdefabcdef")], names: names, groupId: group).seen == nil)
        let rekey = RekeyNote(writer: maya, by: sam, integrity: .seen, bound: true)
        #expect(FamilySync.verdict([judged(.seen, by: sam, note: rekey)], names: names, groupId: group).seen == nil)
    }

    /* A member's name is whatever they called themselves: one short line wherever it is said, and their address whole. */
    @Test func aMembersNameIsOneShortLineInWhatIsSaidOfThem() {
        let address = String(repeating: "a", count: 80) + "@example.com"
        let names = FamilyNames(userId: me, checked: [:], family: "Lindqvist family",
                                members: [sam: .init(name: "Sam\n\n\u{202E}" + String(repeating: "x", count: 200), email: "sam@example.com"),
                                          maya: .init(name: "\u{202E}\n", email: address)])
        let shown = "Sam " + String(repeating: "x", count: 59) + "…"
        func said(_ who: String) -> String? {
            FamilySync.verdict([judged(.seen, by: who)], names: names, groupId: group).seen.map { SeenWriter(name: $0.name, id: $0.userId, email: $0.email, groupId: group).shown }
        }
        #expect(said(sam) == "\(shown) (sam@example.com)")
        #expect(FamilySync.verdict([judged(.formerMember, by: sam)], names: names, groupId: group).mark?.lines.joined().contains("\(shown) (sam@example.com)") == true)
        #expect(said(maya) == address)
    }

    /* A removed member's file: Unverified, said as the mark says it, never "Verified by" the family. */
    @Test func aFormerMembersFileIsUnverifiedAndNamedAsTheServerNamesThem() {
        let verdict = FamilySync.verdict([judged(.formerMember, by: sam), judged(.formerMember, by: sam, .version)], names: names, groupId: group)
        let mark = try? #require(verdict.mark)
        #expect(mark?.label == "Unverified" && mark?.danger == false)
        #expect(mark?.lines == ["Written by Sam Lindqvist (sam@example.com), who has left Lindqvist family."])
        #expect(verdict.changedBy?.label == "Written by")
        #expect(verdict.changedBy?.words == "Sam Lindqvist (sam@example.com), who has left Lindqvist family.")
        #expect(verdict.verifiedBy == nil)
    }

    /*
     * A re-keyed file whose bytes bound to Maya's verified origin, re-keyed under a signature
     * that doesn't hold: the origin alone would read clean and vouched for, but the re-key is
     * not attested, so it carries a mark and the family vouches for nothing.
     */
    @Test func anUnattestedReKeyIsMarkedAndNotVouchedFor() {
        let note = RekeyNote(writer: maya, by: sam, integrity: .badSignature, bound: true)
        let verdict = FamilySync.verdict([judged(.verified, by: sam, via: group, note: note)], names: names, groupId: group)
        #expect(verdict.mark?.label == "Unverified")
        #expect(verdict.mark?.lines == ["HushOS can’t confirm who replaced this item’s keys."])
        #expect(verdict.changedBy?.words == "Not confirmed")
        #expect(verdict.verifiedBy == nil)
        #expect(verdict.writtenBy == nil)
    }

    /* Bytes that differ from what was written: the mismatch names the re-keyer only under their verified signature. */
    @Test func aReKeyMismatchNamesTheReKeyerOnlyUnderTheirVerifiedSignature() {
        let attested = RekeyNote(writer: maya, by: sam, integrity: .verified, bound: false)
        #expect(FamilySync.verdict([judged(.verified, by: sam, note: attested)], names: names, groupId: group).mark?.lines
            == ["What Sam Lindqvist (sam@example.com) locked again doesn’t match what was written. Don’t trust this item."])
        let unattested = RekeyNote(writer: maya, by: sam, integrity: .unknownSigner, bound: false)
        #expect(FamilySync.verdict([judged(.verified, by: sam, note: unattested)], names: names, groupId: group).mark?.lines
            == ["What was locked again doesn’t match what was written. Don’t trust this item."])
        // Unconfirmed (a server alone can cause it): Couldn't check, with Try again.
        let unconfirmed = RekeyNote(writer: maya, by: sam, integrity: .verified, bound: nil)
        let mark = FamilySync.verdict([judged(.verified, by: sam, note: unconfirmed)], names: names, groupId: group).mark
        #expect(mark?.label == "Couldn’t check" && mark?.retry == true)
    }

    /* A re-key Info says without a mark: who wrote it and who locked it again (decision D5). */
    @Test func anAttestedReKeySaysWhoWroteItAndWhoReplacedTheKeys() {
        let note = RekeyNote(writer: maya, by: sam, integrity: .verified, bound: true)
        let verdict = FamilySync.verdict([judged(.verified, by: sam, via: group, note: note)], names: names, groupId: group)
        #expect(verdict.mark == nil)
        #expect(verdict.writtenBy == "Maya Lindqvist (maya@example.com)")
        #expect(verdict.replacedBy == ["Keys replaced by Sam Lindqvist (sam@example.com)"])
        #expect(verdict.verifiedBy == "Verified by Lindqvist family")
    }

    /* A plain bad signature in a family folder is never an accusation. */
    @Test func aBadSignatureIsSaidWithoutAccusingAnyone() {
        let verdict = FamilySync.verdict([judged(.badSignature, by: maya)], names: names, groupId: group)
        #expect(verdict.mark?.lines == ["HushOS couldn’t verify this signature."])
    }

    /* One this app is too old to read, and one by somebody whose account and keys are gone: neither is said of anyone. */
    @Test func whatCantBeToldNamesNobody() {
        let note = RekeyNote(writer: maya, by: sam, integrity: .badSignature, bound: false)
        let newer = FamilySync.verdict([judged(.newerApp, by: sam, note: note), judged(.newerApp, by: maya, .version)], names: names, groupId: group)
        #expect(newer.mark?.label == "Couldn’t check" && newer.mark?.retry == false)
        #expect(newer.mark?.lines == ["Update HushOS to see who changed this."])
        #expect(newer.changedBy?.words == "Not checked")
        let gone = FamilySync.verdict([judged(.untold, by: sam)], names: names, groupId: group)
        #expect(gone.mark?.label == "Unverified" && gone.mark?.check == nil)
        #expect(gone.mark?.lines == ["HushOS can’t confirm who wrote this."])
        #expect(gone.changedBy?.words == "Unknown")
    }

    /* A list asks for no second signature, so it says nothing for want of one: no mark, and nobody's name. What else is wrong is said. */
    @Test func whatNobodyAskedForIsNoMarkAndNamesNobody() {
        func said(_ records: FamilyJudged...) -> FamilyVerdict { FamilySync.verdict(records, names: names, groupId: group) }
        let nothing = FamilyVerdict(mark: nil, changedBy: nil, writtenBy: nil, replacedBy: [], verifiedBy: nil)
        #expect(said(judged(.unasked, by: sam), judged(.unasked, by: maya, .version)) == nothing)
        // Who named it didn't add it, and the family's word for the name isn't one for the file.
        #expect(said(judged(.seen, by: sam), judged(.unasked, by: maya, .version)) == nothing)
        #expect(said(judged(.verified, by: sam, via: group), judged(.unasked, by: maya, .version)) == nothing)
        // Locked again, by somebody whose second signature nobody asked for either.
        let note = RekeyNote(writer: maya, by: sam, integrity: .unasked, bound: true)
        #expect(said(judged(.unasked, by: sam, note: note)) == nothing)
        #expect(said(judged(.unasked, by: sam), judged(.badSignature, by: maya, .version)).mark?.label == "Unverified")
        #expect(said(judged(.unasked, by: sam), judged(.unchecked, by: maya, .version)).mark?.label == "Couldn’t check")
    }
}
