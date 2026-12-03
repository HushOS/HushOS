import CoreGraphics
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Marks on the phone as things to take hold of (ImageMarking, ImageMarks): what a finger does to the list, what is typed
 * and kept, and that a mark is drawn the same wherever it is drawn. Where a mark is and what a drag makes of it are the
 * core's own tests (image_marks.rs).
 */
@MainActor @Suite struct ImageMarkingTests {
    private static let red: UInt32 = 0xE53935
    private let box = ImageEditOp.box(left: 40, top: 40, width: 60, height: 40, colour: red, stroke: 4, angle: 0)

    private func marking(_ operations: [ImageEditOp] = []) -> ImageMarking {
        let marking = ImageMarking(width: 400, height: 300)
        operations.forEach(marking.add)
        return marking
    }

    private func drag(_ marking: ImageMarking, _ from: (Double, Double), _ to: (Double, Double), steps: Int = 10) {
        marking.pressed(at: CGPoint(x: from.0, y: from.1), unit: 1)
        for step in 1...steps {
            let share = Double(step) / Double(steps)
            marking.dragged(to: CGPoint(x: from.0 + (to.0 - from.0) * share, y: from.1 + (to.1 - from.1) * share), unit: 1)
        }
        marking.released(unit: 1)
    }

    private func tap(_ marking: ImageMarking, _ x: Double, _ y: Double, at now: Date = Date()) {
        marking.pressed(at: CGPoint(x: x, y: y), unit: 1)
        marking.released(unit: 1, now: now)
    }

    /* A drag is one step of Undo however many moves it took, and the mark keeps its place under a later turn. */
    @Test func aDragMovesAMarkInItsPlaceAndUndoesWhole() {
        let marking = marking([box, .rotate(turns: 1)])
        // 400 x 300 turned is 300 x 400: the box's left side, at (40, 60), is at (240, 40).
        drag(marking, (240, 42), (200, 72))
        let moved = ImageEditOp.box(left: 70, top: 80, width: 60, height: 40, colour: Self.red, stroke: 4, angle: 0)
        #expect(marking.list.operations == [moved, .rotate(turns: 1)])
        #expect(marking.selected == 0 && marking.live == nil)
        marking.undo()
        #expect(marking.list.operations == [box, .rotate(turns: 1)] && marking.selected == 0)
        marking.redo()
        #expect(marking.list.operations == [moved, .rotate(turns: 1)])
    }

    /* A tool draws over what is there; what it drew is selected and moves at once; a tap elsewhere picks or lets go. */
    @Test func aToolDrawsOverOtherMarksAndATapPicks() {
        let marking = marking([.redact(left: 20, top: 20, width: 100, height: 100, colour: 0)])
        marking.choose(.box)
        drag(marking, (60, 60), (200, 160))
        #expect(marking.list.operations.count == 2 && marking.selected == 1 && marking.tool == .box)
        // Its side, with the tool still chosen: it moves, and no third mark is drawn.
        drag(marking, (200, 135), (230, 135))
        #expect(marking.list.operations.count == 2)
        guard case .box(let left, _, _, _, _, _, _) = marking.list.operations[1] else { Issue.record("no box"); return }
        #expect(left == 90)
        tap(marking, 25, 25)
        #expect(marking.selected == 0)
        tap(marking, 350, 250)
        #expect(marking.selected == nil && marking.list.operations.count == 2)
    }

    /*
     * Text is typed on the picture: counted as unsaved at once, every line break one kind, kept when finished, gone when
     * blank or emptied; a double tap opens it again. Fails if a save, a close or another tool loses what was typed.
     */
    @Test func aTextIsTypedOnThePictureAndNeverLostOrLeftBlank() {
        let marking = marking()
        marking.choose(.text)
        tap(marking, 100, 100)
        #expect(marking.typing != nil && marking.operations.isEmpty)
        marking.typed("One\r\ntwo\u{7}\n\n")
        #expect(marking.typedText == "One\ntwo\n\n")
        let kept = ImageEditOp.text(x: 100, y: 92, text: "One\ntwo", colour: Self.red, size: 17, angle: 0, mirrored: false)
        #expect(marking.operations == [kept])
        // A save takes it as it is, and then nothing changes the list.
        #expect(marking.ask() == ImageEdit([kept]))
        marking.typed("other")
        marking.editText(0)
        #expect(marking.typing == nil && marking.list.operations == [kept])
        marking.answered()
        // The first tap with no tool picks it, the second opens it.
        marking.choose(nil)
        let now = Date()
        tap(marking, 105, 98, at: now)
        #expect(marking.selected == 0 && marking.typing == nil)
        tap(marking, 105, 98, at: now.addingTimeInterval(0.2))
        #expect(marking.typedText == "One\ntwo")
        marking.typed("  \n ")
        marking.choose(.arrow)
        #expect(marking.list.operations.isEmpty && marking.tool == .arrow)
        marking.undo()
        #expect(marking.list.operations == [kept])
    }

