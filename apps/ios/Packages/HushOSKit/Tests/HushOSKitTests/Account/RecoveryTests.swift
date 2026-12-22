import CryptoKit
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Recovery in the app. A kit read wrong resets nobody (or the wrong phrase gets used),
 * and a stray file taken for a kit fails a real recovery. The reset's signature is the
 * core's (recovery_reset_sign), tested there against the web's bytes.
 */
struct RecoveryTests {
    let phrase = "okay child donor service stable isolate melody tone tonight resist neutral assist drastic car popular phone battle welcome media film coach radar teach pair"

    private func kit(_ phrase: String) -> String {
        RecoveryKit.text(email: "a@b.c", accountId: "id", phrase: phrase, recovery: ["version": 1])
    }

    @Test func aKitTheAppsSaveReadsBackToItsWords() {
        #expect(Recovery.phrase(fromKit: kit(phrase)) == phrase.split(separator: " ").map(String.init))
    }

    @Test func aKitWithWindowsLineEndingsAndOddSpacingStillReads() {
        let text = kit(phrase).replacingOccurrences(of: "\n", with: "\r\n")
            .replacingOccurrences(of: phrase, with: "  " + phrase.replacingOccurrences(of: " ", with: "   ").uppercased() + "\t")
        #expect(Recovery.phrase(fromKit: text)?.joined(separator: " ") == phrase)
    }

    @Test func aStrayFileIsNotTakenForAKit() {
        #expect(Recovery.phrase(fromKit: "Shopping list\nThe same phrase on one line, for pasting:\n" + phrase) == nil)
        #expect(Recovery.phrase(fromKit: "HushOS recovery kit\nno phrase here") == nil)
        // 23 words, or a digit in a word, is not a phrase.
        let short = phrase.split(separator: " ").dropLast().joined(separator: " ")
        #expect(Recovery.phrase(fromKit: kit(short)) == nil)
        #expect(Recovery.phrase(fromKit: kit(phrase.replacingOccurrences(of: "okay", with: "0kay"))) == nil)
    }

    /* Someone locked out has one kit: a damaged word in it is theirs to put right, not a reason to call it no kit. */
    @Test func aDamagedKitStillGivesItsLineAndAnotherFileDoesNot() {
        let damaged = phrase.replacingOccurrences(of: "okay", with: "0kay")
        #expect(Recovery.line(fromKit: kit(damaged)) == damaged)
        #expect(TypedPhrase(damaged).refusal == "Word 1, “0kay”, isn’t a recovery word.")
        let short = phrase.split(separator: " ").dropLast().joined(separator: " ")
        #expect(Recovery.line(fromKit: kit(short)) == short)
        // Saved by an editor on Windows, which marks the file's start.
        #expect(Recovery.line(fromKit: "\u{feff}" + kit(damaged).replacingOccurrences(of: "\n", with: "\r\n")) == damaged)
        #expect(Recovery.line(fromKit: phrase) == nil)
        #expect(Recovery.line(fromKit: "Shopping list\nThe same phrase on one line, for pasting:\n" + phrase) == nil)
        #expect(Recovery.line(fromKit: "HushOS recovery kit\nno phrase here") == nil)
        #expect(Recovery.line(fromKit: kit("")) == nil)
        #expect(Recovery.line(fromKit: "HushOS recovery kit\nThe same phrase on one line, for pasting:") == nil)
    }

    @Test func aScannedKitReadsTheNumberedWordsInOrderWhateverTheReadingOrder() {
        let words = phrase.split(separator: " ").map(String.init)
        // A camera reads the four-across grid in any order, with noise around it.
        let lines = words.indices.reversed().map { "\($0 + 1). \(words[$0])" }
        #expect(Recovery.phrase(fromScan: "YOUR RECOVERY PHRASE\n" + lines.joined(separator: "   ")) == words)
        #expect(Recovery.phrase(fromScan: lines.dropLast().joined(separator: " ")) == nil)
        // A QR code holding just the phrase.
        #expect(Recovery.phrase(fromScan: phrase) == words)
        // "okey" is one letter from both "okay" and "obey": a guess, so nothing is taken.
        #expect(Recovery.phrase(fromScan: phrase.replacingOccurrences(of: "okay", with: "okey")) == nil)
    }

