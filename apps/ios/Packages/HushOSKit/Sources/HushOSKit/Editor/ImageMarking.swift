import CoreGraphics
import Foundation
import HushOSCore
import Observation

/*
 * One image's marks while they are edited (docs/editing-design.md, "As built: marks that stay objects"; the web's
 * image-stage.tsx and image-editor.tsx): the list with Undo, which mark is selected, the text being typed on the picture,
 * and what a finger does. Points are the finished picture's full-resolution pixels; `unit` is how many of them one
 * screen point is. What a press takes and what a drag makes of it are the core's. A drag changes `live` alone until the
 * finger lifts, so it is one step of Undo.
 */
@MainActor @Observable public final class ImageMarking {
    public enum Tool: String, CaseIterable, Identifiable, Sendable {
        case redact = "Redact", arrow = "Arrow", box = "Box", highlighter = "Highlighter", text = "Text"
        public var id: String { rawValue }
    }

    /* What the next mark of a tool is drawn with: its colour, and how many times the usual size. */
    public struct Look: Equatable, Sendable {
        public var colour: UInt32
        public var times: Double
    }

    /* A text being typed: the mark as it is so far, its place in the list, and whether it was already in it. */
    public struct Typing: Equatable, Sendable {
        public internal(set) var operation: ImageEditOp
        public let index: Int
        public let existing: Bool
    }

    public struct Placed: Equatable, Sendable {
        public let index: Int
        public let operation: ImageEditOp
    }

    /* How far a finger may miss a stroke or a handle by, and how far outside a mark its turning handle is, in points. */
    public static let slop = 14.0
    public static let reach = 22.0
    public static let arm = 46.0
    /* A press that moves this little, in points, is a tap; two taps this soon after each other are a double one. */
    static let tap = 6.0
    static let double: TimeInterval = 0.45

    public let width: UInt32
    public let height: UInt32
    public private(set) var list: ImageEditList
    public private(set) var selected: Int?
    public private(set) var typing: Typing?
    /* The mark being dragged or drawn, as the finger has it now. */
    public private(set) var live: Placed?
    public private(set) var tool: Tool?
    public private(set) var looks: [Tool: Look]
    /* The last change was refused because an edit holds no more. */
    public private(set) var full = false

    private enum Press {
        case grab(index: Int, handle: MarkHandle, from: CGPoint, list: [ImageEditOp], at: Int, width: Double)
        case draw(Tool, from: CGPoint)
        case empty(from: CGPoint)
        /* A text was finished by it, and that is all it did. */
        case finished
    }
    private var press: Press?
    /* The list a finger took what it holds from: let go over another, it changes nothing. */
    private var began: [ImageEditOp] = []
    private var moved = false
    private var line: [EditPoint] = []
    private var tapped: (index: Int, at: CGPoint, when: Date)?
    /* Moved on by every gesture, slider or colour that begins: what the changes made by one of them are named. */
    private var run = 0

    public init(width: UInt32, height: UInt32) {
        self.width = width
        self.height = height
        list = ImageEditList()
        looks = Self.firstLooks
    }

    /* The same marks in an editor presented again after a rebuild of the screens. */
    public init(width: UInt32, height: UInt32, from saved: Saved) {
        self.width = width
        self.height = height
        list = saved.list
        selected = saved.selected
        typing = saved.typing
        tool = saved.tool
        looks = saved.looks
        list.answered()
    }

    public struct Saved: Sendable {
        let list: ImageEditList
        let selected: Int?
        let typing: Typing?
        let tool: Tool?
        let looks: [Tool: Look]
    }
    public var saved: Saved { Saved(list: list, selected: selected, typing: typing, tool: tool, looks: looks) }

    static let firstLooks: [Tool: Look] = [
        .redact: Look(colour: 0x000000, times: 1), .arrow: Look(colour: 0xE53935, times: 1), .box: Look(colour: 0xE53935, times: 1),
        .highlighter: Look(colour: 0xFFD60A, times: 1), .text: Look(colour: 0xE53935, times: 1),
    ]

    /* Changes that come back from a draft, over what was saved of them: one step, so Undo goes back to that. */
    public init(width: UInt32, height: UInt32, kept work: PictureWork) {
        self.width = width
        self.height = height
        list = ImageEditList(operations: work.saved.operations, removeDetails: work.changes.removeDetails)
        looks = Self.firstLooks
        list.change(to: work.changes.operations)
    }

