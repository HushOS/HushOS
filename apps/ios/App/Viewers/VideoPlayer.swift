import AVKit
import HushOSKit
import SwiftUI
import UniformTypeIdentifiers

/*
 * A video, played in the viewer's page by AVPlayer with controls of our own: QuickLook and Apple's own player both hide
 * theirs until the picture is tapped. It opens on its first frame and never starts by itself.
 */
@MainActor @Observable
final class VideoPlaying {
    let url: URL
    private let mime: String?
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
            change { $0.touched() }
        }
    }

    /* Whether something is open over the page. */
    @ObservationIgnored var covered: () -> Bool = { false }
    /* Two taps in the middle of the picture, there on the window. */
    @ObservationIgnored var zoom: (CGPoint) -> Void = { _ in }
    @ObservationIgnored private var watches: [NSKeyValueObservation] = []
    @ObservationIgnored private var ticks: Any?
    @ObservationIgnored private var routes: NSObjectProtocol?
    @ObservationIgnored private let router = AVRouteDetector()
    @ObservationIgnored private var played = false
    @ObservationIgnored private(set) var stopped = false
    /* What the finger on the scrubber asks for: one seek at a time, always on to the latest place. */
    @ObservationIgnored private var wanted: Double?
    @ObservationIgnored private var seeking = false
    /* It played when the finger came: it goes on once the finger is gone. */
    private var goesOn = false
    var goes: Bool { controls.playing || goesOn }

    /* `at`: where it was left. `before`: the one it had until then, whose sound and speed it keeps. */
    init(url: URL, mime: String?, at: Double, as before: VideoPlaying?) {
        (self.url, self.mime, self.at) = (url, mime, at)
        guard let before, before.url == url else { return }
        (muted, speed) = (before.muted, before.speed)
        (player.isMuted, player.defaultRate) = (muted, speed)
    }

    func load() async {
        // One whose name doesn't say it is a video, by its recorded type.
        let named = UTType(filenameExtension: url.pathExtension).map { $0.conforms(to: .movie) || $0.conforms(to: .video) } == true
        let asset = AVURLAsset(url: url, options: named ? nil : mime.map { [AVURLAssetOverrideMIMETypeKey: $0] })
        guard let track = await picture(of: asset),
              let (natural, turned) = try? await track.load(.naturalSize, .preferredTransform),
              let (length, playable) = try? await asset.load(.duration, .isPlayable), playable, length.isNumeric else {
            // One that was left has nothing more to say.
            if !stopped { failed = !Task.isCancelled }
            return
        }
        guard !stopped else { return }
        let box = CGRect(origin: .zero, size: natural).applying(turned)
        (size, self.length) = (box.size, length.seconds)
        player.audiovisualBackgroundPlaybackPolicy = .pauses
        let item = AVPlayerItem(asset: asset)
        watches = [
            player.observe(\.timeControlStatus) { [weak self] _, _ in Task { @MainActor in self?.turned() } },
            player.observe(\.isExternalPlaybackActive) { [weak self] _, _ in Task { @MainActor in self.map { $0.elsewhere = $0.player.isExternalPlaybackActive } } },
            item.observe(\.status) { [weak self] item, _ in if item.status == .failed { Task { @MainActor in self.map { $0.failed = !$0.stopped } } } },
        ]
        ticks = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 20), queue: .main) { [weak self] time in
            MainActor.assumeIsolated { self?.passed(time.seconds) }
        }
        routes = NotificationCenter.default.addObserver(forName: .AVRouteDetectorMultipleRoutesDetectedDidChange, object: router, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self.map { $0.screens = $0.router.multipleRoutesDetected } }
        }
        router.isRouteDetectionEnabled = true
        player.replaceCurrentItem(with: item)
        if at > 0 { seek(to: at) }
    }

    /* One switched off in the file never shows a picture. */
    private func picture(of asset: AVURLAsset) async -> AVAssetTrack? {
        for track in await (try? asset.loadTracks(withMediaType: .video)) ?? [] where await (try? track.load(.isEnabled)) == true { return track }
        return nil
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
    /* Whether it is larger than its place now. */
    var zoomed: (Bool) -> Void
    var drawn: () -> Void
    @Environment(\.accessibilityReduceMotion) private var still

    func makeUIView(context _: Context) -> VideoPictureView { VideoPictureView() }

    func updateUIView(_ view: VideoPictureView, context: Context) {
        (view.drawn, view.zoomed) = (drawn, zoomed)
        video.covered = { [weak view] in view?.covered ?? false }
        view.touched = { [weak video] fingers in video?.change { $0.pictured(fingers) } }
        video.zoom = { [weak view] at in view?.zoom(at) }
        view.take(video.player, size: video.size, standing: standing, shown: video.controls.shown, with: still ? nil : context.transaction.animation)
    }
}