    @Test func aCameraMisreadIsPutRightOnlyWhereItCanBeOneWord() {
        let words = phrase.split(separator: " ").map(String.init)
        // The kit's one-line phrase as a camera reads it: a digit for a letter, an accent,
        // capitals, a word split at the line's end, a stray bar.
        let read = "for pasting:\n0KAY child dönor service stable isolate melody | tone tonight res\nist neutral assist drastic car popular phone battle welcome media film coach radar teach pair"
        #expect(Recovery.phrase(fromScan: read) == words)
        // Every word real, two of them swapped: the checksum refuses it.
        let swapped = phrase.replacingOccurrences(of: "child donor", with: "donor child")
        #expect(Recovery.phrase(fromScan: swapped) == nil)
    }

    @Test func theKitsNumberedInstructionsAreNotTakenForGridWords() {
        let words = phrase.split(separator: " ").map(String.init)
        // "1. Open", "2. Confirm", "3. Choose": BIP-39 words after numbers, with more words after them.
        let instructions = "1. Open HushOS and choose \"Forgot your password?\".\n2. Confirm your email with the link we send.\n3. Choose this file when asked."
        let grid = words.indices.map { "\($0 + 1). \(words[$0])" }
        #expect(Recovery.numberedWords(instructions).isEmpty)
        #expect(Recovery.phrase(fromScan: instructions + "\n" + grid.joined(separator: "\n")) == words)
        // Without the grid's first three, the instructions must not fill them.
        #expect(Recovery.phrase(fromScan: instructions + "\n" + grid.dropFirst(3).joined(separator: "\n")) == nil)
        // A number read apart from its word, on the line above, still counts.
        #expect(Recovery.numberedWords("6.\ndrastic\n")[6] == "drastic")
    }

    @Test func aLiveScanTalliesTheGridAcrossFrames() {
        let words = phrase.split(separator: " ").map(String.init)
        let grid = words.indices.map { "\($0 + 1). \(words[$0])" }
        var tally = Recovery.ScanTally()
        // Each frame shows half the grid clearly.
        #expect(tally.add(grid.prefix(12).joined(separator: "\n")) == nil)
        #expect(tally.add(grid.suffix(12).joined(separator: "\n")) == words)
        // A misread number puts a real word in the wrong place: until other frames outvote it,
        // the checksum keeps the scan from finishing with it.
        var misread = Recovery.ScanTally()
        var wrong = grid
        wrong[2] = "3. \(words[6])"
        #expect(misread.add(wrong.joined(separator: "\n")) == nil)
        // Half-grid frames, so only the tally can finish: two right readings outvote the wrong one.
        _ = misread.add(grid.prefix(12).joined(separator: "\n"))
        #expect(misread.add(grid.prefix(12).joined(separator: "\n")) == words)
    }

    @Test func wordsCompleteFromTheBIP39List() {
        #expect(Recovery.completions("dras") == ["drastic"])
        #expect(Recovery.completions("ab").allSatisfy { $0.hasPrefix("ab") })
        #expect(Recovery.completions("") == [])
    }

    @Test func theEnrollmentCookieIsReadFromSetCookieAndAClearedOneIsNone() {
        #expect(Auth.enrollmentToken(setCookie: "__Host-hushos-enrollment=abc; Path=/; HttpOnly") == "abc")
        #expect(Auth.enrollmentToken(setCookie: "hushos-session=s; Path=/, hushos-enrollment=xyz; Path=/") == "xyz")
        #expect(Auth.enrollmentToken(setCookie: "hushos-enrollment=; Max-Age=0") == nil)
    }
}