    // MARK: What is shown

    /* The list with the text as typed so far in its place; none kept while it is blank. What Save and Close go by. */
    public var operations: [ImageEditOp] { Self.with(typing, in: list.operations) }

    /* What a save of it as it is now would be of. */
    public var edit: ImageEdit { ImageEdit(operations, removeDetails: list.removeDetails) }

    private static func with(_ typing: Typing?, in operations: [ImageEditOp]) -> [ImageEditOp] {
        guard let typing, case .text(let x, let y, let text, let colour, let size, let angle, let mirrored) = typing.operation else { return operations }
        let kept = ImageMarks.kept(text).map {
            ImageEditOp.text(x: x, y: y, text: $0, colour: colour, size: size, angle: angle, mirrored: mirrored)
        }
        var out = operations
        if typing.existing { out.replaceSubrange(typing.index...typing.index, with: kept.map { [$0] } ?? []) } else if let kept { out.append(kept) }
        return out
    }

    /* The mark drawn over the picture rather than in it, and its place: the one a finger has, or the one typed. */
    public var floating: Placed? {
        if let live { return live }
        return typing.map { Placed(index: $0.index, operation: $0.operation) }
    }

    /* The list as it is on screen this moment, the floating mark in its place. */
    public var shown: [ImageEditOp] {
        guard let floating else { return list.operations }
        var out = list.operations
        if out.indices.contains(floating.index) { out[floating.index] = floating.operation } else { out.append(floating.operation) }
        return out
    }

    /* What is drawn now: `previewed` is the list the finished picture shows, behind by a moment after a change. */
    public enum Drawn: Equatable, Sendable {
        /* The picture under this mark, it, and the picture over it. */
        case layered(Int)
        /* The finished picture as it is, and over it the marks of these places, just drawn and not in it yet. */
        case finished(then: Range<Int>)
    }

    /*
     * A mark that is moved, typed or changed is drawn apart only between what is under and over it (`layered`: those are
     * drawn for its place in the list as it is). Until they are, the finished picture stays: drawn over it, a mark would
     * show what a redaction above it hides. Only marks the picture hasn't got yet, over all it has, go on top.
     */
    public func drawn(previewed: [ImageEditOp], layered: (_ shown: [ImageEditOp], _ index: Int) -> Bool) -> Drawn {
        let shown = shown
        if let apart = floating?.index ?? (previewed == shown ? nil : selected), shown.indices.contains(apart), layered(shown, apart) {
            return .layered(apart)
        }
        let new = previewed.count..<max(previewed.count, shown.count)
        guard shown.starts(with: previewed), shown[new].allSatisfy(ImageMarks.isMark) else { return .finished(then: 0..<0) }
        return .finished(then: new)
    }

    /*
     * What the crops, turns, flips and resizes make of the picture: its size, and the way from each mark's image to it, asked of
     * the core once a list and mark. Every call hands a list over whole, long strokes and all, and a drag draws at every frame.
     */
    private struct Geometry {
        let list: [ImageEditOp]
        var size: (width: UInt32, height: UInt32)?
        var maps: [Int: MarkMap] = [:]
    }
    @ObservationIgnored private var geometry = Geometry(list: [])
    /* How often the core was asked for one of them. */
    @ObservationIgnored private(set) var geometryAsked = 0

    private func known() {
        // The same array is the same at once: only a changed list is compared.
        if geometry.list != list.operations { geometry = Geometry(list: list.operations) }
    }

    /* A mark (or what stands for one) with only what is played round it: all its place on the picture goes by. */
    private func alone(_ mark: ImageEditOp, at index: Int) -> (list: [ImageEditOp], at: Int) {
        let before = list.operations.prefix(index).filter { !ImageMarks.isMark($0) }
        let after = list.operations.dropFirst(index + 1).filter { !ImageMarks.isMark($0) }
        return (before + [mark] + after, before.count)
    }

    public var size: (width: UInt32, height: UInt32) {
        known()
        if let size = geometry.size { return size }
        geometryAsked += 1
        let size = imageEditSize(width: width, height: height, operations: list.operations.filter { !ImageMarks.isMark($0) }).map { ($0.width, $0.height) } ?? (width, height)
        geometry.size = size
        return size
    }

