import HushOSCore
import HushOSKit
import SwiftUI

/*
 * What a mark looks like and what can be done with it, in the image editor's bottom bar in the tools' place: the way back
 * to them, its colour, its thickness (a text's size), Delete, and the rest behind the three dots. With a tool chosen and
 * nothing selected they are the next mark's.
 */
struct ImageMarkBar: View {
    let marking: ImageMarking
    /* The finished picture's pixels in one point, for a copy's step. */
    let unit: Double
    @State private var colouring = false
    @State private var sizing = false

    var body: some View {
        Button { marking.choose(nil) } label: { HeaderIcon(symbol: "chevron.backward") }
            .accessibilityLabel(ImageWords.allTools)
        Spacer()
        Button {
            marking.beginRun()
            colouring = true
        } label: { ImageSwatch(colour: marking.colour, size: 24) }
            .accessibilityLabel(ImageWords.colour)
            .popover(isPresented: $colouring) { ImageColours(marking: marking) }
        if let sizes = marking.sizes {
            Button {
                marking.beginRun()
                sizing = true
            } label: { HeaderIcon(symbol: marking.settings == .text ? "textformat.size" : "lineweight") }
                .accessibilityLabel(marking.settings == .text ? ImageWords.size : ImageWords.thickness)
                .popover(isPresented: $sizing) {
                    Slider(value: size(sizes), in: 0...1) { editing in if editing { marking.beginRun() } }
                        .accessibilityLabel(marking.settings == .text ? ImageWords.size : ImageWords.thickness)
                        .accessibilityValue(Text(verbatim: "\(marking.markSize)"))
                        .tint(Alpine.primary)
                        .frame(width: 220)
                        .padding(Alpine.Space.s4)
                        .presentationCompactAdaptation(.popover)
                }
        }
        if let mark = marking.mark {
            Button(role: .destructive) { marking.delete() } label: { HeaderIcon(symbol: "trash") }
                .accessibilityLabel(ImageWords.delete)
            Menu {
                if case .text = mark, let selected = marking.selected {
                    Button(ImageWords.editText, systemImage: "pencil") { marking.editText(selected) }
                }
                Button(ImageWords.duplicate, systemImage: "plus.square.on.square") { marking.duplicate(unit: unit) }
                Section {
                    order(ImageWords.front, "square.3.layers.3d.top.filled", .front)
                    order(ImageWords.forward, "square.2.layers.3d.top.filled", .forward)
                    order(ImageWords.backward, "square.2.layers.3d.bottom.filled", .backward)
                    order(ImageWords.back, "square.3.layers.3d.bottom.filled", .back)
                }
                // Its icon red as its word is: the bar's own tint is on the rest.
                Section { Button(ImageWords.delete, systemImage: "trash", role: .destructive) { marking.delete() }.tint(Alpine.danger) }
            } label: { HeaderIcon(symbol: "ellipsis") }
                .accessibilityLabel(ImageWords.more)
        }
    }

    private func order(_ name: String, _ symbol: String, _ order: MarkOrder) -> some View {
        Button(name, systemImage: symbol) { marking.go(order) }.disabled(!marking.canGo(order))
    }

    /* The same way along the slider is the same times larger anywhere on it. */
    private func size(_ sizes: (least: UInt32, usual: UInt32, most: UInt32)) -> Binding<Double> {
        let least = Double(sizes.least), ratio = max(1.0001, Double(sizes.most) / Double(sizes.least))
        return Binding(get: { min(1, max(0, log(Double(marking.markSize) / least) / log(ratio))) },
                       set: { marking.resize(UInt32((least * pow(ratio, $0)).rounded())) })
    }
}

/* A colour as a circle, its edge seen on both themes whatever is inside. */
struct ImageSwatch: View {
    let colour: UInt32
    let size: CGFloat
    var body: some View {
        Circle().fill(Color(cgColor: ImageMarks.cgColour(colour)))
            .overlay { Circle().strokeBorder(Alpine.field, lineWidth: 1) }
            .frame(width: size, height: size)
    }
}

/* The offered colours, and any other from the system's picker, as a folder's colour is chosen. */
private struct ImageColours: View {
    let marking: ImageMarking

    var body: some View {
        VStack(alignment: .leading, spacing: Alpine.Space.s3) {
            HStack(spacing: Alpine.Space.s1) {
                ForEach(imageEditPresets(), id: \.name) { preset in
                    let on = marking.colour == preset.colour
                    Button {
                        marking.pick(preset.colour)
                    } label: {
                        ImageSwatch(colour: preset.colour, size: 32)
                            .padding(4)
                            .overlay { Circle().strokeBorder(on ? Alpine.ink : .clear, lineWidth: 2) }
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(preset.name)
                    .accessibilityAddTraits(on ? [.isSelected] : [])
                }
            }
            ColorPicker(ImageWords.customColour, selection: Binding(get: { Color(cgColor: ImageMarks.cgColour(marking.colour)) },
                                                                    set: { marking.recolour(Self.value($0)) }), supportsOpacity: false)
        }
        .padding(Alpine.Space.s4)
        .presentationCompactAdaptation(.popover)
    }

    /* A picked colour in 24 bits of sRGB. */
    static func value(_ colour: Color) -> UInt32 {
        let parts = colour.resolve(in: EnvironmentValues())
        func byte(_ part: Float) -> UInt32 { UInt32((min(max(part, 0), 1) * 255).rounded()) }
        return byte(parts.red) << 16 | byte(parts.green) << 8 | byte(parts.blue)
    }
}