/*
 * The picture zooms as a photo does (ZoomingImage), in a scroll view of its own. That lies under the page, where no finger
 * gets to it, so its pinch and its pan are put on the page's view.
 */
final class VideoPictureView: UIView, UIScrollViewDelegate {
    private final class Layer: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var video: AVPlayerLayer { layer as! AVPlayerLayer }
    }

    private final class Zooming: UIScrollView {
        /* Not under a finger on the bar or the row. */
        var within: CGRect = .zero
        override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            within.contains(recognizer.location(in: superview)) && super.gestureRecognizerShouldBegin(recognizer)
        }
    }

    /* As large as the picture may be now. What scrolls is as large as the screen always, so that nothing moves it but a finger. */
    private let edges = UIView()
    private let scroll = Zooming()
    private let picture = Layer()
    private var ready: NSKeyValueObservation?
    private var size: CGSize = .zero
    private var shown = true
    /* Where the controls left it room, and on a screen of which size: turned since, it doesn't count. */
    private var stood: (at: CGRect, on: CGSize)?
    private var placed = false
    /* As the fingers left it. */
    private var zoom: VideoZoom?
    private var isLarger = false
    var drawn: () -> Void = {}
    var zoomed: (Bool) -> Void = { _ in }
    /* Fingers came to it (true), or left. */
    var touched: (Bool) -> Void = { _ in }

    init() {
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        scroll.delegate = self
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        // There is a pinch only while there is somewhere to zoom to.
        scroll.maximumZoomScale = VideoPlace.most
        scroll.panGestureRecognizer.isEnabled = false
        scroll.addSubview(picture)
        edges.clipsToBounds = true
        edges.addSubview(scroll)
        addSubview(edges)
        ready = picture.video.observe(\.isReadyForDisplay) { [weak self] layer, _ in
            if layer.isReadyForDisplay { Task { @MainActor in self?.drawn() } }
        }
    }

    @available(*, unavailable) required init?(coder _: NSCoder) { fatalError() }

    func take(_ player: AVPlayer, size: CGSize, standing: CGRect, shown: Bool, with animation: Animation?) {
        if picture.video.player !== player {
            picture.video.player = player
            self.size = .zero
        }
        if self.size != size, size.width > 0 {
            // At a size of its own, which only the zoom changes: the controls coming or going doesn't.
            let fitted = ZoomFit.fitted(image: size, in: CGSize(width: 1000, height: 1000))
            (scroll.minimumZoomScale, scroll.zoomScale, placed, zoom) = (1, 1, false, nil)
            picture.frame = CGRect(origin: .zero, size: fitted)
            scroll.contentSize = fitted
        }
        (self.size, self.shown) = (size, shown)
        if shown, bounds.width > 0 { stood = (standing, bounds.size) }
        if let animation, placed { UIView.animate(animation) { self.place() } } else { place() }
    }

    private var page: UIViewController? {
        var next: UIResponder? = self
        while let at = next, !(at is UIViewController) { next = at.next }
        return next as? UIViewController
    }

    /* A menu is presented over the page too. */
    var covered: Bool { page?.presentedViewController != nil }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        for touch in [scroll.panGestureRecognizer, scroll.pinchGestureRecognizer].compactMap(\.self) {
            if window != nil, let page = page?.view { page.addGestureRecognizer(touch) } else { touch.view?.removeGestureRecognizer(touch) }
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        place()
    }

    private var larger: Bool { scroll.zoomScale > scroll.minimumZoomScale * 1.01 }

    private var standing: CGRect { stood.flatMap { $0.on == bounds.size ? convert($0.at, from: nil) : nil } ?? bounds }

    private func room() -> VideoPlace.Room { VideoPlace.room(picture.frame.size, standing: standing, screen: bounds, shown: shown) }

    private func place() {
        // Not under the fingers: once they are gone.
        guard size.width > 0, bounds.width > 0, !scroll.isTracking, !scroll.isZooming, !scroll.isDecelerating, !scroll.isZoomBouncing else { return }
        let least = VideoPlace.rect(video: size, standing: standing, screen: bounds, shown: shown)
        guard least.width > 0 else { return }
        let to = zoom.map { VideoPlace.rect($0, video: size, standing: standing, screen: bounds, shown: shown) } ?? least
        (scroll.minimumZoomScale, scroll.maximumZoomScale) = (least.width / picture.bounds.width, least.width / picture.bounds.width * VideoPlace.most)
        let scale = to.width / picture.bounds.width
        if abs(scroll.zoomScale - scale) > 0.0001 { scroll.zoomScale = scale }
        placed = true
        let now = room()
        edges.frame = now.within
        scroll.frame = CGRect(origin: CGPoint(x: -now.within.minX, y: -now.within.minY), size: bounds.size)
        inset(now)
        scroll.contentOffset = CGPoint(x: -to.minX, y: -to.minY)
        tell()
    }

    private func inset(_ room: VideoPlace.Room) {
        scroll.within = CGRect(origin: .zero, size: room.within.size)
        let insets = UIEdgeInsets(top: room.within.minY + room.top, left: room.within.minX + room.left,
                                  bottom: bounds.maxY - room.within.maxY + room.bottom, right: bounds.maxX - room.within.maxX + room.right)
        if scroll.contentInset != insets { scroll.contentInset = insets }
    }

    private func tell() {
        scroll.panGestureRecognizer.isEnabled = larger
        guard larger != isLarger else { return }
        isLarger = larger
        let now = isLarger
        // The page may be being drawn.
        DispatchQueue.main.async { self.zoomed(now) }
    }

    /* Two taps in the middle, `at` on the window: in to there, or back. */
    func zoom(_ at: CGPoint) {
        guard !larger else { return scroll.setZoomScale(scroll.minimumZoomScale, animated: true) }
        let to = picture.convert(at, from: nil)
        let scale = scroll.minimumZoomScale * 2.5
        // To the middle of where it is shown.
        let part = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        scroll.zoom(to: CGRect(x: to.x - edges.frame.midX / scale, y: to.y - edges.frame.midY / scale, width: part.width, height: part.height), animated: true)
    }

    func viewForZooming(in _: UIScrollView) -> UIView? { picture }

    func scrollViewDidZoom(_: UIScrollView) {
        guard placed else { return }
        inset(room())
        if scroll.isZooming || scroll.isZoomBouncing { tell() }
    }

    func scrollViewWillBeginZooming(_: UIScrollView, with _: UIView?) { fingers() }
    func scrollViewWillBeginDragging(_: UIScrollView) { fingers() }
    func scrollViewDidEndZooming(_: UIScrollView, with _: UIView?, atScale _: CGFloat) { rested() }
    func scrollViewDidEndDragging(_: UIScrollView, willDecelerate goesOn: Bool) { if goesOn { fingers() } else { rested() } }
    func scrollViewDidEndDecelerating(_: UIScrollView) { rested() }

    private func fingers() {
        touched([scroll.panGestureRecognizer, scroll.pinchGestureRecognizer].contains { $0?.state == .began || $0?.state == .changed })
    }

    /* It stays as they left it; and what came or went meanwhile. */
    private func rested() {
        fingers()
        zoom = larger ? VideoZoom(at: CGRect(origin: CGPoint(x: -scroll.contentOffset.x, y: -scroll.contentOffset.y), size: picture.frame.size),
                                  on: bounds.size, times: scroll.zoomScale / scroll.minimumZoomScale) : nil
        DispatchQueue.main.async { UIView.animate(withDuration: 0.25) { self.place() } }
    }
}

