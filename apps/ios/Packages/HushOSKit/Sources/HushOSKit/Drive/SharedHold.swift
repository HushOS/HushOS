import Foundation

/*
 * The share that something on screen was opened through, and when that share has ended. Only the server's list of shares
 * without that share says so: a request that failed leaves the list as it was, and a folder above the item that isn't held
 * here just now (its owner's keys are changing) is no word of anything. An item no listed share held was never its to end.
 * An item can be shared by itself and with a folder above it that isn't known here, so while anything else of that drive is
 * shared, only the server's answer for the item itself ends it.
 */
public struct SharedHold: Equatable, Sendable {
    public private(set) var share: NodeRef?

    /* `share`: what it is open through, as it was opened (Vault.openedThrough); nil for what no share was known to hold. */
    public init(through share: NodeRef? = nil) { self.share = share }

    public enum Standing: Sendable { case shared, unsure, ended }

    /* `item` against `listed`, the shares as the server last listed them. `gone`: whether the server says no share reaches it. */
    public mutating func look(at item: NodeRef, listed: [NodeRef], by vault: Vault, gone: @Sendable () async -> Bool) async -> Standing {
        if let holder = await vault.holders(Set(listed), of: [item])[item] {
            share = holder
            return .shared
        }
        guard let share else { return .unsure }
        if listed.contains(share) { return .unsure }
        guard listed.contains(where: { $0.workspaceId == share.workspaceId }) else { return .ended }
        return await gone() ? .ended : .unsure
    }
}
