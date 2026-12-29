import Foundation
import HushOSCore
#if canImport(UIKit)
import UIKit
#endif

/* The phone a photo backup runs on. `asked`: the person pressed Back up now. */
public struct ThisPhone: BackupPhone {
    private let battery: PhoneBattery
    private let asked: @Sendable () -> Bool
    private let uses: @Sendable () -> Bool

    @MainActor public init(mobileData: @escaping @Sendable () -> Bool, asked: @escaping @Sendable () -> Bool = { false }) {
        (battery, uses, self.asked) = (.shared, mobileData, asked)
    }
    private init(_ battery: PhoneBattery, _ mobileData: @escaping @Sendable () -> Bool, _ asked: @escaping @Sendable () -> Bool) { (self.battery, uses, self.asked) = (battery, mobileData, asked) }
    /* The same phone for a run of its own, from any thread. */
    public func running(mobileData: @escaping @Sendable () -> Bool, asked: Bool) -> ThisPhone { ThisPhone(battery, mobileData) { asked } }

    /* How the phone is, now and each time its network, battery, charger or Low Power Mode changed, in that order. */
    @MainActor public static func follow(_ tell: @escaping @MainActor (_ now: BackupNow, _ charging: Bool) -> Void) {
        let here = ThisPhone(mobileData: { false })
        let say: @Sendable () -> Void = {
            // As it was then: a connection that went and came back says so twice.
            let now = here.now(), charging = here.charging
            DispatchQueue.main.async { MainActor.assumeIsolated { tell(now, charging) } }
        }
        NetworkWatch.shared.observe { _ in say() }
        PhoneBattery.shared.told = say
        NotificationCenter.default.addObserver(forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: nil) { _ in say() }
        say()
    }

    public func now() -> BackupNow {
        let network = NetworkWatch.shared
        return BackupNow(online: network.online, costly: network.metered, low: battery.now.low || ProcessInfo.processInfo.isLowPowerModeEnabled, asked: asked())
    }
    public var mobileData: Bool { uses() }
    public var charging: Bool { battery.now.charging }
    public var hour: Int { Calendar.current.component(.hour, from: Date()) }
    /* What iOS would make room for where a person asks for it: more than what is free this moment. */
    public var room: UInt64? {
        let folder = try? Unbacked.local.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return folder?.volumeAvailableCapacityForImportantUsage.map { UInt64(max(0, $0)) }
    }
}

/* What of a battery holds a backup up: at a fifth iOS itself speaks of it as low. */
struct BatteryState: Equatable, Sendable {
    var low = false
    var charging = false
    /* `level`: 0 to 1, below 0 where the phone doesn't say. */
    init(level: Float = -1, plugged: Bool = false) { (low, charging) = (!plugged && level >= 0 && level <= 0.2, plugged) }
}

/* Read on the main thread, where iOS says it, and asked for on any. */
@MainActor final class PhoneBattery: Sendable {
    static let shared = PhoneBattery()
    private nonisolated let lock = NSLock()
    private nonisolated(unsafe) var state = BatteryState()
    var told: () -> Void = {}
    nonisolated var now: BatteryState { lock.withLock { state } }

    private init() {
        #if canImport(UIKit)
        UIDevice.current.isBatteryMonitoringEnabled = true
        for name in [UIDevice.batteryLevelDidChangeNotification, UIDevice.batteryStateDidChangeNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.read() } }
        }
        read()
        #endif
    }
    #if canImport(UIKit)
    private func read() {
        let its = UIDevice.current
        let now = BatteryState(level: its.batteryLevel, plugged: its.batteryState == .charging || its.batteryState == .full)
        lock.withLock { state = now }
        told()
    }
    #endif
}
