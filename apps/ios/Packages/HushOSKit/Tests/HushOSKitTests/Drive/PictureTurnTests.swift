import Foundation
import Testing
@testable import HushOSKit

#if os(macOS)
/*
 * One picture at a time, and nobody waits behind one past its time. Each in a process of its own: beside the other tests a second can
 * be ten.
 */
@Suite struct PictureTurnTests {
    /*
     * A save is called off, and its decoder goes on past its time. Fails if a later one waits behind it: nobody was left who would have
     * said that it is late.
     */
    @Test(.timeLimit(.minutes(1))) func nobodyWaitsBehindALateOneWhoseSaveWasCalledOff() async {
        await #expect(processExitsWith: .success) {
            let turn = PictureTurn(), stuck = Stuck(), end = ContinuousClock.now + .milliseconds(500)
            let first = Task { await turn.make(until: end) { await stuck.draw() } }
            await stuck.began()
            first.cancel()
            #expect(await first.value == nil)
            // Well past it: whoever waited was sent away by then, and this one comes after.
            try? await Task.sleep(until: end + .milliseconds(500), clock: .continuous)
            let took = await ContinuousClock().measure { #expect(await turn.make(until: .now + .seconds(20)) { Data() } == nil) }
            #expect(took < .seconds(10), "\(took)")
            stuck.finish()
            // The turn is free again once the decoder is through.
            while await turn.make(until: .now + .seconds(20), { Data() }) == nil {}
        }
    }

    /* Fails if one that came while the picture before it was still in time waits on once that is late. */
    @Test(.timeLimit(.minutes(1))) func whoeverWaitsGoesWhenTheOneBeforeIsLate() async {
        await #expect(processExitsWith: .success) {
            let turn = PictureTurn(), stuck = Stuck(), asked = LockedSteps()
            let first = Task { await turn.make(until: .now + .seconds(1)) { await stuck.draw() } }
            await stuck.began()
            let took = await ContinuousClock().measure { #expect(await turn.make(until: .now + .seconds(20)) { asked.add(1); return Data() } == nil) }
            #expect(took < .seconds(10), "\(took)")
            #expect(await first.value == nil)
            stuck.finish()
            while await turn.make(until: .now + .seconds(20), { Data() }) == nil {}
            #expect(asked.all.isEmpty)
        }
    }

    /* Fails if the deadline of a picture that was through in time sends away those who wait behind a later one. */
    @Test(.timeLimit(.minutes(1))) func onlyThePictureUnderWayCanBeLate() async {
        await #expect(processExitsWith: .success) {
            let turn = PictureTurn(), slow = Stuck(), end = ContinuousClock.now + .seconds(1)
            #expect(await turn.make(until: end) { Data("a".utf8) } != nil)
            let second = Task { await turn.make(until: .now + .seconds(30)) { await slow.draw() } }
            await slow.began()
            let third = Task { await turn.make(until: .now + .seconds(30)) { Data("c".utf8) } }
            try? await Task.sleep(until: end + .milliseconds(500), clock: .continuous)
            slow.finish()
            #expect(await second.value != nil)
            #expect(await third.value == Data("c".utf8))
        }
    }

    /* Its picture was through just as its time ended. Fails if those who wait by then, behind the next one, are sent away for it. */
    @Test(.timeLimit(.minutes(1))) func aCalledOffDeadlineSendsNobodyAway() async throws {
        let turns = Turns(1), held = Stuck()
        let first = Task { try await turns.run { await held.draw() } }
        await held.began()
        let second = Task { try await turns.run { "its turn" } }
        while await turns.waitingCount == 0, !Task.isCancelled { await Task.yield() }
        let deadline = Task {
            while !Task.isCancelled { await Task.yield() }
            await turns.sendAway()
        }
        deadline.cancel()
        await deadline.value
        held.finish()
        _ = try await first.value
        #expect(try await second.value == "its turn")
    }

    /* Fails if a picture is begun when its time is over already: a decoder can't be stopped. */
    @Test func nothingIsBegunPastItsTime() async {
        let turn = PictureTurn(), asked = LockedSteps()
        for _ in 0 ..< 200 { #expect(await turn.make(until: .now - .milliseconds(1)) { asked.add(1); return nil } == nil) }
        // Whoever was before it has gone too.
        #expect(await turn.make(until: .now + .seconds(60)) { Data() } != nil)
        #expect(asked.all.isEmpty)
    }
}

/* A decoder deaf to being called off, as they are, until it is let go. */
private struct Stuck: Sendable {
    private let start = AsyncStream.makeStream(of: Void.self), end = AsyncStream.makeStream(of: Void.self)
    func draw() async -> Data? {
        start.continuation.yield()
        return await Task.detached { [end] in for await _ in end.stream { break }; return Data("late".utf8) }.value
    }
    func began() async { for await _ in start.stream { break } }
    func finish() { end.continuation.yield() }
}
#endif
