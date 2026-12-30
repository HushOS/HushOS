import Foundation

/*
 * Whether the app stayed on screen since something began. Every time the app goes to the background ends a stay, and
 * whatever has to be for the person in front now (the recovery phrase, its kit) takes its stay as it begins and counts
 * only if that stay still `stands`: being in front again at the end says nothing about who is holding the phone.
 * Face ID's prompt and Control Center only make the app inactive, which ends nothing. Android's Foreground.kt is the same.
 */
@MainActor
public final class Foreground {
    /* One time in front, from the app coming on screen to its leaving. None (`nil` inside) when taken while away. */
    public struct Stay: Equatable, Sendable { fileprivate let number: Int? }

    public static let shared = Foreground()

    private var number = 0
    private var inFront = true
    private var leavers: [Leaver] = []

    private struct Leaver { weak var owner: AnyObject?; let left: @MainActor () -> Void }

    public init() {}

    public var stay: Stay { Stay(number: inFront ? number : nil) }

    public func stands(_ stay: Stay) -> Bool { inFront && stay.number == number }

    public func entered() {
        inFront = true
        since = .now
    }

    /* When it last came on screen. */
    public private(set) var since = ContinuousClock.now

    /* The app went to the background: the stay is over before anything that was under way hears of it. */
    public func left() {
        number += 1
        inFront = false
        leavers.removeAll { $0.owner == nil }
        for leaver in leavers { leaver.left() }
    }

    /* `left` runs each time the app leaves, for as long as `owner` lives. It must not hold `owner`. */
    func onLeave(_ owner: AnyObject, _ left: @escaping @MainActor () -> Void) { leavers.append(Leaver(owner: owner, left: left)) }
}