/*
 * What the word box says, with the core's own list and checksum. A word called right that isn't sends someone who is
 * locked out to look for another kit; a right one called wrong keeps them out.
 */
struct TypedPhraseTests {
    // The BIP-39 reference phrase for 32 bytes of 0x7f: a real one, so its checksum holds.
    let real = "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title"

    /* The first `a` made `b`. */
    private func with(_ a: String, _ b: String) -> String { real.replacingCharacters(in: real.range(of: a)!, with: b) }

    @Test func aWrongWordIsNamedByItsPlaceAndNothingIsCalledRight() {
        let typed = with("sausage", "sausge")
        let phrase = TypedPhrase(typed)
        #expect(phrase.problem(typingAt: nil) == "Word 6, “sausge”, isn’t a recovery word.")
        #expect(phrase.refusal == phrase.problem(typingAt: nil))
        #expect(phrase.known == 23)
        #expect(!phrase.valid)
        #expect(phrase.wrong(typingAt: nil).map { (typed as NSString).substring(with: $0) } == ["sausge"])
        #expect(TypedPhrase("legl" + typed.dropFirst(5)).problem(typingAt: nil) == "Words 1 and 6 aren’t recovery words.")
        #expect(TypedPhrase(Array(repeating: "zz", count: 24).joined(separator: " ")).problem(typingAt: nil) == "Words 1, 2, 3 and 21 more aren’t recovery words.")
    }

    @Test func theRightWordsInTheWrongOrderAreRefusedBeforeAnythingIsSent() {
        let phrase = TypedPhrase(with("winner thank", "thank winner"))
        #expect(phrase.known == 24)
        #expect(!phrase.valid)
        #expect(phrase.refusal == TypedPhrase.mixedUp)
    }

    @Test func spacesCapitalsAccentsAndTheKitsNumbersAreForgiven() {
        let words = real.split(separator: " ")
        for typed in ["  " + real.replacingOccurrences(of: " ", with: "  \n ") + " ", real.uppercased(), real.replacingOccurrences(of: "e", with: "é"),
                      words.enumerated().map { "\($0 + 1). \($1)" }.joined(separator: "   "), words.joined(separator: ",")] {
            let phrase = TypedPhrase(typed)
            #expect(phrase.refusal == nil)
            #expect(phrase.valid)
            // What goes to the reset is the 24 words, and the core still reads them as the same phrase.
            #expect(phrase.words.count == 24)
            #expect(TypedPhrase(phrase.words.joined(separator: " ")).valid)
        }
    }

    @Test func aWordIsNotCalledWrongWhileItMayStillBecomeOne() {
        #expect(TypedPhrase("legal winn").problem(typingAt: 10) == nil)
        // Left there, or with the cursor in another word, it is finished, and wrong.
        #expect(TypedPhrase("legal winn").problem(typingAt: nil) == "Word 2, “winn”, isn’t a recovery word.")
        #expect(TypedPhrase("legal winn").problem(typingAt: 2) == "Word 2, “winn”, isn’t a recovery word.")
        // No word starts like this one: wrong at once.
        #expect(TypedPhrase("legal wimn").problem(typingAt: 10) == "Word 2, “wimn”, isn’t a recovery word.")
        // 24 real words whose last, "act", may be on its way to "action": no verdict on the whole yet.
        let almost = real.dropLast("title".count) + "act"
        #expect(TypedPhrase(String(almost)).problem(typingAt: almost.count) == nil)
        #expect(TypedPhrase(String(almost)).problem(typingAt: nil) == TypedPhrase.mixedUp)
    }

    @Test func missingWordsAreCountedOnResetAndTooManyAtOnce() {
        let short = TypedPhrase(String(real.dropLast(" title".count)))
        #expect(short.problem(typingAt: nil) == nil)
        #expect(short.refusal == "1 word missing.")
        #expect(TypedPhrase(" ").refusal == "24 words missing.")
        #expect(TypedPhrase(real + " zoo").problem(typingAt: nil) == "Too many words. A recovery phrase has 24.")
    }