/* Over the picture: a tap puts the controls away or brings them back, two at a side go 10 seconds, two in the middle zoom, and the large button starts it. */
struct VideoStage: View {
    let video: VideoPlaying
    let name: String
    let drawn: Bool
    @State private var place: CGRect = .zero
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switches

    var body: some View {
        ZStack {
            Color.clear.contentShape(Rectangle())
                .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { place = $0 }
                .gesture(SpatialTapGesture(count: 2, coordinateSpace: .global).onEnded { tap in
                    let x = tap.location.x - place.minX
                    if x < place.width / 3 { video.skip(-10) } else if x > place.width * 2 / 3 { video.skip(10) } else { video.zoom(tap.location) }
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
    static let speeds: [Float] = [0.5, 0.75, 1, 1.25, 1.5, 2]

    var body: some View {
        // Larger text and long videos have the scrubber on a line of its own, and then the times.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 0) {
                play
                time(video.at)
                scrubber.padding(.horizontal, Alpine.Space.s2)
                time(video.length - video.at, left: true)
                rest
            }
            VStack(spacing: 0) {
                scrubber.padding(.horizontal, Alpine.Space.s3)
                HStack(spacing: 0) {
                    play
                    time(video.at)
                    Spacer(minLength: Alpine.Space.s2)
                    time(video.length - video.at, left: true)
                    rest
                }
            }
            VStack(spacing: 0) {
                scrubber.padding(.horizontal, Alpine.Space.s3)
                HStack(spacing: 0) {
                    time(video.at)
                    Spacer(minLength: Alpine.Space.s2)
                    time(video.length - video.at, left: true)
                }
                .padding(.horizontal, Alpine.Space.s3)
                HStack(spacing: 0) {
                    play
                    Spacer(minLength: 0)
                    rest
                }
            }
        }
        .frame(minHeight: Self.height)
        .padding(.horizontal, Alpine.Space.s2)
    }

    private var play: some View { button(video.goes ? "pause.fill" : "play.fill", video.goes ? "Pause" : "Play") { video.turn() } }

    @ViewBuilder private var rest: some View {
        button(video.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", video.muted ? "Sound on" : "Sound off") {
            video.muted.toggle()
            video.change { $0.touched() }
        }
        if video.screens { AirPlayButton().frame(width: 40, height: 44).accessibilityLabel("AirPlay") }
        more
    }

    private var scrubber: some View {
        Slider(value: Binding { video.at } set: { video.scrub($0) }, in: 0 ... max(video.length, 0.1)) { video.scrubs($0) }
            .tint(Alpine.primary)
            .frame(minWidth: 96, idealWidth: 96, maxWidth: .infinity)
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

    /* As wide as the longest it comes to, or the bar would move as it plays. */
    private func time(_ seconds: Double, left: Bool = false) -> some View {
        func words(_ seconds: Double) -> String {
            (left ? "−" : "") + Duration.seconds(Int(left ? seconds.rounded(.up) : seconds)).formatted(.time(pattern: video.length >= 3600 ? .hourMinuteSecond : .minuteSecond))
        }
        return Text(words(video.length)).hidden().overlay(alignment: left ? .trailing : .leading) { Text(words(seconds)).fixedSize() }
            .font(Theme.Text.footnote.monospacedDigit()).foregroundStyle(Alpine.inkMuted).lineLimit(1).fixedSize()
            .accessibilityHidden(true)
    }

    private func spoken(_ seconds: Double) -> String {
        Duration.seconds(Int(seconds)).formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))
    }
}

/* What goes while a video plays alone on the screen. A tap where it was brings it back. */
struct WithVideo: ViewModifier {
    let shown: Bool
    let tapped: () -> Void

    func body(content: Self.Content) -> some View {
        content.opacity(shown ? 1 : 0).allowsHitTesting(shown)
            .background { if !shown { Color.clear.contentShape(Rectangle()).onTapGesture(perform: tapped) } }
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
