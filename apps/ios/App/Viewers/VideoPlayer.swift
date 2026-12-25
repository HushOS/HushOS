import AVKit
import HushOSKit
import SwiftUI

/*
 * A video, played in the viewer's page by AVPlayer with controls of our own: QuickLook and Apple's own player both hide
 * theirs until the picture is tapped. It opens on its first frame and never starts by itself.
 */
@MainActor @Observable
final class VideoPlaying {
    let url: URL
    let player = AVPlayer()
    private(set) var controls = VideoControls()
    /* Where it stands, in seconds. */
    private(set) var at: Double = 0
    private(set) var length: Double = 0
    private(set) var size: CGSize = .zero
    /* This iPhone can't play it. */
    private(set) var failed = false
    /* It plays on another screen (AirPlay), and there is one to play on. */
    private(set) var elsewhere = false
    private(set) var screens = false
    var muted = false { didSet { player.isMuted = muted } }
    var speed: Float = 1 {
        didSet {
            player.defaultRate = speed
            if controls.playing { player.rate = speed }
        }
    }

    /* Whether something is open over the page. */
    @ObservationIgnored var covered: () -> Bool = { false }
    @ObservationIgnored private var watches: [NSKeyValueObservation] = []
    @ObservationIgnored private var ticks: Any?
    @ObservationIgnored private var routes: NSObjectProtocol?
    @ObservationIgnored private let router = AVRouteDetector()
    @ObservationIgnored private var played = false
    @ObservationIgnored private var stopped = false
    /* What the finger on the scrubber asks for: one seek at a time, always on to the latest place. */
    @ObservationIgnored private var wanted: Double?
    @ObservationIgnored private var seeking = false
    /* It played when the finger came: it goes on once the finger is gone. */
    private var goesOn = false
    var goes: Bool { controls.playing || goesOn }

    init(url: URL) { self.url = url }

    func load() async {
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .video).first,
              let (natural, turned) = try? await track.load(.naturalSize, .preferredTransform),
              let (length, playable) = try? await asset.load(.duration, .isPlayable), playable, length.isNumeric else { return failed = !Task.isCancelled }
        guard !stopped else { return }
        let box = CGRect(origin: .zero, size: natural).applying(turned)
        (size, self.length) = (box.size, length.seconds)
        player.audiovisualBackgroundPlaybackPolicy = .pauses
        let item = AVPlayerItem(asset: asset)
        watches = [
            player.observe(\.timeControlStatus) { [weak self] _, _ in Task { @MainActor in self?.turned() } },
            player.observe(\.isExternalPlaybackActive) { [weak self] _, _ in Task { @MainActor in self.map { $0.elsewhere = $0.player.isExternalPlaybackActive } } },
            item.observe(\.status) { [weak self] item, _ in if item.status == .failed { Task { @MainActor in self?.failed = true } } },
        ]
        ticks = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 20), queue: .main) { [weak self] time in
            MainActor.assumeIsolated { self?.passed(time.seconds) }
        }
        routes = NotificationCenter.default.addObserver(forName: .AVRouteDetectorMultipleRoutesDetectedDidChange, object: router, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self.map { $0.screens = $0.router.multipleRoutesDetected } }
        }
        router.isRouteDetectionEnabled = true
        player.replaceCurrentItem(with: item)
    }

    /* The page was left, or what it showed is gone: no sound after it, and other apps' sound may come back. */
    func stop() {
        guard !stopped else { return }
        stopped = true
        player.pause()
        ticks.map(player.removeTimeObserver)
        routes.map(NotificationCenter.default.removeObserver)
        (ticks, routes, watches) = (nil, nil, [])
        router.isRouteDetectionEnabled = false
        player.replaceCurrentItem(with: nil)
        if played { Task.detached { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) } }
    }

    // MARK: Its buttons

    func turn() { if controls.playing { player.pause() } else { play() } }

    private func play() {
        guard !stopped, length > 0 else { return }
        // Heard with the ring switch on silent too; other apps' sound stops only now.
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
        played = true
        if atEnd { seek(to: 0) }
        player.play()
    }

    /* 10 seconds back or on. */
    func skip(_ seconds: Double) {
        seek(to: at + seconds)
        change { $0.touched() }
    }

    func scrub(_ to: Double) { seek(to: to) }

    func scrubs(_ held: Bool) {
        if held {
            goesOn = controls.playing
            change { $0.hold(true) }
            player.pause()
        } else {
            if goesOn, !atEnd { play() }
            goesOn = false
            change { $0.hold(false) }
        }
    }

    /* Waits as long as they stand untouched, and on while a menu or a sheet is open over the page. */
    func rest() async {
        guard let wait = controls.wait else { return }
        repeat { try? await Task.sleep(for: VideoControls.rests) } while !Task.isCancelled && covered()
        if !Task.isCancelled { change { $0.rested(wait) } }
    }

    func change(_ how: (inout VideoControls) -> Void) {
        var next = controls
        how(&next)
        guard next != controls else { return }
        if next.shown == controls.shown, next.playing == controls.playing { controls = next } else { withAnimation(.easeInOut(duration: 0.25)) { controls = next } }
    }

    // MARK: Where it stands

    private var atEnd: Bool { at >= length - 0.05 }

    private func seek(to place: Double) {
        at = min(length, max(0, place))
        wanted = at
        chase()
    }

    private func chase() {
        guard !seeking, let next = wanted else { return }
        (wanted, seeking) = (nil, true)
        player.seek(to: CMTime(seconds: next, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor in
                self?.seeking = false
                self?.chase()
            }
        }
    }

    private func passed(_ seconds: Double) {
        guard !controls.held, !seeking, wanted == nil, seconds.isFinite else { return }
        at = min(length, max(0, seconds))
    }

    private func turned() {
        guard !stopped else { return }
        let playing = player.timeControlStatus != .paused
        if !playing { passed(player.currentTime().seconds) }
        change { $0.plays(playing) }
    }
}

