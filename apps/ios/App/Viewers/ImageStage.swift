import HushOSCore
import HushOSKit
import SwiftUI

/*
 * The picture in the image editor with its marks as things to take hold of (docs/editing-design.md, "As built: marks
 * that stay objects"): fitted to the room, a finger's gestures handed to ImageMarking in the finished picture's
 * full-resolution pixels, the selected mark's outline and handles over it. A mark being moved, typed or changed is drawn
 * here by the same code as the save's, between the picture under it and what lies over it (ImageMarks.layers), so it
 * keeps up with the finger and keeps its place in the order.
 */
struct ImageStage: View {
    let marking: ImageMarking
    /* The screen's copy with the list played over it, and the list it shows: behind by a moment after a change. */
    let preview: CGImage?
    let previewed: [ImageEditOp]
    let layers: ImageLayers?
    let name: String
    let disabled: Bool
    @State private var keyboard: CGFloat?
    @State private var turning = false
    /* A finger is down: false again however the gesture ended, one the system took away included. */
    @GestureState private var held = false

    private static let space = "image-stage"

    var body: some View {
        GeometryReader { geometry in
            let frame = Self.fitted(marking.size, in: geometry.size)
            let unit = frame.width > 0 ? Double(marking.size.width) / Double(frame.width) : 1
            ZStack(alignment: .topLeading) {
                picture(frame)
                outline(frame, unit: unit)
                Color.clear
                    .contentShape(Rectangle())
                    .gesture(drag(frame, unit: unit), including: disabled ? .none : .all)
                    .simultaneousGesture(turn(unit: unit), including: disabled || marking.selected == nil ? .none : .all)
                    .accessibilityHidden(true)
                elements(frame, unit: unit)
                typing(frame)
            }
            .coordinateSpace(.named(Self.space))
            .offset(y: -lift(frame, in: geometry))
            .animation(.snappy(duration: 0.25), value: keyboard)
            .frame(width: geometry.size.width, height: geometry.size.height, alignment: .topLeading)
            .clipped()
        }
        .onChange(of: held) { _, held in if !held, !turning { marking.cancelled() } }
        // Taken away in the middle of a gesture (a rebuild, Crop opened): nothing of it is left for the next finger.
        .onDisappear {
            turning = false
            marking.cancelled()
        }
        // Will and did: a keyboard put away for a hardware one says only where it ended up.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)
            .merge(with: NotificationCenter.default.publisher(for: UIResponder.keyboardDidChangeFrameNotification))) { note in
            keyboard = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.minY
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = nil }
    }

    /* Where the image sits in `room`, its proportions kept, with room round it for a handle at its edge. */
    static func fitted(_ size: (width: UInt32, height: UInt32), in room: CGSize) -> CGRect {
        guard size.width > 0, size.height > 0, room.width > 0, room.height > 0 else { return .zero }
        let scale = min(room.width / CGFloat(size.width), room.height / CGFloat(size.height))
        let w = CGFloat(size.width) * scale, h = CGFloat(size.height) * scale
        return CGRect(x: (room.width - w) / 2, y: (room.height - h) / 2, width: w, height: h)
    }

    private func full(_ point: CGPoint, _ frame: CGRect, _ unit: Double) -> CGPoint {
        CGPoint(x: (point.x - frame.minX) * unit, y: (point.y - frame.minY) * unit)
    }

    /* From the finished picture's pixels to this space. */
    private func screen(_ frame: CGRect) -> CGAffineTransform {
        let scale = frame.width / CGFloat(max(1, marking.size.width))
        return CGAffineTransform(translationX: frame.minX, y: frame.minY).scaledBy(x: scale, y: scale)
    }

    // MARK: The picture

    @ViewBuilder private func picture(_ frame: CGRect) -> some View {
        let shown = marking.shown
        switch marking.drawn(previewed: previewed, layered: { layers?.holds($0, without: $1) == true }) {
        case .layered(let apart):
            if let layers {
                image(layers.layers.below, frame)
                mark(shown[apart], at: apart, in: shown, frame)
                if let above = layers.layers.above { image(above, frame) }
            }
        case .finished(let new):
            if let preview { image(preview, frame) }
            ForEach(new, id: \.self) { index in mark(shown[index], at: index, in: shown, frame) }
        }
    }

    private func image(_ image: CGImage, _ frame: CGRect) -> some View {
        Image(decorative: image, scale: 1)
            .resizable()
            .interpolation(.high)
            .frame(width: frame.width, height: frame.height)
            .offset(x: frame.minX, y: frame.minY)
            .allowsHitTesting(false)
    }

    @ViewBuilder private func mark(_ operation: ImageEditOp, at index: Int, in list: [ImageEditOp], _ frame: CGRect) -> some View {
        if let map = map(of: index, in: list) {
            let place = map.concatenating(screen(frame))
            Canvas { context, _ in
                context.clip(to: Path(frame))
                context.withCGContext { drawing in
                    drawing.concatenate(place)
                    ImageMarks.draw(operation, in: drawing)
                }
            }
            .allowsHitTesting(false)
        }
    }

    /* How the image a mark is drawn on lies on the finished picture; a text not typed yet stands for one. */
    private func map(of index: Int, in list: [ImageEditOp]) -> CGAffineTransform? {
        var list = list
        if case .text(let x, let y, "", let colour, let size, let angle, let mirrored) = list[index] {
            list[index] = .text(x: x, y: y, text: ".", colour: colour, size: size, angle: angle, mirrored: mirrored)
        }
        return imageMarkMap(width: marking.width, height: marking.height, operations: list, index: UInt32(index)).map(ImageMarks.transform)
    }

    // MARK: The selected mark

    @ViewBuilder private func outline(_ frame: CGRect, unit: Double) -> some View {
        let index = marking.floating?.index ?? marking.selected
        let chosen = marking.typing == nil && marking.selected != nil && marking.selected == index
        if let index, let shape = marking.shape(of: index, unit: unit, handles: chosen && !disabled) {
            let place = screen(frame)
            let points = shape.outline.map { CGPoint(x: $0.x, y: $0.y).applying(place) }
            // A box and an arrow are their own outline: a line along their stroke would hide its colour.
            let line = Path { path in
                path.addLines(points)
                path.closeSubpath()
            }
            let ring = if case .arrow = marking.shown[index] { true } else { false }
            let outlined = if case .box = marking.shown[index] { false } else { !ring }
            ZStack(alignment: .topLeading) {
                if outlined {
                    line.stroke(Color.white.opacity(0.9), lineWidth: 3)
                    line.stroke(Alpine.primary, lineWidth: 1.5)
                }
                ForEach(Array((chosen ? shape.handles : []).enumerated()), id: \.offset) { _, handle in
                    let at = CGPoint(x: handle.x, y: handle.y).applying(place)
                    if handle.handle == .rotate {
                        Circle().fill(.white).overlay { Circle().strokeBorder(Alpine.primary, lineWidth: 1.5) }
                            .overlay { Image(systemName: "arrow.clockwise").font(.system(size: 12, weight: .bold)).foregroundStyle(.black) }
                            .frame(width: 26, height: 26).position(at)
                    } else if ring {
                        // An arrow's head is no larger than a handle, and shows through it.
                        Circle().strokeBorder(Color.white, lineWidth: 4).overlay { Circle().strokeBorder(Alpine.primary, lineWidth: 1.5) }
                            .frame(width: 16, height: 16).position(at)
                    } else {
                        Circle().fill(.white).overlay { Circle().strokeBorder(Alpine.primary, lineWidth: 1.5) }
                            .frame(width: 14, height: 14).position(at)
                    }
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    // MARK: Fingers

    private func drag(_ frame: CGRect, unit: Double) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .named(Self.space))
            .updating($held) { _, held, _ in held = true }
            .onChanged { value in
                guard !turning else { return }
                marking.pressed(at: full(value.startLocation, frame, unit), unit: unit)
                marking.dragged(to: full(value.location, frame, unit), unit: unit)
            }
            .onEnded { _ in
                guard !turning else { return }
                marking.released(unit: unit)
            }
    }

    /* Two fingers turn the selected mark, as its handle does. */
    private func turn(unit: Double) -> some Gesture {
        RotateGesture(minimumAngleDelta: .degrees(4))
            .onChanged { value in
                turning = true
                marking.rotated(by: value.rotation.degrees, unit: unit)
            }
            .onEnded { _ in
                marking.rotationEnded()
                turning = false
            }
    }

    // MARK: VoiceOver

    /* One element a mark, where it is: picked by a double tap, moved, opened and taken away by its actions. */
    @ViewBuilder private func elements(_ frame: CGRect, unit: Double) -> some View {
        Color.clear.frame(width: frame.width, height: frame.height).offset(x: frame.minX, y: frame.minY).allowsHitTesting(false)
            .accessibilityElement().accessibilityLabel(name).accessibilityAddTraits(.isImage)
        // Not while a finger moves one: each is asked of the core, and nobody is listening then.
        if !disabled, marking.typing == nil, marking.live == nil {
            let list = marking.list.operations
            ForEach(marking.outlines, id: \.index) { mark in
                let index = Int(mark.index)
                if list.indices.contains(index) {
                    let box = bounds(mark.outline, frame)
                    Color.clear
                        .frame(width: max(44, box.width), height: max(44, box.height))
                        .position(x: box.midX, y: box.midY)
                        .allowsHitTesting(false)
                        .accessibilityElement()
                        .accessibilityLabel(imageMarkName(operation: list[index]) ?? "")
                        .accessibilityAddTraits(marking.selected == index ? [.isButton, .isSelected] : .isButton)
                        .accessibilityAction { marking.select(index) }
                        .accessibilityActions {
                            if case .text = list[index] { Button(ImageWords.editText) { marking.editText(index) } }
                            Button(ImageWords.moveUp) { step(index, 0, -1, unit) }
                            Button(ImageWords.moveDown) { step(index, 0, 1, unit) }
                            Button(ImageWords.moveLeft) { step(index, -1, 0, unit) }
                            Button(ImageWords.moveRight) { step(index, 1, 0, unit) }
                            Button(ImageWords.delete) {
                                marking.select(index)
                                marking.delete()
                            }
                        }
                }
            }
            if let selected = marking.selected, let angle = marking.angle,
               let handle = marking.shape(of: selected, unit: unit, handles: true)?.handles.first(where: { $0.handle == .rotate }) {
                Color.clear.frame(width: 44, height: 44)
                    .position(CGPoint(x: handle.x, y: handle.y).applying(screen(frame)))
                    .allowsHitTesting(false)
                    .accessibilityElement()
                    .accessibilityLabel(ImageWords.rotate)
                    .accessibilityValue(Text(verbatim: "\(angle.formatted(.number.precision(.fractionLength(0...1))))°"))
                    .accessibilityAdjustableAction { way in marking.turn(by: way == .increment ? 15 : -15) }
            }
        }
    }

    private func step(_ index: Int, _ x: Double, _ y: Double, _ unit: Double) {
        marking.select(index)
        marking.nudge(x: x * 10, y: y * 10, unit: unit)
    }

    private func bounds(_ outline: [EditSpot], _ frame: CGRect) -> CGRect {
        let points = outline.map { CGPoint(x: $0.x, y: $0.y).applying(screen(frame)) }
        let xs = points.map(\.x), ys = points.map(\.y)
        return CGRect(x: xs.min() ?? 0, y: ys.min() ?? 0, width: (xs.max() ?? 0) - (xs.min() ?? 0), height: (ys.max() ?? 0) - (ys.min() ?? 0))
    }

    // MARK: Typing

    @ViewBuilder private func typing(_ frame: CGRect) -> some View {
        if let typing = marking.typing, case .text(let x, let y, let text, let colour, let size, _, _) = typing.operation,
           let map = map(of: typing.index, in: marking.shown) {
            let upright = ImageMarks.transform(imageMarkUpright(operation: typing.operation))
            ImageTextField(text: text, size: Double(size), colour: colour,
                           transform: CGAffineTransform(translationX: CGFloat(x), y: CGFloat(y)).concatenating(upright).concatenating(map)
                               .concatenating(screen(frame)),
                           onText: marking.typed, onDone: marking.finishTyping)
        }
    }

    /* How far the picture goes up so the end of what is typed stays over the keyboard. */
    private func lift(_ frame: CGRect, in geometry: GeometryProxy) -> CGFloat {
        guard let keyboard, let typing = marking.typing, case .text(let x, let y, let text, _, let size, _, _) = typing.operation,
              let map = map(of: typing.index, in: marking.shown) else { return 0 }
        let lines = Double(text.split(separator: "\n", omittingEmptySubsequences: false).count)
        let end = CGPoint(x: Double(x), y: Double(y) + Double(size) * (1 + (lines - 1) * ImageEditing.lineHeight))
            .applying(ImageMarks.transform(imageMarkUpright(operation: typing.operation))).applying(map).applying(screen(frame))
        let bottom = geometry.frame(in: .global).minY + end.y + 24
        // Never so far that the line itself leaves at the top.
        return max(0, min(bottom - keyboard, end.y - 40))
    }
}

/* The picture under and over one mark, and the list they were drawn from. */
struct ImageLayers {
    let layers: ImageMarks.Layers
    let index: Int
    let others: [ImageEditOp]

    init(_ layers: ImageMarks.Layers, of list: [ImageEditOp], index: Int) {
        self.layers = layers
        self.index = index
        others = Self.others(list, index)
    }

    private static func others(_ list: [ImageEditOp], _ index: Int) -> [ImageEditOp] { Array(list[..<index] + list[min(index + 1, list.count)...]) }

    /* Whether they are still what is under and over the mark at `index` of `list`, whatever became of the mark. */
    func holds(_ list: [ImageEditOp], without index: Int) -> Bool { index == self.index && list.indices.contains(index) && Self.others(list, index) == others }
}
