import Foundation

/*
 * The uploads that got no answer, each with the time it is asked about again. A pass before that leaves it out and goes on with the
 * others: a slot that came free would else take the same one at once, over and over.
 */
public struct RetryPauses: Sendable {
    public static let pause: TimeInterval = 30
    private var until: [UUID: Date] = [:]

    public init() {}

    public mutating func begin(_ id: UUID, now: Date = Date()) { until[id] = now.addingTimeInterval(Self.pause) }
    /* A clock set back meanwhile never makes it longer. */
    public func holds(_ id: UUID, now: Date = Date()) -> Bool { until[id].map { $0 > now && $0.timeIntervalSince(now) <= Self.pause } ?? false }
    public mutating func end(_ id: UUID) { until[id] = nil }
    public mutating func endAll() { until = [:] }
}