/* The picture itself, under the page and as large as the screen, so that nothing moves it but its controls coming and going. */
struct VideoPicture: UIViewRepresentable {
    let video: VideoPlaying
    /* Where a picture is shown between the header and the row, on the window. */
    let standing: CGRect
    var drawn: () -> Void
    @Environment(\.accessibilityReduceMotion) private var still

    func makeUIView(context _: Context) -> VideoPictureView { VideoPictureView() }

    func updateUIView(_ view: VideoPictureView, context: Context) {
        view.drawn = drawn
        video.covered = { [weak view] in view?.covered ?? false }
        view.take(video.player, size: video.size, standing: standing, shown: video.controls.shown, with: still ? nil : context.transaction.animation)
    }
}

final class VideoPictureView: UIView {
    private final class Layer: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var video: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    private let picture = Layer()
    private var ready: NSKeyValueObservation?
    private var size: CGSize = .zero
    private var shown = true
    /* Where the controls left it room, and on a screen of which size: turned since, it doesn't count. */
    private var stood: (at: CGRect, on: CGSize)?
    var drawn: () -> Void = {}

    init() {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        addSubview(picture)
        ready = picture.video.observe(\.isReadyForDisplay) { [weak self] layer, _ in
            if layer.isReadyForDisplay { Task { @MainActor in self?.drawn() } }
        }
    }

    @available(*, unavailable) required init?(coder _: NSCoder) { fatalError() }

    func take(_ player: AVPlayer, size: CGSize, standing: CGRect, shown: Bool, with animation: Animation?) {
        if picture.video.player !== player { picture.video.player = player }
        (self.size, self.shown) = (size, shown)
        if shown, bounds.width > 0 { stood = (standing, bounds.size) }
        if let animation, picture.frame.width > 0 { UIView.animate(animation) { self.place() } } else { place() }
    }

    /* A menu is presented over the page too. */
    var covered: Bool {
        var next: UIResponder? = self
        while let at = next, !(at is UIViewController) { next = at.next }
        return (next as? UIViewController)?.presentedViewController != nil
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        place()
    }

    private func place() {
        guard size.width > 0, bounds.width > 0 else { return }
        let standing = stood.flatMap { $0.on == bounds.size ? convert($0.at, from: nil) : nil } ?? bounds
        let to = VideoPlace.rect(video: size, standing: standing, screen: bounds, shown: shown)
        if picture.frame != to { picture.frame = to }
    }
}

/* Over the picture: a tap puts the controls away or brings them back, two at a side go 10 seconds, and the large button starts it. */
struct VideoStage: View {
    let video: VideoPlaying
    let name: String
    let drawn: Bool
    @State private var width: CGFloat = 1
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switches

