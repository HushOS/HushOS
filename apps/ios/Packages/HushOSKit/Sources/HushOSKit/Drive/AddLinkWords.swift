import Foundation

/*
 * What is said of a link that lets people add files (docs/editable-links-design.md 7 and 8), and what tells one from another
 * where several are alike. The web's add-link-words.ts and Android's AddLinkWords.kt say the same.
 */
public enum AddLinkWords {
    /* Between the facts of a row. It stays at the end of a line, and the next begins with a word. */
    private static let dot = "\u{a0}· "

    public static func files(_ count: Int) -> String { count == 1 ? "1 file" : "\(count) files" }
    static func capital(_ text: String) -> String { text.prefix(1).uppercased() + text.dropFirst() }

    // MARK: When

    private static let dayMonth = Locale(identifier: "en_GB")

    /* "3 Dec", or "3 Dec 2025" outside this year. */
    public static func day(_ date: Date, now: Date = Date()) -> String {
        let day = Date.FormatStyle.dateTime.day().month(.abbreviated).locale(dayMonth)
        return date.formatted(Calendar.current.isDate(date, equalTo: now, toGranularity: .year) ? day : day.year())
    }

    /* "today, 14:08", "yesterday" or "3 Dec". */
    static func when(_ date: Date, now: Date = Date()) -> String {
        let calendar = Calendar.current
        if calendar.isDate(date, inSameDayAs: now) { return "today, " + time(date) }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "yesterday" }
        return day(date, now: now)
    }

    /* "today, 14:08", "yesterday, 14:08" or "3 Dec, 14:08": what happened on one day is told apart. */
    static func exactly(_ date: Date, now: Date = Date()) -> String {
        let when = when(date, now: now), time = time(date)
        return when.hasSuffix(time) ? when : "\(when), \(time)"
    }

    private static func time(_ date: Date) -> String { date.formatted(date: .omitted, time: .shortened) }

    /* "made today, 14:08 by Sam": either is left out where it isn't needed. */
    private static func made(_ at: String?, by: String?) -> String? {
        at == nil && by == nil ? nil : ["made", at, by.map { "by \($0)" }].compactMap(\.self).joined(separator: " ")
    }

    // MARK: A live one

    /*
     * What tells a live link from another in the folder by the same maker with the same title or, like it, none: when each
     * was made, and a number where that reads the same too, the first made first.
     */
    public struct Apart: Equatable, Sendable {
        public var made: String?
        public var number: Int?
        public init(made: String? = nil, number: Int? = nil) { (self.made, self.number) = (made, number) }
    }

    public static func tellApart(_ one: TitledAddLink, among: [TitledAddLink], now: Date = Date()) -> Apart {
        let alike = among.filter { $0.link.madeById == one.link.madeById && ($0.title ?? "") == (one.title ?? "") }.map(\.link)
        guard alike.count > 1, let at = parseDate(one.link.createdAt) else { return Apart() }
        let made = exactly(at, now: now)
        let together = alike.compactMap { link in parseDate(link.createdAt).map { (id: link.id, at: $0) } }
            .filter { exactly($0.at, now: now) == made }.sorted { ($0.at, $0.id) < ($1.at, $1.id) }
        return Apart(made: made, number: together.count > 1 ? together.firstIndex { $0.id == one.id }.map { $0 + 1 } : nil)
    }

    /*
     * "Can add files · 12 files, 340 MB · used today, 14:08 · ends 22 Jan · password", after "Link 2" where another reads the
     * same. The kind is left out where the row's own heading says it, and how much there is where it is another member's (`by`).
     */
    public static func describe(_ link: AddLinkView, titled: Bool, by: String? = nil, _ apart: Apart = Apart(), now: Date = Date()) -> String {
        capital([
            apart.number.map { "link \($0)" },
            titled ? "can add files" : nil,
            made(apart.made, by: by),
            // A no-break space, so that a narrow row never ends between the number and its unit.
            link.maker.flatMap { maker in
                maker.files == 0 ? nil : "\(files(maker.files)), " + formatSpace(Int64(maker.bytes) ?? 0).replacingOccurrences(of: " ", with: "\u{a0}")
            },
            parseDate(link.lastUsedAt).map { "used " + when($0, now: now) } ?? "not used yet",
            parseDate(link.expiresAt).map { "ends " + day($0, now: now) },
            link.hasPassword ? "password" : nil,
        ].compactMap(\.self).joined(separator: dot))
    }

    /*
     * Which one a question is about, after "with": "“Photos”", "the link made today, 14:08", "link 2, made today, 14:08," or
     * "it" where that is plain.
     */
    public static func which(_ title: String?, by: String? = nil, _ apart: Apart = Apart()) -> String {
        let words = made(apart.made, by: by)
        let named = title.flatMap { $0.isEmpty ? nil : "“\($0)”" }
        if named == nil, apart.number == nil { return words.map { "the link \($0)" } ?? "it" }
        let facts = [named, apart.number.map { "link \($0)" }, words].compactMap(\.self)
        return facts.count > 1 ? facts.joined(separator: ", ") + "," : facts[0]
    }

    // MARK: Undoing

    /* What undoing does, from what the server counted just now. It names only what it knows of: a tag counts for nothing there. */
    public static func undo(_ undo: AddLinkUndo) -> String {
        let does = [
            undo.files > 0 ? "moves \(files(undo.files)) it brought to the Trash for 30 days" : nil,
            undo.waiting > 0 ? "deletes \(files(undo.waiting)) not added yet" : nil,
        ].compactMap(\.self)
        let stays = switch undo.changed {
        case 0: ""
        case 1: " 1 file stays, because it was renamed, moved, shared or saved since."
        default: " \(undo.changed) files stay, because they were renamed, moved, shared or saved since."
        }
        return "Undo \(does.joined(separator: " and ")).\(stays)"
    }

    /* "ended today, 14:08 · made by Sam": what is left of one that is over. The server deletes its title and when it was made. */
    public static func ended(_ undo: AddLinkUndo, by: String?, now: Date = Date()) -> String {
        [parseDate(undo.endedAt).map { "ended " + exactly($0, now: now) }, made(nil, by: by)].compactMap(\.self).joined(separator: dot)
    }

    /* A row of one that is over. Those that read the same, as two that a family's setting ends at once can, are numbered. */
    public struct EndedRow: Identifiable, Sendable, Equatable {
        public let undo: AddLinkUndo
        public let line: String
        public let number: Int?
        public var name: String { number.map { "Link \($0) ended" } ?? "Link ended" }
        public var id: String { undo.linkId }
    }

    /* `nameOf` gives its maker's name in a family, nil outside one. */
    public static func endedRows(_ ended: [AddLinkUndo], now: Date = Date(), nameOf: (String) -> String?) -> [EndedRow] {
        let lines = ended.map { undo in
            capital([
                parseDate(undo.endedAt).map { exactly($0, now: now) },
                made(nil, by: nameOf(undo.madeById)),
                undo.files > 0 ? "brought \(files(undo.files))" : nil,
                undo.waiting > 0 ? "\(files(undo.waiting)) not added yet" : nil,
            ].compactMap(\.self).joined(separator: dot))
        }
        var last = 0
        return zip(ended, lines).map { undo, line in
            let alike = lines.count { $0 == line } > 1
            if alike { last += 1 }
            return EndedRow(undo: undo, line: line, number: alike ? last : nil)
        }
    }

    // MARK: Taking in

    /*
     * "Sam, Ana and 2 others can open this folder, so they’d see these files too." Two are named and the rest counted; nil for
     * somebody neither a contact nor an address names. `linked`: so can anyone with a link to it.
     */
    public static func seen(_ people: [String?], linked: Bool, files count: Int) -> String {
        let named = people.compactMap(\.self).prefix(2)
        let rest = people.count - named.count
        var who = Array(named)
        if rest > 0 {
            who.append(!named.isEmpty ? "\(rest) \(rest == 1 ? "other" : "others")" : rest == 1 ? "Someone else" : "\(rest) people")
        }
        if linked { who.append(people.isEmpty ? "Anyone with a link" : "anyone with a link") }
        let list = who.count < 2 ? who.joined() : who.dropLast().joined(separator: ", ") + " and " + who[who.count - 1]
        return "\(list) can open this folder, so they’d see \(count == 1 ? "this file" : "these files") too."
    }

    // MARK: What a deletion takes with it

    /* Beside what else a deletion takes with it, or nil where nothing goes. */
    public static func lost(_ waiting: Int) -> String? {
        waiting == 0 ? nil : "\(files(waiting)) sent through links \(waiting == 1 ? "isn’t added yet and is" : "aren’t added yet and are") deleted too."
    }

    public static let unchecked = "Couldn’t check for files sent through links."
    /* A number was said before, and the deletion refused. */
    public static let moreCame = "More files came in."

    /* `families`: a family's folders go too, each of which can be deleted on its own. */
    public static func fromTooMany(families: Bool) -> String {
        "Files sent through more than \(WaitingLoss.most) links aren’t added yet. Delete \(families ? "the family’s folders" : "them") one by one first."
    }

    /* What went before the server refused the rest. */
    public static func went(_ gone: Int) -> String? { gone == 0 ? nil : gone == 1 ? "1 item is already deleted." : "\(gone) items are already deleted." }

    /* On a folder's row in the Trash, or nil where nothing keeps it there. */
    public static func stays(_ waiting: Int) -> String? { waiting == 0 ? nil : "Stays while \(waiting) sent \(waiting == 1 ? "file waits" : "files wait")" }
}