    /* How the image the mark at `index` is drawn on lies on the finished picture, one just drawn or typed at the end included. */
    public func map(of index: Int) -> MarkMap? {
        known()
        if let map = geometry.maps[index] { return map }
        geometryAsked += 1
        let (list, at) = alone(.redact(left: 0, top: 0, width: 1, height: 1, colour: 0), at: index)
        let map = imageMarkMap(width: width, height: height, operations: list, index: UInt32(at))
        geometry.maps[index] = map
        return map
    }

    /* The selected mark, or nothing. */
    public var mark: ImageEditOp? {
        guard let selected, list.operations.indices.contains(selected), ImageMarks.isMark(list.operations[selected]) else { return nil }
        return list.operations[selected]
    }

    /* Whose settings the bar shows: the selected mark's, or with a tool and nothing selected the next one's. */
    public var settings: Tool? { mark.flatMap(Self.kind) ?? tool }

    public static func kind(_ operation: ImageEditOp) -> Tool? {
        switch operation {
        case .redact: .redact
        case .arrow: .arrow
        case .box: .box
        case .highlight: .highlighter
        case .text: .text
        default: nil
        }
    }

    public var colour: UInt32 {
        switch mark {
        case .redact(_, _, _, _, let colour), .arrow(_, _, _, _, let colour, _), .box(_, _, _, _, let colour, _, _),
             .highlight(_, let colour, _, _), .text(_, _, _, let colour, _, _, _): colour
        default: tool.flatMap { looks[$0]?.colour } ?? 0
        }
    }

    /* The least, the usual and the most the size control offers here; nil for a redaction, which has no size. */
    public var sizes: (least: UInt32, usual: UInt32, most: UInt32)? {
        guard let settings, let kind = Self.markKind(settings) else { return nil }
        let on = selected.flatMap { mark == nil ? nil : imageEditSize(width: width, height: height, operations: Array(list.operations[..<$0])) }
        let sizes = imageMarkSizes(kind: kind, width: on?.width ?? size.width, height: on?.height ?? size.height)
        return (sizes[0], sizes[1], sizes[2])
    }

    public var markSize: UInt32 {
        switch mark {
        case .arrow(_, _, _, _, _, let stroke), .box(_, _, _, _, _, let stroke, _), .highlight(_, _, let stroke, _): stroke
        case .text(_, _, _, _, let size, _, _): size
        default: tool.map(nextSize) ?? 1
        }
    }

    private static func markKind(_ tool: Tool) -> MarkKind? {
        switch tool {
        case .redact: nil
        case .arrow: .arrow
        case .box: .box
        case .highlighter: .highlight
        case .text: .text
        }
    }

    private func nextSize(_ tool: Tool) -> UInt32 {
        guard let kind = Self.markKind(tool) else { return 1 }
        let usual = Double(imageMarkSizes(kind: kind, width: size.width, height: size.height)[1])
        return UInt32(max(1, (usual * (looks[tool]?.times ?? 1)).rounded()))
    }

    /* Where a mark is on the finished picture, for its outline, its handles and its place for VoiceOver. */
    public func shape(of index: Int, unit: Double, handles: Bool) -> MarkShape? {
        let shown = shown
        guard shown.indices.contains(index) else { return nil }
        let (list, at) = alone(shown[index], at: index)
        return imageMarkShape(width: width, height: height, operations: list, index: UInt32(at), textWidth: ImageMarks.textWidth(shown[index]),
                              near: handles ? near(unit) : MarkReach(slop: 0, reach: 0, arm: 0))
    }

    @ObservationIgnored private var outlined: (list: [ImageEditOp], outlines: [MarkOutline])?
    /* How often the core was asked: once a list. */
    @ObservationIgnored private(set) var outlinesAsked = 0

    /*
     * Every mark's outline on the finished picture, for VoiceOver's elements: one call to the core for a list, kept until it
     * changes (each call hands the whole list over).
     */
    public var outlines: [MarkOutline] {
        let now = list.operations
        // The same array is the same at once: only a changed list is compared.
        if let outlined, outlined.list == now { return outlined.outlines }
        outlinesAsked += 1
        let outlines = imageMarkOutlines(width: width, height: height, operations: now, textWidths: widths)
        outlined = (now, outlines)
        return outlines
    }

    private func near(_ unit: Double) -> MarkReach { MarkReach(slop: Self.slop * unit, reach: Self.reach * unit, arm: Self.arm * unit) }

