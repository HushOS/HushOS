import CoreGraphics
import Foundation
import ImageIO
import Testing
@testable import HushOSKit

/*
 * What the viewer draws in the app (a swipe pages across it) and what it leaves to QuickLook. Fails if paging from an
 * image to a PDF draws the image's copy as a PDF (and then sends the PDF to QuickLook as unreadable), if a failure for
 * one file keeps another from being drawn, or if an animated GIF is drawn as its first frame.
 */
@Suite struct ViewerDrawingTests {
    @Test func imagesPdfsAndVideosAreDrawnHereTheRestIsQuickLooks() {
        #expect(ViewerDrawing.kind(name: "belem.jpg", mime: nil) == .image)
        #expect(ViewerDrawing.kind(name: "scan", mime: "application/pdf") == .pdf)
        #expect(ViewerDrawing.kind(name: "Report.PDF", mime: nil) == .pdf)
        #expect(ViewerDrawing.kind(name: "memo.docx", mime: nil) == nil)
        #expect(ViewerDrawing.kind(name: "clip.mov", mime: nil) == .video)
        #expect(ViewerDrawing.kind(name: "memo.m4a", mime: nil) == nil)
    }

    @Test func theCopyOfTheFileBeforeIsNeverDrawnForThisOne() {
        // Paged from photo.jpg (its copy still loaded) to scan.pdf: not drawn until scan.pdf's own copy is.
        #expect(!ViewerDrawing.draws(fetched: "photo-v1", showing: "scan-v1", unreadable: nil))
        #expect(ViewerDrawing.draws(fetched: "scan-v1", showing: "scan-v1", unreadable: nil))
        // A failure is held for that file and version only.
        #expect(!ViewerDrawing.draws(fetched: "scan-v1", showing: "scan-v1", unreadable: "scan-v1"))
        #expect(ViewerDrawing.draws(fetched: "scan-v2", showing: "scan-v2", unreadable: "scan-v1"))
        #expect(ViewerDrawing.draws(fetched: "scan-v1", showing: "scan-v1", unreadable: "photo-v1"))
    }

    private func gif(frames: Int) throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".gif")
        let destination = try #require(CGImageDestinationCreateWithURL(url as CFURL, "com.compuserve.gif" as CFString, frames, nil))
        let context = try #require(CGContext(data: nil, width: 4, height: 4, bitsPerComponent: 8, bytesPerRow: 16,
                                             space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        for frame in 0..<frames {
            context.setFillColor(CGColor(red: frame == 0 ? 1 : 0, green: 0, blue: 1, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: 4, height: 4))
            CGImageDestinationAddImage(destination, try #require(context.makeImage()), nil)
        }
        #expect(CGImageDestinationFinalize(destination))
        return url
    }

    @Test func anAnimatedGifStaysWithQuickLookAStillOneIsDrawnHere() throws {
        let moving = try gif(frames: 3)
        let still = try gif(frames: 1)
        defer { try? FileManager.default.removeItem(at: moving); try? FileManager.default.removeItem(at: still) }
        #expect(ViewerDrawing.animated(at: moving))
        #expect(!ViewerDrawing.animated(at: still))
    }
}

/*
 * A zoomed picture: fitted to the view, centred by insets until it overhangs. Fails if the zoom target is the whole
 * viewport (a letterboxed photo then zooms and pans into its empty bands).
 */
@Suite struct ZoomFitTests {
    @Test func aLandscapePhotoFitsTheWidthAndIsCentredTopAndBottom() {
        let fitted = ZoomFit.fitted(image: CGSize(width: 4000, height: 3000), in: CGSize(width: 402, height: 700))
        #expect(abs(fitted.width - 402) < 0.01)
        #expect(abs(fitted.height - 301.5) < 0.01)
        let (h, v) = ZoomFit.centring(content: fitted, in: CGSize(width: 402, height: 700))
        #expect(h == 0)
        #expect(abs(v - 199.25) < 0.01)
        // At twice the size it overhangs sideways and still sits centred down: no band shows across, part of one down.
        let zoomed = CGSize(width: fitted.width * 2, height: fitted.height * 2)
        let (h2, v2) = ZoomFit.centring(content: zoomed, in: CGSize(width: 402, height: 700))
        #expect(h2 == 0)
        #expect(abs(v2 - 48.5) < 0.01)
    }
}

/* Decodes one at a time, latest first. Fails if every picture paged past is decoded, or the latest one is skipped. */
@Suite struct LatestWinsTests {
    final class Count: @unchecked Sendable {
        private let lock = NSLock()
        private var names: [String] = []
        func add(_ name: String) { lock.withLock { names.append(name) } }
        var all: [String] { lock.withLock { names } }
    }

    @Test func aRequestOvertakenBeforeItsTurnIsSkipped() async {
        let line = LatestWins(label: "test-decodes")
        let ran = Count()
        // Signals, never sleeps: the first holds the line (entered) until the other two have taken their tickets.
        let entered = DispatchSemaphore(value: 0)
        let gate = DispatchSemaphore(value: 0)
        let first = Task { await line.run { entered.signal(); gate.wait(); ran.add("first"); return "first" } }
        // Waited for off the cooperative pool, so a loaded runner can't reorder it.
        await withCheckedContinuation { done in DispatchQueue.global().async { entered.wait(); done.resume() } }
        // The first is running; the second takes its ticket, then the third takes a later one.
        let second = Task { await line.run { ran.add("second"); return "second" } }
        await line.waitUntilAsked(2)
        let third = Task { await line.run { ran.add("third"); return "third" } }
        await line.waitUntilAsked(3)
        gate.signal()
        let results = await [first.value, second.value, third.value]
        #expect(results == ["first", nil, "third"])
        #expect(!ran.all.contains("second"))
        #expect(ran.all.last == "third")
    }
}