    /*
     * The bar is there while a text is typed: what it does is done to the text as typed so far. Fails if a Delete or a colour
     * leaves the text being typed pointing at a place in the list that is another's, or past its end.
     */
    @Test func whatTheBarDoesWhileTypingIsDoneToTheText() {
        let marking = marking([box])
        marking.choose(.text)
        tap(marking, 100, 200)
        marking.typed("Hello")
        marking.recolour(0x0071E3)
        guard case .text(_, _, let text, let colour, _, _, _)? = marking.list.operations.last else { Issue.record("no text"); return }
        #expect(text == "Hello" && colour == 0x0071E3 && marking.typing == nil)
        // Under the box now, whose place the text's would be once it is deleted.
        marking.go(.back)
        marking.editText(0)
        marking.typed("Hello there")
        marking.delete()
        marking.finishTyping()
        #expect(marking.list.operations == [box] && marking.typing == nil)
    }

    /* Full at 500 characters: one more in the middle isn't taken, rather than the last one lost for it. */
    @Test func aFullTextTakesNoMore() {
        let marking = marking()
        marking.choose(.text)
        tap(marking, 100, 100)
        let full = String(repeating: "ab", count: 250)
        marking.typed(full)
        marking.typed("X" + full)
        #expect(marking.typedText == full)
        marking.typed(String(full.dropLast(3)))
        #expect(marking.typedText.count == 497)
        // Nearly full: what there is room for of a paste at the front, and all that was there.
        let nearly = String(repeating: "ab", count: 249) + "z"
        marking.typed(nearly)
        #expect(marking.typed("0123456789" + nearly) == "0" + nearly)
        #expect(marking.typedText == "0" + nearly)
    }

    /*
     * A frame of a drag asks the core where the picture lies once for the whole drag, whatever else is drawn on it: each call
     * hands a list over, and one with long strokes in it is a lot to copy at every frame. And what it says is what the whole
     * list does.
     */
    @Test func aDragAsksForTheWayToThePictureOnce() throws {
        let stroke = ImageEditOp.highlight(points: (0..<5_000).map { EditPoint(x: Int32($0 % 300), y: Int32($0 % 200)) }, colour: 0, stroke: 4, angle: 0)
        let list = [stroke, .crop(left: 10, top: 20, width: 300, height: 240), box, .rotate(turns: 1), stroke, .resize(width: 120, height: 150)]
        let marking = marking(list)
        for (index, operation) in list.enumerated() where ImageMarks.isMark(operation) {
            #expect(marking.map(of: index) == imageMarkMap(width: marking.width, height: marking.height, operations: list, index: UInt32(index)))
        }
        #expect(marking.size == (120, 150))
        marking.select(2)
        let on = try #require(marking.shape(of: 2, unit: 1, handles: false)).outline
        let from = CGPoint(x: (on[0].x + on[1].x) / 2, y: (on[0].y + on[1].y) / 2)
        let asked = marking.geometryAsked
        marking.pressed(at: from, unit: 1)
        for step in 1...30 {
            marking.dragged(to: CGPoint(x: from.x + Double(step), y: from.y + Double(step)), unit: 1)
            _ = marking.map(of: 2)
            _ = marking.size
        }
        #expect(marking.live != nil && marking.geometryAsked == asked)
    }