    // MARK: The list

    /* `next` as the list: refused, and said (`full`), when no save would take it. */
    @discardableResult private func change(to next: [ImageEditOp], joining name: String? = nil) -> Bool {
        guard next.count <= ImageEditing.maxOperations else {
            full = true
            return false
        }
        guard imageEditSize(width: width, height: height, operations: next) != nil else { return false }
        return list.change(to: next, joining: name)
    }

    public func clearFull() { full = false }

    /* Records a crop, a turn, a flip or a resize. */
    public func add(_ operation: ImageEditOp) {
        settle()
        change(to: list.operations + [operation])
    }

    public func undo() {
        settle()
        let before = list.operations
        guard list.undo() else { return }
        selected = list.stillSelected(selected, before: before)
    }

    public func redo() {
        settle()
        let before = list.operations
        guard list.redo() else { return }
        selected = list.stillSelected(selected, before: before)
    }

    /* Remove location and camera details; refused while a question or a save is about the edit. */
    @discardableResult public func remove(_ details: Bool) -> Bool { list.remove(details) }

    /* A question about the edit, or its save: what was typed or dragged is in it, and nothing changes it until `answered`. */
    public func ask() -> ImageEdit {
        settle()
        return list.ask()
    }

    public func answered() { list.answered() }

    public func choose(_ next: Tool?) {
        settle()
        selected = nil
        tool = next
    }

    public func select(_ index: Int?) {
        settle()
        guard !list.frozen else { return }
        selected = index
        run += 1
    }

    private func replace(_ operation: ImageEditOp?, joining name: String? = nil) {
        guard let selected, let operation else { return }
        var next = list.operations
        next[selected] = operation
        change(to: next, joining: name)
    }

    // Whatever changes a mark takes what is being typed into the list first: the bar is there while the keyboard is.

    /* A slider or a colour picker opens, or is let go of: what it changes next is another step. */
    public func beginRun() { run += 1 }

    /* One of the offered colours: a change of its own, whatever was tried before it or is after. */
    public func pick(_ colour: UInt32) {
        beginRun()
        recolour(colour)
        beginRun()
    }

    public func recolour(_ colour: UInt32) {
        settle()
        setLook { $0.colour = colour }
        guard let mark else { return }
        replace(Self.recoloured(mark, colour), joining: "look \(run)")
    }

    public func resize(_ size: UInt32) {
        settle()
        guard let sizes else { return }
        setLook { $0.times = Double(size) / Double(sizes.usual) }
        switch mark {
        case .arrow(let x1, let y1, let x2, let y2, let colour, _):
            replace(.arrow(x1: x1, y1: y1, x2: x2, y2: y2, colour: colour, stroke: size), joining: "look \(run)")
        case .box(let left, let top, let width, let height, let colour, _, let angle):
            replace(.box(left: left, top: top, width: width, height: height, colour: colour, stroke: size, angle: angle), joining: "look \(run)")
        case .highlight(let points, let colour, _, let angle):
            replace(.highlight(points: points, colour: colour, stroke: size, angle: angle), joining: "look \(run)")
        case .text(let x, let y, let text, let colour, _, let angle, let mirrored):
            replace(.text(x: x, y: y, text: text, colour: colour, size: size, angle: angle, mirrored: mirrored), joining: "look \(run)")
        default: break
        }
    }

    /* The chosen tool goes on drawing as what it just drew now looks. */
    private func setLook(_ set: (inout Look) -> Void) {
        guard let kind = settings, mark == nil || kind == tool, var look = looks[kind] else { return }
        set(&look)
        looks[kind] = look
    }

    private static func recoloured(_ operation: ImageEditOp, _ colour: UInt32) -> ImageEditOp {
        switch operation {
        case .redact(let left, let top, let width, let height, _): .redact(left: left, top: top, width: width, height: height, colour: colour)
        case .arrow(let x1, let y1, let x2, let y2, _, let stroke): .arrow(x1: x1, y1: y1, x2: x2, y2: y2, colour: colour, stroke: stroke)
        case .box(let left, let top, let width, let height, _, let stroke, let angle):
            .box(left: left, top: top, width: width, height: height, colour: colour, stroke: stroke, angle: angle)
        case .highlight(let points, _, let stroke, let angle): .highlight(points: points, colour: colour, stroke: stroke, angle: angle)
        case .text(let x, let y, let text, _, let size, let angle, let mirrored):
            .text(x: x, y: y, text: text, colour: colour, size: size, angle: angle, mirrored: mirrored)
        default: operation
        }
    }

