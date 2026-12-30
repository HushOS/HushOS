import Foundation

/* When a stand-in can take over, in this phone's own time zone: "27 January" on the family's page, "27 January, 14:05" in a notice. */
public enum TakeoverTime {
    public static func day(_ at: Date, in zone: TimeZone = .current) -> String {
        at.formatted(style(zone).day().month(.wide))
    }

    public static func moment(_ at: Date, in zone: TimeZone = .current) -> String {
        day(at, in: zone) + ", " + at.formatted(style(zone).hour(.twoDigits(amPM: .omitted)).minute(.twoDigits))
    }

    private static func style(_ zone: TimeZone) -> Date.FormatStyle { Date.FormatStyle(locale: Locale(identifier: "en_GB"), timeZone: zone) }
}
