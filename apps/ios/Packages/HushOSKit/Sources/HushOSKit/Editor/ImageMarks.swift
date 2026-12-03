import CoreGraphics
import CoreText
import Foundation
import HushOSCore

/*
 * The image editor's marks on this phone (docs/editing-design.md, "As built: marks that stay objects"; the web's
 * edit-marks.ts, edit-screen.ts and edit-history.ts): how each is drawn, how wide a text is in this phone's font, the
 * picture without the mark a finger is moving, and Undo over whole lists. Where a mark is, what a press takes and what
 * a drag makes of it are the core's (image_marks.rs).
 */
public enum ImageMarks {
    /* A crop, a turn, a flip or a resize: what is under the marks rather than one of them. */
    public static func isMark(_ operation: ImageEditOp) -> Bool {
        switch operation {
        case .crop, .rotate, .flip, .resize: false
        default: true
        }
    }

    public static func isRedaction(_ operation: ImageEditOp) -> Bool {
        if case .redact = operation { return true }
        return false
    }

    // MARK: Drawing

    /* 0xRRGGBB as an sRGB colour. */
    public static func cgColour(_ colour: UInt32, alpha: Double = 1) -> CGColor {
        CGColor(colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
                components: [CGFloat(colour >> 16 & 255) / 255, CGFloat(colour >> 8 & 255) / 255, CGFloat(colour & 255) / 255, CGFloat(alpha)])!
    }

    public static func transform(_ map: MarkMap) -> CGAffineTransform {
        CGAffineTransform(a: map.a, b: map.b, c: map.c, d: map.d, tx: map.e, ty: map.f)
    }

    /*
     * A mark drawn on a context whose units are the pixels of the image it is on, y down: the save's, the screen copy's
     * and, while a finger moves it, the screen itself, so it looks the same in all of them.
     */
    public static func draw(_ operation: ImageEditOp, in context: CGContext) {
        context.saveGState()
        defer { context.restoreGState() }
        context.concatenate(transform(imageMarkUpright(operation: operation)))
        context.setShouldAntialias(true)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        switch operation {
        case .redact(let left, let top, let width, let height, let colour):
            context.setFillColor(cgColour(colour))
            context.fill(CGRect(x: Double(left), y: Double(top), width: Double(width), height: Double(height)))
        case .box(let left, let top, let width, let height, let colour, let stroke, _):
            context.setStrokeColor(cgColour(colour))
            context.setLineJoin(.miter)
            context.setLineWidth(CGFloat(stroke))
            context.stroke(CGRect(x: Double(left), y: Double(top), width: Double(width), height: Double(height)))
        case .arrow(let x1, let y1, let x2, let y2, let colour, let stroke):
            let tail = CGPoint(x: Double(x1), y: Double(y1)), tip = CGPoint(x: Double(x2), y: Double(y2))
            let length = 4 * Double(stroke)
            let back = atan2(tail.y - tip.y, tail.x - tip.x)
            let spread = 28 * Double.pi / 180
            let path = CGMutablePath()
            path.move(to: tail)
            path.addLine(to: tip)
            path.move(to: CGPoint(x: tip.x + length * cos(back + spread), y: tip.y + length * sin(back + spread)))
            path.addLine(to: tip)
            path.addLine(to: CGPoint(x: tip.x + length * cos(back - spread), y: tip.y + length * sin(back - spread)))
            context.setStrokeColor(cgColour(colour))
            context.setLineWidth(CGFloat(stroke))
            context.addPath(path)
            context.strokePath()
        case .highlight(let points, let colour, let stroke, _):
            guard let first = points.first else { return }
            let path = CGMutablePath()
            path.move(to: CGPoint(x: Double(first.x), y: Double(first.y)))
            // One point is a dot: a line to itself, drawn with its round caps.
            for each in points.count == 1 ? points : Array(points.dropFirst()) {
                path.addLine(to: CGPoint(x: Double(each.x), y: Double(each.y)))
            }
            // One stroke at 40 %: where the line crosses itself it is covered once, never twice.
            context.setStrokeColor(cgColour(colour, alpha: ImageEditing.highlightAlpha))
            context.setLineWidth(CGFloat(stroke))
            context.addPath(path)
            context.strokePath()
        case .text(let x, let y, let text, let colour, let size, _, _):
            let font = font(size: CGFloat(size))
            context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
            // Letters where they are, not on the nearest whole pixel: the same text turned, or under a finger, doesn't shift.
            // macOS thickens text for its screens, by the way it happens to face; a picture is drawn as on a phone.
            context.setAllowsFontSmoothing(false)
            context.setShouldSmoothFonts(false)
            context.setAllowsFontSubpixelPositioning(true)
            context.setShouldSubpixelPositionFonts(true)
            context.setAllowsFontSubpixelQuantization(false)
            context.setShouldSubpixelQuantizeFonts(false)
            for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() where !line.isEmpty {
                context.textPosition = CGPoint(x: Double(x), y: Double(y) + baseline(size: Double(size)) + Double(index) * Double(size) * ImageEditing.lineHeight)
                CTLineDraw(typeset(String(line), font: font, colour: cgColour(colour)), context)
            }
        default:
            return
        }
    }