    public func delete() {
        settle()
        guard let selected, mark != nil else { return }
        var next = list.operations
        next.remove(at: selected)
        if change(to: next) { self.selected = nil }
    }

    /* A copy a little way off, right over the one it is a copy of. */
    public func duplicate(unit: Double) {
        settle()
        guard let selected, let mark,
              let copy = imageMarkCopied(width: width, height: height, operations: list.operations, index: UInt32(selected), by: 20 * unit,
                                         textWidth: ImageMarks.textWidth(mark)) else { return }
        var next = list.operations
        next.insert(copy, at: selected + 1)
        if change(to: next) { self.selected = selected + 1 }
    }

    /* Where the selected mark would go; nil where it can't (it is there already, or is a redaction, which keeps its place). */
    private func ordered(_ order: MarkOrder) -> MarkReordered? {
        guard let selected, mark != nil else { return nil }
        return imageMarkReordered(width: width, height: height, operations: list.operations, index: UInt32(selected), order: order)
    }

    public func canGo(_ order: MarkOrder) -> Bool { ordered(order) != nil }

    public func go(_ order: MarkOrder) {
        settle()
        guard let next = ordered(order), change(to: next.operations) else { return }
        selected = Int(next.index)
    }

    /* A step for VoiceOver: by points on screen, or a turn by degrees, clockwise as it is seen. */
    public func nudge(x: Double, y: Double, unit: Double) {
        settle()
        guard let selected, let mark else { return }
        replace(imageMarkNudged(width: width, height: height, operations: list.operations, index: UInt32(selected), dx: x * unit, dy: y * unit,
                                textWidth: ImageMarks.textWidth(mark)))
    }

    public func turn(by degrees: Int) {
        settle()
        guard let selected, let mark else { return }
        replace(imageMarkTurned(width: width, height: height, operations: list.operations, index: UInt32(selected), by: Int32(degrees * 10),
                                textWidth: ImageMarks.textWidth(mark)))
    }

    /* How far the selected mark is turned, in degrees as it is seen; nil for what isn't turned. */
    public var angle: Double? {
        let shown = shown
        guard let selected, shown.indices.contains(selected) else { return nil }
        let (list, at) = alone(shown[selected], at: selected)
        return imageMarkAngle(width: width, height: height, operations: list, index: UInt32(at)).map { Double($0) / 10 }
    }

    // MARK: Typing

    private func type(_ operation: ImageEditOp, at index: Int, existing: Bool) {
        guard !list.frozen else { return }
        if !existing, list.operations.count >= ImageEditing.maxOperations {
            full = true
            return
        }
        typing = Typing(operation: operation, index: index, existing: existing)
        selected = existing ? index : nil
    }

    public func editText(_ index: Int) {
        settle()
        guard list.operations.indices.contains(index), case .text = list.operations[index] else { return }
        type(list.operations[index], at: index, existing: true)
    }

    /*
     * What the field holds now, and what the text holds of it: as a text holds it (every line break one LF, no other control
     * characters), and of what was put in only as much as there is room for, never the end of what was there.
     */
    @discardableResult public func typed(_ text: String) -> String {
        guard var now = typing, case .text(let x, let y, let before, let colour, let size, let angle, let mirrored) = now.operation else { return text }
        let held = imageEditText(before: before, typed: text)
        now.operation = .text(x: x, y: y, text: held, colour: colour, size: size, angle: angle, mirrored: mirrored)
        if held != before { typing = now }
        return held
    }

    public var typedText: String {
        if case .text(_, _, let text, _, _, _, _)? = typing?.operation { return text }
        return ""
    }

    /* The text being typed, taken into the list as it is (nothing while it is blank), and selected. */
    public func finishTyping() {
        guard let was = typing else { return }
        let next = Self.with(was, in: list.operations)
        let kept = was.existing ? next.count == list.operations.count : next.count > list.operations.count
        typing = nil
        change(to: next)
        selected = kept ? was.index : nil
    }

    // MARK: A finger

    private var widths: [Double] { list.operations.map(ImageMarks.textWidth) }