    /* A slider or a colour dragged is one step; picked at again, another. And the next mark of the tool looks the same. */
    @Test func aColourDragIsOneStepAndTheToolKeepsIt() {
        let marking = marking()
        marking.choose(.highlighter)
        drag(marking, (50, 150), (250, 150))
        marking.beginRun()
        for colour: UInt32 in [0x111111, 0x7C5CBF] { marking.recolour(colour) }
        marking.beginRun()
        marking.resize(40)
        #expect(marking.colour == 0x7C5CBF && marking.markSize == 40)
        marking.undo()
        #expect(marking.colour == 0x7C5CBF && marking.markSize == 10)
        marking.undo()
        #expect(marking.colour == 0xFFD60A)
        marking.redo()
        marking.redo()
        marking.select(nil)
        drag(marking, (50, 250), (250, 250))
        #expect(marking.list.operations.count == 2 && marking.colour == 0x7C5CBF && marking.markSize == 40)
    }

    /* Nothing a finger, a menu or VoiceOver does changes the list while a question about it is open. */
    @Test func aQuestionHoldsTheListAgainstEveryWayOfChangingIt() {
        let marking = marking([box, .redact(left: 200, top: 200, width: 30, height: 30, colour: 0)])
        marking.select(0)
        let asked = marking.ask()
        drag(marking, (40, 60), (90, 90))
        marking.delete()
        marking.duplicate(unit: 1)
        marking.go(.front)
        marking.turn(by: 15)
        marking.nudge(x: 5, y: 5, unit: 1)
        marking.recolour(0)
        marking.undo()
        marking.rotated(by: 40, unit: 1)
        marking.rotationEnded()
        #expect(marking.list.operations == asked.operations)
        marking.answered()
        marking.delete()
        #expect(marking.list.operations.count == 1)
    }

    /* An editor put away by a rebuild of the screens comes back with its list, its Undo, its selection and what was being typed. */
    @Test func whatWasBeingTypedComesBackWithTheEditor() {
        let marking = marking([box])
        marking.choose(.text)
        tap(marking, 100, 200)
        marking.typed("Half a wor")
        let back = ImageMarking(width: 400, height: 300, from: marking.saved)
        #expect(back.typedText == "Half a wor" && back.tool == .text)
        back.typed("Half a word")
        back.finishTyping()
        #expect(back.list.operations.count == 2 && back.selected == 1)
        back.undo()
        #expect(back.list.operations == [box])
    }

    // MARK: Drawing

    /*
     * A mark under a redaction is never drawn over it: until what is under and over it is there, the finished picture
     * stays, whatever is done to the mark. Only marks the picture hasn't got yet, over all it has, go on top, in order.
     */
    @Test func nothingIsDrawnOverARedactionItIsUnder() {
        let words = ImageEditOp.text(x: 40, y: 100, text: "Number 14", colour: Self.red, size: 20, angle: 0, mirrored: false)
        let redact = ImageEditOp.redact(left: 60, top: 90, width: 60, height: 40, colour: 0)
        let marking = marking([words, redact])
        let finished = marking.list.operations
        func now(ready: Bool = false, previewed: [ImageEditOp]? = nil) -> ImageMarking.Drawn {
            marking.drawn(previewed: previewed ?? finished) { _, _ in ready }
        }
        let still = ImageMarking.Drawn.finished(then: 0..<0)
        // Its visible end dragged, then typed in: the picture as it was, until its layers are there.
        marking.pressed(at: CGPoint(x: 45, y: 110), unit: 1)
        marking.dragged(to: CGPoint(x: 45, y: 60), unit: 1)
        #expect(marking.floating?.index == 0 && now() == still && now(ready: true) == .layered(0))
        marking.released(unit: 1)
        #expect(now() == still)
        marking.editText(0)
        marking.typed("Number 14 Lane")
        #expect(now() == still && now(ready: true) == .layered(0))
        marking.finishTyping()
        // New ones go on top of all the picture has, one after another, and a redaction among them in its place.
        let before = marking.list.operations
        marking.choose(.box)
        drag(marking, (200, 200), (260, 240))
        #expect(now(previewed: before) == .finished(then: 2..<3))
        marking.choose(.redact)
        marking.pressed(at: CGPoint(x: 300, y: 200), unit: 1)
        marking.dragged(to: CGPoint(x: 340, y: 240), unit: 1)
        #expect(now(previewed: before) == .finished(then: 2..<4))
        marking.released(unit: 1)
        // Not over a picture that shows another list, or another size of it.
        #expect(now(previewed: [redact]) == still)
        marking.add(.rotate(turns: 1))
        #expect(now(previewed: before) == still)
    }

