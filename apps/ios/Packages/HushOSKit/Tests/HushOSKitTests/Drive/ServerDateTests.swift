import Foundation
import Testing
@testable import HushOSKit

/* The dates of the server's rows and of sealed details, read by their digits (`parseDate`). A photo a day off, or in another month, is what a wrong one looks like. */
@Suite struct ServerDateTests {
    private let fractional: ISO8601DateFormatter = {
        let made = ISO8601DateFormatter()
        made.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return made
    }()
    private let whole = ISO8601DateFormatter()

    /* Every third day or so over two centuries, at another time each: the formatters say the same. */
    @Test func everyDayIsTheOneTheFormattersRead() {
        var at = Date(timeIntervalSince1970: -2_208_988_800)
        let end = Date(timeIntervalSince1970: 4_133_980_799)
        while at < end {
            for made in [fractional, whole] {
                let text = made.string(from: at)
                #expect(parseDate(text) == made.date(from: text), "\(text)")
            }
            at += 250_007.377
        }
        for edge in ["2000-02-29T23:59:59.999Z", "2024-02-29T00:00:00.000Z", "2100-03-01T00:00:00Z", "2023-12-31T23:59:59Z", "2024-12-31T12:00:00Z", "1970-01-01T00:00:00.001Z"] {
            #expect(parseDate(edge) == fractional.date(from: edge) ?? whole.date(from: edge), "\(edge)")
        }
    }

    /* A day or an hour there isn't, and the forms a formatter alone reads: what it says of them stays. */
    @Test func whatIsNoSuchDateIsLeftToTheFormatters() {
        for text in [
            "2023-02-29T10:00:00.000Z", "2100-02-29T10:00:00Z", "2024-04-31T10:00:00Z", "2024-13-01T10:00:00Z", "2024-00-10T10:00:00Z", "2024-05-00T10:00:00Z",
            "2024-05-10T24:00:00Z", "2024-05-10T10:60:00Z", "2024-05-10T10:00:60Z", "2024-05-10T10:00:00+02:00", "2024-05-10T10:00:00.123+02:00",
            "2024-05-10T10:00:00.123456Z", "2024-05-10 10:00:00Z", "2024/05/10T10:00:00Z", "2024-05-1xT10:00:00Z", "2024-05-10T10:00:00.12xZ", "2024-05-10T10:00:00,123Z", "٢٠٢٤", "",
        ] {
            #expect(parseDate(text) == fractional.date(from: text) ?? whole.date(from: text), "\(text)")
        }
        #expect(parseDate("2023-02-29") == nil && parseDate(nil) == nil)
    }
}