extension FolderAddLinks {
    /* The links that are over and have something to undo, in the server's order. One past its date is over before the server has ended it. */
    public var ended: [AddLinkUndo] { undo.filter { one in !links.contains { $0.id == one.linkId } } }
}

/* How much a link may bring, as it is chosen. */
public struct AddLinkSpace: Equatable, Hashable, Sendable {
    public enum Choice: Hashable, Sendable { case gigabytes(UInt64), custom, none }
    public static let amounts: [UInt64] = [1, 5, 20, 100]
    public static let noAmount = "Type an amount of at least 0.1 GB."
    private static let gb: UInt64 = 1 << 30
    /* The least the server takes (MIN_ADD_LINK_SPACE). */
    private static let least: UInt64 = 100 << 20

    public var choice: Choice
    /* What was typed, in GB. */
    public var typed: String

    public init(_ choice: Choice, typed: String = "") { (self.choice, self.typed) = (choice, typed) }

    /* 5 GB, or 1 GB where that is more than a tenth of the storage, as on the free plan, or that isn't known. A family's folder starts at 5. */
    public static func first(quotaBytes: Int64?, inFamily: Bool) -> AddLinkSpace {
        AddLinkSpace(.gigabytes(inFamily || UInt64(max(quotaBytes ?? 0, 0)) >= 50 * gb ? 5 : 1))
    }

    /* One a link has now. A typed amount is shown to the megabyte, which every amount made in an app is. */
    public init(of bytes: String?) {
        guard let bytes, let count = UInt64(bytes) else { self.init(.none); return }
        if let listed = Self.amounts.first(where: { $0 * Self.gb == count }) { self.init(.gigabytes(listed)); return }
        let rounded = (Double(count) / Double(Self.gb) * 1000).rounded() / 1000
        self.init(.custom, typed: rounded.formatted(.number.grouping(.never).precision(.fractionLength(0 ... 3))))
    }

    /* In bytes, `.some(nil)` for no limit; nil where what was typed is no amount. */
    public var bytes: UInt64?? {
        switch choice {
        case .none: return .some(nil)
        case .gigabytes(let count): return .some(count * Self.gb)
        case .custom:
            // "2,5" where a comma is the decimal sign.
            let text = typed.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
            guard text.wholeMatch(of: /[0-9]{1,6}(\.[0-9]{1,3})?/) != nil, let amount = Double(text) else { return nil }
            let bytes = UInt64((amount * 1000).rounded()) * Self.gb / 1000
            return bytes < Self.least ? nil : .some(bytes)
        }
    }
}