    private func under(_ at: CGPoint, unit: Double) -> Int? {
        imageMarkUnder(width: width, height: height, operations: list.operations, at: EditSpot(x: at.x, y: at.y), slop: Self.slop * unit,
                       textWidths: widths).map(Int.init)
    }

    private func onPicture(_ at: CGPoint) -> Bool {
        let size = size
        return (0...CGFloat(size.width)).contains(at.x) && (0...CGFloat(size.height)).contains(at.y)
    }

    public func pressed(at: CGPoint, unit: Double) {
        guard press == nil, !list.frozen else { return }
        moved = false
        if typing != nil {
            finishTyping()
            press = .finished
            return
        }
        began = list.operations
        if let grab = imageMarkPress(width: width, height: height, operations: list.operations, selected: selected.map(UInt32.init), drawing: tool != nil,
                                     at: EditSpot(x: at.x, y: at.y), near: near(unit), textWidths: widths) {
            let index = Int(grab.index)
            if selected != index { selected = index }
            // Only the mark and what is played over it go to the core with every move of the finger.
            let (reduced, place) = alone(list.operations[index], at: index)
            press = .grab(index: index, handle: grab.handle, from: at, list: reduced, at: place,
                          width: ImageMarks.textWidth(list.operations[index]))
        } else if let tool, onPicture(at) {
            // A new mark starts on the picture; the handles of one at its edge are outside it.
            line = [EditPoint(x: Int32(at.x.rounded()), y: Int32(at.y.rounded()))]
            press = .draw(tool, from: at)
        } else {
            press = .empty(from: at)
        }
    }

    public func dragged(to at: CGPoint, unit: Double) {
        switch press {
        case .grab(let index, let handle, let from, let reduced, let place, let textWidth):
            guard passed(from, at, unit) else { return }
            let made = imageMarkDragged(width: width, height: height, operations: reduced, index: UInt32(place), handle: handle,
                                        from: EditSpot(x: from.x, y: from.y), to: EditSpot(x: at.x, y: at.y), textWidth: textWidth, unit: unit,
                                        stepped: false)
            if let made { live = Placed(index: index, operation: made) }
        case .draw(let tool, let from):
            // A drag with Text is no tap, though it draws nothing: no keyboard when it ends.
            guard passed(from, at, unit), tool != .text else { return }
            guard list.operations.count < ImageEditing.maxOperations else {
                full = true
                press = .finished
                return
            }
            if let made = drawn(tool, from: from, to: at, unit: unit) { live = Placed(index: list.operations.count, operation: made) } else { live = nil }
        default: return
        }
    }

    private func passed(_ from: CGPoint, _ at: CGPoint, _ unit: Double) -> Bool {
        if !moved, hypot(at.x - from.x, at.y - from.y) >= Self.tap * unit { moved = true }
        return moved
    }

    /* The mark a drag of a tool draws; nil for one too short to be one. */
    private func drawn(_ tool: Tool, from: CGPoint, to: CGPoint, unit: Double) -> ImageEditOp? {
        let look = looks[tool]?.colour ?? 0, size = size, stroke = nextSize(tool)
        func whole(_ value: CGFloat) -> Int32 { Int32(value.rounded()) }
        let x = [from.x, to.x].map { min(max($0, 0), CGFloat(size.width)) }, y = [from.y, to.y].map { min(max($0, 0), CGFloat(size.height)) }
        let x0 = min(x[0], x[1]), x1 = max(x[0], x[1]), y0 = min(y[0], y[1]), y1 = max(y[0], y[1])
        switch tool {
        case .redact:
            // Inside the image, whole pixels, covering every pixel the box touches.
            let left = UInt32(x0.rounded(.down)), top = UInt32(y0.rounded(.down))
            let right = UInt32(x1.rounded(.up)), bottom = UInt32(y1.rounded(.up))
            guard x1 - x0 >= unit, y1 - y0 >= unit, right > left, bottom > top else { return nil }
            return .redact(left: left, top: top, width: right - left, height: bottom - top, colour: look)
        case .box:
            guard x1 - x0 >= unit, y1 - y0 >= unit else { return nil }
            return .box(left: whole(x0), top: whole(y0), width: UInt32(max(1, whole(x1) - whole(x0))), height: UInt32(max(1, whole(y1) - whole(y0))),
                        colour: look, stroke: stroke, angle: 0)
        case .arrow:
            return .arrow(x1: whole(from.x), y1: whole(from.y), x2: whole(to.x), y2: whole(to.y), colour: look, stroke: stroke)
        case .highlighter:
            let point = EditPoint(x: whole(to.x), y: whole(to.y))
            if let last = line.last, line.count < ImageEditing.maxPoints,
               hypot(Double(point.x - last.x), Double(point.y - last.y)) >= unit { line.append(point) }
            return .highlight(points: line, colour: look, stroke: stroke, angle: 0)
        case .text:
            return nil
        }
    }