    /*
     * A drag still held is taken into the list before anything else changes it, and changes nothing more until the finger
     * lifts. Fails (or crashes) if a drag let go after an Undo or a Delete is written over the place it was taken from.
     */
    @Test func whatAFingerHoldsIsSettledBeforeTheListChanges() {
        func boxed(_ left: Int32, _ top: Int32, colour: UInt32 = Self.red, stroke: UInt32 = 4) -> ImageEditOp {
            .box(left: left, top: top, width: 60, height: 40, colour: colour, stroke: stroke, angle: 0)
        }
        let other = boxed(200, 200), moved = boxed(70, 70)
        let changes: [(String, (ImageMarking) -> Void, [ImageEditOp])] = [
            ("undo", { $0.undo() }, [other, box]), ("redo", { $0.redo() }, [other, moved]), ("delete", { $0.delete() }, [other]),
            ("another", { $0.choose(.arrow) }, [other, moved]), ("turn", { $0.add(.rotate(turns: 1)) }, [other, moved, .rotate(turns: 1)]),
            ("copy", { $0.duplicate(unit: 1) }, [other, moved, boxed(90, 90)]), ("order", { $0.go(.back) }, [moved, other]),
            ("colour", { $0.pick(0) }, [other, boxed(70, 70, colour: 0)]), ("size", { $0.resize(9) }, [other, boxed(70, 70, stroke: 9)]),
            ("nudge", { $0.nudge(x: 5, y: 0, unit: 1) }, [other, boxed(75, 70)]),
            ("question", { marking in _ = marking.ask(); marking.answered() }, [other, moved]),
        ]
        for (name, change, after) in changes {
            let marking = marking([other, box])
            marking.select(1)
            marking.pressed(at: CGPoint(x: 40, y: 60), unit: 1)
            marking.dragged(to: CGPoint(x: 70, y: 90), unit: 1)
            change(marking)
            #expect(marking.live == nil, "\(name)")
            // As the gesture goes on: every move says where it began.
            marking.pressed(at: CGPoint(x: 40, y: 60), unit: 1)
            marking.dragged(to: CGPoint(x: 120, y: 140), unit: 1)
            marking.released(unit: 1)
            #expect(marking.list.operations == after, "\(name)")
        }
        // Two fingers turning it, the same; and the next finger is a new one.
        let turning = marking([other, box])
        turning.select(1)
        turning.rotated(by: 30, unit: 1)
        turning.delete()
        turning.rotated(by: 60, unit: 1)
        turning.rotationEnded()
        #expect(turning.list.operations == [other])
        tap(turning, 200, 220)
        #expect(turning.selected == 0)
    }

    /* Undo of a new order leaves the mark that was moved selected, never the one now in its place, so Delete takes the right one. */
    @Test func undoFollowsTheSelectedMark() {
        let other = ImageEditOp.box(left: 200, top: 200, width: 60, height: 40, colour: Self.red, stroke: 4, angle: 0)
        let marking = marking([box, other])
        marking.select(0)
        marking.go(.front)
        #expect(marking.selected == 1)
        marking.undo()
        #expect(marking.selected == 0)
        marking.redo()
        #expect(marking.selected == 1)
        marking.undo()
        marking.delete()
        #expect(marking.list.operations == [other])
        marking.undo()
        // A copy of the other, undone: the copy was selected and is gone, and nothing stands in for it.
        marking.select(1)
        marking.duplicate(unit: 1)
        marking.undo()
        #expect(marking.selected == nil)
        // Two exactly alike: neither can be told from the other.
        let twins = ImageEditList(operations: [box, other, box])
        #expect(twins.stillSelected(0, before: [box, box, other]) == nil)
        #expect(twins.stillSelected(1, before: [box, .box(left: 9, top: 200, width: 60, height: 40, colour: Self.red, stroke: 4, angle: 0), box]) == 1)
    }

    /* With Text picked a drag is no tap: only a tap starts a text and brings the keyboard up. */
    @Test func onlyATapStartsAText() {
        let marking = marking()
        marking.choose(.text)
        drag(marking, (50, 50), (200, 150))
        #expect(marking.typing == nil)
        tap(marking, 50, 50)
        #expect(marking.typing?.index == 0)
    }

