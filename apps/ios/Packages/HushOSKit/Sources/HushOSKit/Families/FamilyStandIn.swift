import Foundation
import HushOSCore

/*
 * A family's stand-in (docs/groups-design.md 3.7), named by somebody who manages it: a policy on the member list, sent as
 * the sharing setting is (FamilyPolicies.swift). The web's twin is lib/families/stand-in.ts, Android's FamilyStandIn.kt.
 */
public enum StandInChange: Sendable, Equatable {
    /* `replaces`: whom the question said they replace, or nil where nobody was named. */
    case name(String, replaces: String?)
    case stop(String)
}

public enum StandInWords {
    public static let notOffered = "This server doesn’t offer this yet."
    public static let tooMany = "Too many people manage this family."
    static func gone(_ first: String) -> String { "\(first) isn’t in the family any more." }
    static func manages(_ first: String) -> String { "\(first) manages the family now." }
    static func another(_ first: String) -> String { "\(first) was just made the stand-in. Try again." }
}

extension FamilySync {
    public func changeStandIn(_ summary: GroupSummary, _ change: StandInChange, names: [String: String] = [:]) async throws -> RoleEnd {
        try await changePolicies(summary) { try Self.standInPolicies($0, change, names: names) }
    }

    /*
     * What is signed over `view`, the list just synced; nil where there is nothing to. The page this was pressed on may be
     * older, so who is there and who is named are asked of the list alone. `names`: first names by lowercase account id.
     */
    static func standInPolicies(_ view: FamilyView, _ change: StandInChange, names: [String: String]) throws -> [String: String]? {
        let named = view.standIn?.lowercased()
        func first(_ id: String) -> String { names[id] ?? "Someone" }
        switch change {
        case .stop(let who):
            return named == who.lowercased() ? ["standIn": "none"] : nil
        case .name(let who, let replaces):
            let who = who.lowercased()
            if named == who { return nil }
            guard let member = view.members.first(where: { $0.userId.lowercased() == who }) else { throw StageRefused(words: StandInWords.gone(first(who))) }
            if member.roles.contains("members") { throw StageRefused(words: StandInWords.manages(first(who))) }
            // The question spoke of somebody else, or of nobody: this one isn't replaced unasked.
            if let named, named != replaces?.lowercased() { throw StageRefused(words: StandInWords.another(first(named))) }
            return ["standIn": who]
        }
    }

    /* Whether the server takes a list that names a stand-in. One that has never heard of the question doesn't. */
    public func standInsOffered() async throws -> Bool {
        do { return try await api.drive.capabilities().identityV3 == true } catch DriveAPIError.notFound { return false }
    }
}