    /* The finger lifts: a drag leaves what it made, a tap picks, opens a text, or starts one. */
    public func released(unit: Double, now: Date = Date()) {
        guard let was = press else { return }
        guard !moved else { return endDrag() }
        press = nil
        line = []
        switch was {
        case .finished: return
        case .grab(_, let handle, let at, _, _, _):
            // A tap on a small mark is often on one of its handles: it counts where there is ink under it.
            guard handle != .rotate, handle == .move || under(at, unit: unit) != nil else { return }
            tap(at, unit: unit, now: now, held: true)
        case .draw(_, let at), .empty(let at): tap(at, unit: unit, now: now, held: false)
        }
    }

    private func tap(_ at: CGPoint, unit: Double, now: Date, held: Bool) {
        let index = under(at, unit: unit)
        let before = tapped
        tapped = index.map { ($0, at, now) }
        if let index, case .text = list.operations[index] {
            let twice = before.map { $0.index == index && now.timeIntervalSince($0.when) < Self.double && hypot($0.at.x - at.x, $0.at.y - at.y) < 20 * unit } ?? false
            if twice || tool == .text { return editText(index) }
        }
        // Over another mark too (a label on a box), but not over the selected one, which a press holds.
        if tool == .text, !held || index == nil, onPicture(at) {
            let size = nextSize(.text)
            // The caret's middle where the finger was.
            return type(.text(x: Int32(at.x.rounded()), y: Int32((at.y - Double(size) / 2).rounded()), text: "", colour: looks[.text]?.colour ?? 0,
                              size: size, angle: 0, mirrored: false), at: list.operations.count, existing: false)
        }
        if let index { selected = index } else if !held { selected = nil }
    }

    /* What a drag has made so far, in the list as one step. */
    private func endDrag() {
        let made = live, drew = if case .draw = press { true } else { false }
        press = nil
        line = []
        moved = false
        live = nil
        guard let made, list.operations == began else { return }
        var next = list.operations
        if drew { next.append(made.operation) } else { next[made.index] = made.operation }
        if change(to: next) { selected = made.index }
    }

    /*
     * Everything on the picture taken into the list, before anything else changes it: the drag or the turn still held, as
     * it is (what the fingers do until they lift changes nothing more), and the text being typed.
     */
    private func settle() {
        if press != nil || live != nil {
            endDrag()
            press = .finished
        }
        finishTyping()
    }

    /* The gesture was the system's, or became a two-finger turn: the mark is where it was. */
    public func cancelled() {
        press = nil
        line = []
        moved = false
        live = nil
    }

    /* Two fingers turning: the selected mark by `degrees` since they came down, about its middle. */
    public func rotated(by degrees: Double, unit: Double) {
        guard let selected, let mark, !list.frozen, typing == nil else { return }
        if case .finished = press { return }
        if press != nil { cancelled() }
        if live == nil { began = list.operations }
        let (reduced, place) = alone(mark, at: selected)
        guard let shape = imageMarkShape(width: width, height: height, operations: reduced, index: UInt32(place),
                                         textWidth: ImageMarks.textWidth(mark), near: MarkReach(slop: 0, reach: 0, arm: 0)) else { return }
        let x = shape.outline.map(\.x).reduce(0, +) / Double(shape.outline.count), y = shape.outline.map(\.y).reduce(0, +) / Double(shape.outline.count)
        let angle = degrees * .pi / 180
        let made = imageMarkDragged(width: width, height: height, operations: reduced, index: UInt32(place), handle: .rotate,
                                    from: EditSpot(x: x, y: y - 1_000), to: EditSpot(x: x + sin(angle) * 1_000, y: y - cos(angle) * 1_000),
                                    textWidth: ImageMarks.textWidth(mark), unit: unit, stepped: false)
        if let made { live = Placed(index: selected, operation: made) }
    }

    public func rotationEnded() { endDrag() }
}