    // MARK: Text

    /* The font text is drawn in, on screen and in the save: the system's bold. */
    public static func font(size: CGFloat) -> CTFont {
        CTFontCreateUIFontForLanguage(.emphasizedSystem, size, nil) ?? CTFontCreateWithName("Helvetica-Bold" as CFString, size, nil)
    }

    /* How far below its em box's top a line's baseline is: an em's share of the ascent. */
    public static func baseline(size: Double) -> Double {
        let font = font(size: CGFloat(size))
        let ascent = CTFontGetAscent(font), descent = CTFontGetDescent(font)
        return size * Double(ascent / max(1, ascent + descent))
    }

    private static func typeset(_ line: String, font: CTFont, colour: CGColor?) -> CTLine {
        var attributes: [NSAttributedString.Key: Any] = [NSAttributedString.Key(kCTFontAttributeName as String): font]
        if let colour { attributes[NSAttributedString.Key(kCTForegroundColorAttributeName as String)] = colour }
        return CTLineCreateWithAttributedString(NSAttributedString(string: line, attributes: attributes))
    }

    /* The widest line of `text` at `size`, in the same units. */
    public static func width(of text: String, size: Double) -> Double {
        let font = font(size: CGFloat(size))
        return text.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { widest, line in
            line.isEmpty ? widest : max(widest, CTLineGetTypographicBounds(typeset(String(line), font: font, colour: nil), nil, nil, nil))
        }
    }

    /* A text mark's width in its own pixels, nothing for another mark: what the core asks of the font. */
    public static func textWidth(_ operation: ImageEditOp) -> Double {
        guard case .text(_, _, let text, _, let size, _, _) = operation else { return 0 }
        return width(of: text, size: Double(size))
    }

    /*
     * Where a text's letters are, in its own upright pixels from its corner: its lines' widths, and what their glyphs
     * draw past them (accents, colour glyphs, letters that run left).
     */
    public static func ink(_ operation: ImageEditOp) -> TextInk? {
        guard case .text(_, _, let text, _, let size, _, _) = operation else { return nil }
        let font = font(size: CGFloat(size)), first = baseline(size: Double(size))
        var ink = CGRect(x: 0, y: 0, width: 0, height: Double(size))
        for (index, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() where !line.isEmpty {
            let set = typeset(String(line), font: font, colour: nil)
            let at = first + Double(index) * Double(size) * ImageEditing.lineHeight
            ink = ink.union(CGRect(x: 0, y: at, width: CTLineGetTypographicBounds(set, nil, nil, nil), height: 0))
            for bounds in [CTLineGetBoundsWithOptions(set, .useGlyphPathBounds), CTLineGetImageBounds(set, nil)] where !bounds.isNull && !bounds.isInfinite {
                // Core Text's up is the picture's down.
                ink = ink.union(CGRect(x: bounds.minX, y: at - bounds.maxY, width: bounds.width, height: bounds.height))
            }
        }
        return TextInk(left: ink.minX, top: ink.minY, right: ink.maxX, bottom: ink.maxY)
    }

    /*
     * A text as typed, as it is kept: none when it is blank, the line breaks after its last word dropped. Already
     * `imageEditText`'s: one kind of line break, no other control characters, 500 characters in 50 lines.
     */
    public static func kept(_ typed: String) -> String? {
        var text = typed
        while text.last == "\n" { text.removeLast() }
        return text.allSatisfy(\.isWhitespace) ? nil : text
    }

    // MARK: The picture without the mark being moved

    /* What is under the mark at `index` and what is over it, on the screen's copy; the mark itself on neither. */
    public struct Layers: @unchecked Sendable {
        public let below: CGImage
        /* Nil with nothing over it. */
        public let above: CGImage?
    }

    /*
     * The picture as two layers, so a mark can be moved between them at the finger's speed: what is drawn on stays
     * where it is in the order. `cancelled` is asked between operations.
     */
    public static func layers(_ opened: ImageEditing.Source, operations: [ImageEditOp], index: Int,
                              cancelled: () -> Bool = { false }) -> Layers? {
        struct Superseded: Error {}
        let check = { if cancelled() { throw Superseded() } }
        do {
            let whole = ImageEditing.Drawn(canvas: try EditCanvas(opened.preview), width: Double(opened.width), height: Double(opened.height))
            let under = try ImageEditing.play(operations[..<index], on: whole, check: check)
            let rest = operations[(index + 1)...]
            let clear = ImageEditing.Drawn(canvas: try EditCanvas(width: under.canvas.width, height: under.canvas.height, space: under.canvas.space),
                                           width: under.width, height: under.height)
            let above = rest.contains(where: isMark) ? try ImageEditing.play(rest, on: clear, check: check).canvas.image(alpha: true) : nil
            let below = try ImageEditing.play(ArraySlice(rest.filter { !isMark($0) }), on: under, check: check).canvas.image(alpha: true)
            return cancelled() ? nil : Layers(below: below, above: above)
        } catch {
            return nil
        }
    }
}

/*
 * The editor's operations with Undo and Redo over whole lists (a change may replace one in the middle as well as add
 * or remove one), and one rule: while a question about them is open (the save's question, the deletion's confirmation,
 * the stale choices) or their save is on its way, nothing changes them (a gesture, Undo or Redo from the bar, a menu or
 * a hardware keyboard), and the save renders exactly the list the question described (`asking`, taken when it opened).
 */
public struct ImageEditList: Equatable, Sendable {
    public private(set) var operations: [ImageEditOp]
    public private(set) var past: [[ImageEditOp]]
    public private(set) var future: [[ImageEditOp]]
    /* What the last step was part of: a change of the same name right after it joins it (a slider or a colour being dragged). */
    public private(set) var joins: String?
    /* Remove location and camera details: a change of its own, never part of Undo. */
    public private(set) var removeDetails: Bool
    /* The edit a question or a save is about, frozen until it is answered; nil when nothing is asked. */
    public private(set) var asking: ImageEdit?