    var body: some View {
        ZStack {
            Color.clear.contentShape(Rectangle())
                .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = max(1, $0) }
                .gesture(SpatialTapGesture(count: 2).onEnded { tap in
                    if tap.location.x < width / 3 { video.skip(-10) } else if tap.location.x > width * 2 / 3 { video.skip(10) }
                }.exclusively(before: TapGesture().onEnded { video.change { $0.tapped() } }))
                .accessibilityElement().accessibilityLabel(name)
            if video.elsewhere {
                Label("Playing with AirPlay", systemImage: "airplay.video").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted)
                    .offset(y: 72).allowsHitTesting(false)
            }
            if drawn, !video.controls.playing, !video.controls.held {
                Button { video.turn() } label: {
                    Image(systemName: "play.fill").font(.system(size: 32)).foregroundStyle(Alpine.ink).offset(x: 2)
                        .frame(width: 80, height: 80).contentShape(Circle()).glassEffect(.regular.interactive(), in: .circle)
                }
                .buttonStyle(.plain).accessibilityLabel("Play").transition(.opacity)
            }
        }
        .onChange(of: voiceOver || switches, initial: true) { _, stay in video.change { $0.stay = stay } }
        .task(id: video.controls.wait) { await video.rest() }
    }
}

/* Under the picture: play or pause, the time gone, the scrubber, the time left, the sound, and the rest in a menu. */
struct VideoBar: View {
    static let height: CGFloat = 52
    @Bindable var video: VideoPlaying
    @Environment(\.dynamicTypeSize) private var type
    static let speeds: [Float] = [0.5, 0.75, 1, 1.25, 1.5, 2]

    var body: some View {
        VStack(spacing: 0) {
            // Larger text has the scrubber on a line of its own.
            if type.isAccessibilitySize { scrubber.padding(.horizontal, Alpine.Space.s3) }
            HStack(spacing: 0) {
                button(video.goes ? "pause.fill" : "play.fill", video.goes ? "Pause" : "Play") { video.turn() }
                time(video.at)
                if type.isAccessibilitySize { Spacer(minLength: 0) } else { scrubber.padding(.horizontal, Alpine.Space.s2) }
                time(video.length - video.at, left: true)
                button(video.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", video.muted ? "Sound on" : "Sound off") {
                    video.muted.toggle()
                    video.change { $0.touched() }
                }
                if video.screens { AirPlayButton().frame(width: 40, height: 44).accessibilityLabel("AirPlay") }
                more
            }
        }
        .frame(minHeight: Self.height)
        .padding(.horizontal, Alpine.Space.s2)
    }

    private var scrubber: some View {
        Slider(value: Binding { video.at } set: { video.scrub($0) }, in: 0 ... max(video.length, 0.1)) { video.scrubs($0) }
            .tint(Alpine.primary)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Position")
            .accessibilityValue("\(spoken(video.at)) of \(spoken(video.length))")
            .accessibilityAdjustableAction { way in
                // A tenth of a short one.
                let step = max(1, min(10, video.length / 10))
                video.skip(way == .increment ? step : -step)
            }
    }

    private var more: some View {
        Menu {
            Button("10 seconds back", systemImage: "gobackward.10") { video.skip(-10) }
            Button("10 seconds on", systemImage: "goforward.10") { video.skip(10) }
            Picker("Speed", systemImage: "gauge.with.dots.needle.50percent", selection: $video.speed) {
                ForEach(Self.speeds, id: \.self) { Text("\($0.formatted())×") }
            }
            .pickerStyle(.menu)
        } label: { symbol("ellipsis") }
            .accessibilityLabel("More for this video")
    }

    private func button(_ name: String, _ label: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { symbol(name) }.accessibilityLabel(label)
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name).font(.system(size: 18, weight: .medium)).foregroundStyle(Alpine.ink).frame(width: 44, height: 44).contentShape(Rectangle())
    }

    private func time(_ seconds: Double, left: Bool = false) -> some View {
        let whole = Duration.seconds(Int(left ? seconds.rounded(.up) : seconds))
        return Text((left ? "−" : "") + whole.formatted(.time(pattern: video.length >= 3600 ? .hourMinuteSecond : .minuteSecond)))
            .font(Theme.Text.footnote.monospacedDigit()).foregroundStyle(Alpine.inkMuted).lineLimit(1).fixedSize()
            .accessibilityHidden(true)
    }

    private func spoken(_ seconds: Double) -> String {
        Duration.seconds(Int(seconds)).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))
    }
}

private struct AirPlayButton: UIViewRepresentable {
    func makeUIView(context _: Context) -> AVRoutePickerView {
        let view = AVRoutePickerView()
        view.prioritizesVideoDevices = true
        view.tintColor = UIColor(Alpine.ink)
        view.activeTintColor = UIColor(Alpine.primary)
        return view
    }

    func updateUIView(_: AVRoutePickerView, context _: Context) {}
}