    @Test func aWordOfferedReplacesTheOneAtTheCursorAndNoOther() {
        let phrase = TypedPhrase("legal  wint thank")
        #expect(phrase.completions(at: 11) == ["winter"])
        let made = phrase.completed(with: "winter", at: 11)
        #expect(made.text == "legal  winter thank")
        #expect(made.cursor == 14)
        #expect(phrase.completions(at: 6) == [])
        // A word whole already is not offered as itself, only the longer ones that start with it.
        #expect(TypedPhrase("legal act").completions(at: 9) == ["action", "actor", "actress"])
        #expect(phrase.completions(at: nil) == [])
        // Between commas too: the words round it stay.
        let commas = TypedPhrase("winn,thank,year")
        #expect(commas.completions(at: 4) == ["winner"])
        #expect(commas.completed(with: "winner", at: 4).text == "winner ,thank,year")
        #expect(TypedPhrase(commas.completed(with: "winner", at: 4).text).words == ["winner", "thank", "year"])
    }
}

/* The letter a word or password box lost with an accessibility tool on: SwiftUI handing back the text of a moment ago. */
struct TypedEchoTests {
    @Test func aLateEchoNeverTakesALetterAway() {
        var echo = TypedEcho()
        echo.typed("o")
        echo.typed("ol")
        // The update for "o" arrives after "ol" was typed.
        let written = [echo.writes("o", over: "ol"), echo.writes("ol", over: "ol")]
        #expect(written == [false, false])
    }

    @Test func theValueOfTheUpdateBeforeNeverTakesALetterAwayEither() {
        var echo = TypedEcho()
        // The empty box, handed over again after the first letter.
        var written = [echo.writes("", over: "")]
        echo.typed("o")
        written += [echo.writes("", over: "o"), echo.writes("o", over: "o")]
        // Everything typed was seen back; then "l", and an update with the text from before it, twice.
        echo.typed("ol")
        written += [echo.writes("o", over: "ol"), echo.writes("o", over: "ol"), echo.writes("ol", over: "ol")]
        #expect(written == Array(repeating: false, count: 6))
        // From elsewhere now, and equal to what was typed before: the update between the two tells it apart.
        let elsewhere = echo.writes("o", over: "ol")
        #expect(elsewhere)
    }

    @Test func aTextFromElsewhereIsStillWritten() {
        var echo = TypedEcho()
        echo.typed("wint")
        // A word offered under the box, tapped before the last echo.
        let offered = echo.writes("winter ", over: "wint")
        #expect(offered)
        // Emptied by its screen, after everything typed was seen back.
        echo.typed("winter a")
        let seen = echo.writes("winter a", over: "winter a")
        let emptied = echo.writes("", over: "winter a")
        #expect(!seen && emptied)
        // And back to something typed before: from elsewhere now, not an echo.
        let back = echo.writes("winter a", over: "")
        #expect(back)
    }
}

extension AppLinksTests {
    @Test func theEmailedRecoveryLinkOpensTheResetWithItsToken() {
        #expect(parse("https://hushos.com/recover/complete#verify=\(token)") == .success(.recover(token: token)))
        #expect(parse("hushos://recover/complete#verify=\(token)") == .success(.recover(token: token)))
    }

    @Test func aRecoveryLinkWithoutItsTokenOrFromAnotherServerOpensNothing() {
        #expect(parse("https://hushos.com/recover/complete") == .failure(.malformed))
        #expect(parse("https://hushos.com/recover/complete#verify=\(token.dropLast(3))") == .failure(.malformed))
        #expect(parse("https://evil.example/recover/complete#verify=\(token)") == .failure(.otherServer(host: "evil.example")))
        #expect(parse("https://hushos.com/recover") == .failure(.webOnly))
    }
}