    /* How many steps Undo goes back: past it the oldest is forgotten. */
    public static let most = 1_000

    public init(operations: [ImageEditOp] = [], past: [[ImageEditOp]] = [], future: [[ImageEditOp]] = [], removeDetails: Bool = false) {
        self.operations = operations
        self.removeDetails = removeDetails
        self.past = past
        self.future = future
    }

    public var edit: ImageEdit { ImageEdit(operations, removeDetails: removeDetails) }
    public var frozen: Bool { asking != nil }
    public var canUndo: Bool { !past.isEmpty }
    public var canRedo: Bool { !future.isEmpty }

    /* `next` as the list from here on: one step, however much changed; refused while frozen, and no step when it is the list it was. */
    @discardableResult public mutating func change(to next: [ImageEditOp], joining name: String? = nil) -> Bool {
        guard asking == nil else { return false }
        guard next != operations else { return true }
        if name == nil || name != joins { past = (past + [operations]).suffix(Self.most) }
        operations = next
        future = []
        joins = name
        return true
    }

    /* Records `operation` at the end. */
    @discardableResult public mutating func add(_ operation: ImageEditOp) -> Bool { change(to: operations + [operation]) }

    @discardableResult public mutating func undo() -> Bool {
        guard asking == nil, let last = past.popLast() else { return false }
        future.append(operations)
        operations = last
        joins = nil
        return true
    }

    @discardableResult public mutating func redo() -> Bool {
        guard asking == nil, let next = future.popLast() else { return false }
        past.append(operations)
        operations = next
        joins = nil
        return true
    }

    /* Remove location and camera details turned on or off; refused while frozen. */
    @discardableResult public mutating func remove(_ details: Bool) -> Bool {
        guard asking == nil else { return false }
        removeDetails = details
        return true
    }

    /* A question about the edit opens (or its save starts): the edit as it is now, frozen until `answered`. */
    public mutating func ask() -> ImageEdit {
        if let asking { return asking }
        asking = edit
        return edit
    }

    public mutating func answered() { asking = nil }

    /*
     * The mark still selected after Undo or Redo went from `before` to this list: the same one, wherever it is in the list
     * now (one was added, removed or moved past others), or changed in its place with all the others as they were. None
     * when that can't be told, as with two alike: whatever is in its place may be another, and Delete would take that away.
     */
    public func stillSelected(_ selected: Int?, before: [ImageEditOp]) -> Int? {
        guard let selected, before.indices.contains(selected), ImageMarks.isMark(before[selected]) else { return nil }
        let was = before[selected]
        let same = operations.indices.filter { operations[$0] == was }
        if same.count == 1, before.count(where: { $0 == was }) == 1 { return same[0] }
        guard before.count == operations.count, sameKind(was, operations[selected]),
              before.indices.allSatisfy({ $0 == selected || before[$0] == operations[$0] }) else { return nil }
        return selected
    }

    private func sameKind(_ a: ImageEditOp, _ b: ImageEditOp) -> Bool {
        switch (a, b) {
        case (.redact, .redact), (.arrow, .arrow), (.box, .box), (.highlight, .highlight), (.text, .text): true
        default: false
        }
    }
}
