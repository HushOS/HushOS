import HushOSCore
import HushOSKit
import SwiftUI

/*
 * Convert, then Format or size (docs/file-tools-design.md, feature (e)): the format, the longest
 * side (the original, 1024, 2048 or 4096 pixels, or one typed; never enlarged), and Remove location
 * and camera details, off by default. Converting keeps the sheet open with its progress and Stop,
 * which asks first; a stop, a refusal or a failure leaves nothing in the folder (ImageConvert.make
 * cleans up).
 */
struct ConvertImagesSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var format = ImageFormat.jpeg
    @State private var side = Side.original
    @State private var custom = ""
    @State private var strip = false
    @State private var phase = Phase.choosing
    @State private var work: Task<Void, Never>?
    @State private var askingStop = false
    /* Where the results go, worked out once from the selection: the images' own folder. */
    @State private var folder: Opened?
    @State private var problem: String?

    enum Side: Hashable {
        case original, longest(UInt32), custom
    }

    enum Phase: Equatable {
        case choosing
        case converting(done: Int, total: Int)
        case failed(String)
    }

    let images: [Opened]

    private var longest: UInt32?? {
        switch side {
        case .original: .some(nil)
        case let .longest(value): .some(value)
        case .custom: ImageConvert.parseLongest(custom).map { .some($0) }
        }
    }

    private var busy: Bool {
        if case .converting = phase { return true }
        return false
    }

    private var refused: Bool { ImageConvert.refusesSelection(images) }

    var body: some View {
        NavigationStack {
            Form {
                if refused {
                    Section {
                        Text("Convert at most \(ImageConvert.limits.maxImages) images at a time, each up to 64 MB.")
                            .foregroundStyle(Alpine.danger)
                    }
                } else {
                    Section {
                        Picker("Format", selection: $format) {
                            Text("JPEG").tag(ImageFormat.jpeg)
                            Text("PNG").tag(ImageFormat.png)
                            Text("WebP").tag(ImageFormat.webp)
                        }
                        Picker("Longest side", selection: $side) {
                            Text("Original").tag(Side.original)
                            ForEach(ImageConvert.longestSides, id: \.self) { value in
                                Text("\(value) px").tag(Side.longest(value))
                            }
                            Text("Custom").tag(Side.custom)
                        }
                        if side == .custom {
                            TextField("Pixels", text: $custom)
                                .keyboardType(.numberPad)
                        }
                        Toggle("Remove location and camera details", isOn: $strip).tint(Alpine.primaryFill)
                    } footer: {
                        if side == .custom, !custom.isEmpty, ImageConvert.parseLongest(custom) == nil {
                            Text("Enter a whole number of pixels from 16 to 65,500.").foregroundStyle(Alpine.danger)
                        }
                    }
                    .disabled(busy)
                }
                switch phase {
                case let .converting(done, total):
                    Section {
                        ProgressView(value: Double(done), total: Double(max(total, 1))) {
                            Text("\(done) of \(total) \(total == 1 ? "image" : "images")")
                        }
                    }
                case let .failed(message):
                    Section { Text(message).foregroundStyle(Alpine.danger) }
                case .choosing:
                    if let problem { Section { Text(problem).foregroundStyle(Alpine.danger) } }
                }
            }
            .navigationTitle(images.count == 1 ? "Convert" : "Convert \(images.count) images")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if busy {
                        Button("Stop") { askingStop = true }
                    } else {
                        Button(refused ? "Close" : "Cancel") { dismiss() }
                    }
                }
                if !refused {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Convert") { convert() }
                            .disabled(busy || folder == nil || longest == nil)
                    }
                }
            }
            .confirmationDialog("Stop converting?", isPresented: $askingStop, titleVisibility: .visible) {
                Button("Stop", role: .destructive) { work?.cancel() }
                Button("Keep going", role: .cancel) {}
            } message: {
                Text("What was converted so far is deleted.")
            }
        }
        .interactiveDismissDisabled(busy)
        .task {
            // One folder for all of them, or nothing is converted (search results can mix folders).
            guard ImagesPdf.oneFolder(images) else { problem = ImageConvert.mixedFolders; return }
            do {
                folder = try await store.vault.editTarget(images[0]).folder
            } catch {
                if sessionRefused(error) { dismiss(); return }
                problem = ErrorWords.say(error) ?? toolFailedMessage()
            }
        }
    }

    /* A 401 under the conversion: the app's session check, never a line in the sheet. */
    private func sessionRefused(_ error: Error) -> Bool {
        let refusal: Error? = endsSession(error) ? error : (error as? SaveRunStopped)?.sessionRefusal
        guard let refusal else { return false }
        store.report(refusal)
        return true
    }

    private func convert() {
        guard let folder, let longest else { return }
        let images = images, format = format, strip = strip
        let vault = store.vault
        phase = .converting(done: 0, total: images.count)
        work = Task {
            do {
                let saved = try await ImageConvert.make(vault: vault, images: images, folder: folder, format: format,
                                                        longest: longest, strip: strip) { done, total in
                    Task { @MainActor in phase = .converting(done: done, total: total) }
                }
                await store.refresh(folder: folder.id)
                store.notify(saved.count == 1 ? "Saved “\(saved[0].name)”." : "Saved \(saved.count) images.")
                dismiss()
            } catch {
                if sessionRefused(error) { work = nil; dismiss(); return }
                phase = .failed((error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? toolFailedMessage())
            }
            work = nil
        }
    }
}