    /* Every mark's outline from one call to the core for a list, however often the screen draws: and one call more once it changes. */
    @Test func theOutlinesAreAskedForOnceAList() {
        let marking = marking([box, .rotate(turns: 1), .text(x: 10, y: 10, text: "Hi", colour: Self.red, size: 20, angle: 0, mirrored: false)])
        let outlines = marking.outlines
        #expect(outlines.map(\.index) == [0, 2])
        for each in outlines { #expect(marking.shape(of: Int(each.index), unit: 1, handles: false)?.outline == each.outline) }
        for _ in 0..<5 { _ = marking.outlines }
        #expect(marking.outlinesAsked == 1)
        marking.select(0)
        marking.nudge(x: 5, y: 0, unit: 1)
        #expect(marking.shape(of: 0, unit: 1, handles: false)?.outline == marking.outlines[0].outline && marking.outlinesAsked == 2)
    }

    /* Each colour picked is a step of its own, apart from a size before it, a colour tried after it and another mark's. */
    @Test func eachColourIsItsOwnStep() {
        let marking = marking([.box(left: 200, top: 200, width: 60, height: 40, colour: Self.red, stroke: 4, angle: 0), box])
        marking.select(1)
        marking.beginRun()
        marking.resize(9)
        marking.pick(0x0071E3)
        marking.recolour(0x7C5CBF)
        marking.recolour(0x7C5CC0)
        marking.select(0)
        marking.recolour(0)
        func looks() -> [[UInt32]] {
            marking.list.operations.map { if case .box(_, _, _, _, let colour, let stroke, _) = $0 { [colour, stroke] } else { [] } }
        }
        #expect(looks() == [[0, 4], [0x7C5CC0, 9]])
        marking.undo()
        #expect(looks() == [[Self.red, 4], [0x7C5CC0, 9]])
        marking.undo()
        #expect(looks() == [[Self.red, 4], [0x0071E3, 9]])
        marking.undo()
        #expect(looks() == [[Self.red, 4], [Self.red, 9]])
        marking.undo()
        #expect(looks() == [[Self.red, 4], [Self.red, 4]])
    }

    /* A new mark starts on the picture: a press in the margin beside it draws and types nothing, and still takes a handle there. */
    @Test func aNewMarkStartsOnThePicture() {
        for tool in ImageMarking.Tool.allCases {
            let marking = marking()
            marking.choose(tool)
            for (x, y) in [(-5.0, 100.0), (405, 100), (100, -5), (100, 305)] {
                tap(marking, x, y)
                #expect(marking.typing == nil, "\(tool)")
                drag(marking, (x, y), (200, 150))
                #expect(marking.list.operations.isEmpty, "\(tool)")
            }
        }
        let atEdge = marking([.box(left: 340, top: 100, width: 60, height: 40, colour: Self.red, stroke: 4, angle: 0)])
        atEdge.choose(.box)
        atEdge.select(0)
        // Its right edge's handle, by a finger beside the picture.
        drag(atEdge, (404, 120), (384, 120))
        #expect(atEdge.list.operations == [.box(left: 340, top: 100, width: 44, height: 40, colour: Self.red, stroke: 4, angle: 0)])
    }

    /*
     * Where a text's letters are is where they are drawn, whatever they are: an accent over the line, an emoji, letters that
     * run left. Fails if a redaction over part of one is taken to miss it.
     */
    @Test func aTextsLettersAreWhereItSaysTheyAre() throws {
        for text in ["Our house", "ÅÊŐ\u{301}\u{301}\u{301}", "👩‍👩‍👧 home 🏠", "שלום עולם", "مرحبا بالعالم", "Wj\nﷺ yg"] {
            let op = ImageEditOp.text(x: 600, y: 200, text: text, colour: Self.red, size: 60, angle: 0, mirrored: false)
            let canvas = try EditCanvas(width: 1600, height: 600, space: CGColorSpace(name: CGColorSpace.sRGB)!)
            canvas.draw(op, sx: 1, sy: 1)
            let ink = try #require(ImageMarks.ink(op))
            let drawn = try pixels(try canvas.image(alpha: true))
            var outside = 0, inside = 0
            for y in 0..<600 {
                for x in 0..<1600 where drawn[(y * 1600 + x) * 4 + 3] > 8 {
                    let there = Double(x) >= 600 + ink.left - 2 && Double(x) <= 600 + ink.right + 2 && Double(y) >= 200 + ink.top - 2 && Double(y) <= 200 + ink.bottom + 2
                    if there { inside += 1 } else { outside += 1 }
                }
            }
            #expect(outside == 0 && inside > 500, "\(text): \(outside) of \(inside + outside), \(ink)")
        }
    }

    /*
     * The screen's smaller copy never shows more of a redaction than the file has: one 3 pixels wide, on a copy a quarter of the
     * size and then a resize to a tenth, covers a third of a column in both: rounded out on the copy, it would be most of one.
     */
    @Test func theScreenShowsNoMoreCoverThanTheFileHas() throws {
        let full = try source(width: 800, height: 400).preview, copy = try source(width: 200, height: 100).preview
        let list: [ImageEditOp] = [.redact(left: 403, top: 0, width: 3, height: 400, colour: 0), .redact(left: 101, top: 0, width: 200, height: 400, colour: 0),
                                   .resize(width: 80, height: 40)]
        let file = try ImageEditing.render(full, fullWidth: 800, fullHeight: 400, operations: list)
        let screen = try ImageEditing.render(copy, fullWidth: 800, fullHeight: 400, operations: list)
        // How much is covered, in columns of the file: the narrow one, and the wide one with its edges.
        func cover(_ canvas: EditCanvas, _ from: Int, _ to: Int) throws -> Double {
            let drawn = try pixels(try canvas.image(alpha: false)), row = canvas.height / 2 * canvas.width
            let columns = (from * canvas.width / 80)..<(to * canvas.width / 80)
            return columns.reduce(0) { $0 + (255 - Double(drawn[(row + $1) * 4])) / 255 } * 80 / Double(canvas.width)
        }
        for (from, to) in [(37, 44), (6, 34)] {
            let shown = try cover(screen, from, to), saved = try cover(file, from, to)
            // Give or take what two filters make of an edge.
            #expect(abs(shown - saved) < 0.2, "\(from) to \(to): \(shown) on screen, \(saved) in the file")
        }
    }

    /* An emoji keeps its own colours in the saved pixels, the letters beside it theirs. */
    @Test func anEmojiKeepsItsColours() throws {
        let canvas = try EditCanvas(width: 400, height: 200, space: CGColorSpace(name: CGColorSpace.displayP3)!)
        canvas.draw(.text(x: 20, y: 40, text: "🟩a", colour: 0x0071E3, size: 100, angle: 0, mirrored: false), sx: 1, sy: 1)
        let drawn = try pixels(try canvas.image(alpha: true))
        var green = 0, blue = 0
        for at in stride(from: 0, to: drawn.count, by: 4) where drawn[at + 3] > 200 {
            if Int(drawn[at + 1]) > Int(drawn[at + 2]) + 60 { green += 1 }
            if Int(drawn[at + 2]) > Int(drawn[at + 1]) + 60 { blue += 1 }
        }
        #expect(green > 2_000 && blue > 300, "\(green) \(blue)")
    }

    private func source(width: Int = 400, height: Int = 300) throws -> ImageEditing.Source {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return ImageEditing.Source(kind: .png, width: UInt32(width), height: UInt32(height), preview: context.makeImage()!, hasLocation: false, motion: false)
    }

    private func pixels(_ image: CGImage) throws -> [UInt8] {
        let canvas = try EditCanvas(image)
        return Array(UnsafeRawBufferPointer(start: canvas.pixels, count: canvas.rowBytes * canvas.height))
    }

    /* How many samples of two pictures differ by more than an edge's smoothing. */
    private func off(_ a: CGImage, _ b: CGImage) throws -> Int {
        #expect((a.width, a.height) == (b.width, b.height))
        return zip(try pixels(a), try pixels(b)).reduce(0) { $0 + (abs(Int($1.0) - Int($1.1)) > 60 ? 1 : 0) }
    }

    private let marks: [ImageEditOp] = [
        .text(x: 150, y: 90, text: "Two\nlines", colour: 0x0071E3, size: 40, angle: 330, mirrored: false),
        .box(left: 150, top: 110, width: 110, height: 60, colour: red, stroke: 8, angle: 200),
        .highlight(points: [EditPoint(x: 120, y: 110), EditPoint(x: 220, y: 160), EditPoint(x: 260, y: 120)], colour: 0x7C5CBF, stroke: 20, angle: 2_750),
        .arrow(x1: 130, y1: 90, x2: 250, y2: 180, colour: red, stroke: 8),
    ]

    /*
     * A mark brought to the front past a crop, turns and flips, its text's turn and mirroring with it: the picture is as it
     * was. Fails if a text comes out upright or the right way round once the flip is under it.
     */
    @Test func aMarkBroughtOverAFlipLooksTheSame() throws {
        let source = try source()
        let between: [ImageEditOp] = [.crop(left: 40, top: 20, width: 300, height: 240), .rotate(turns: 1), .flip(horizontal: true), .rotate(turns: 2),
                                      .flip(horizontal: false), .flip(horizontal: true)]
        for mark in marks {
            let list = [mark] + between + [.redact(left: 0, top: 0, width: 6, height: 6, colour: 0x808080)]
            let after = try #require(imageMarkReordered(width: 400, height: 300, operations: list, index: 0, order: .front))
            let before = try #require(ImageEditing.preview(source, operations: list))
            let drawn = try off(before, try #require(ImageEditing.preview(source, operations: Array(list.dropFirst()))))
            #expect(drawn > 1_000, "nothing drawn by \(mark)")
            let moved = try off(before, try #require(ImageEditing.preview(source, operations: after.operations)))
            #expect(moved < 60, "\(mark): \(moved)")
        }
    }

    /*
     * The picture with a mark between its two layers, as the screen draws it under a finger, is the picture: what is over
     * the mark stays over it. Fails if a mark jumps to the front while it is moved, or a later crop or turn misses a layer.
     */
    @Test func theLayersRoundAMarkMakeThePicture() throws {
        let source = try source()
        let list = [marks[1], .crop(left: 40, top: 20, width: 300, height: 240), marks[2], .rotate(turns: 1),
                    .redact(left: 100, top: 100, width: 60, height: 60, colour: 0x0A7C5C), marks[3]]
        let whole = try #require(ImageEditing.preview(source, operations: list))
        for index in [0, 2, 4, 5] {
            let layers = try #require(ImageMarks.layers(source, operations: list, index: index))
            let canvas = try EditCanvas(layers.below)
            let context = try canvas.context()
            context.saveGState()
            context.translateBy(x: 0, y: CGFloat(canvas.height))
            context.scaleBy(x: 1, y: -1)
            context.concatenate(ImageMarks.transform(try #require(imageMarkMap(width: 400, height: 300, operations: list, index: UInt32(index)))))
            ImageMarks.draw(list[index], in: context)
            context.restoreGState()
            if let above = layers.above { context.draw(above, in: CGRect(x: 0, y: 0, width: canvas.width, height: canvas.height)) }
            #expect(try off(try canvas.image(alpha: true), whole) < 60, "mark \(index)")
        }
    }

    /* A colour chosen for a photo with a wider profile is that colour in it, not its numbers. */
    @Test func aChosenColourIsItselfInADisplayP3Photo() throws {
        let edited = try ImageEditing.edit(try EditFixture.data("photo.jpg"), operations: [.redact(left: 16, top: 16, width: 96, height: 96, colour: Self.red)])
        let image = try ImageEditing.decode(edited.bytes, maxPixels: 1_000_000)
        #expect(image.colorSpace?.name == CGColorSpace.displayP3)
        let srgb = CGContext(data: nil, width: 256, height: 192, bitsPerComponent: 8, bytesPerRow: 256 * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                             bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        srgb.draw(image, in: CGRect(x: 0, y: 0, width: 256, height: 192))
        let pixel = srgb.data!.advanced(by: (64 * 256 + 64) * 4).assumingMemoryBound(to: UInt8.self)
        for (band, want) in [0xE5, 0x39, 0x35].enumerated() { #expect(abs(Int(pixel[band]) - want) <= 8, "band \(band) is \(pixel[band])") }
    }
}
