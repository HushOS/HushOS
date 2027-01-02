import HushOSKit
import SwiftUI

/*
 * Naming a family's stand-in from a member's row (docs/groups-design.md 3.7): asked once, since everybody in the family sees
 * it and they could take over; ending it takes nothing from anybody, so it just goes.
 */
extension DriveStore {
    /* Whether the server takes one, asked each time a manager or the stand-in opens the family's page; no answer leaves what was known. */
    func noteStandIns() async {
        guard let session = beginSession() else { return }
        if let offered = try? await inFamily(session, { try await $0.standInsOffered() }), current(session) { standInsOffered = offered }
    }

    func stopStandIn(_ groupId: String, member: FamilyMemberRef) {
        confirmRole(RoleAsk(groupId: groupId, member: member, kind: .noStandIn))
    }
}

/* What a manager's menu on a member's row says of it. Ending it is offered whatever the server takes now. */
struct StandInItem: View {
    @Environment(DriveStore.self) private var store
    let groupId: String
    let view: FamilyView
    let member: FamilyMember
    let ref: FamilyMemberRef
    /* Who somebody of the family is, by account id; nil while nobody has said. */
    let who: (String) -> FamilyMemberRef?

    var body: some View {
        if view.unknownPolicies {
            EmptyView()
        } else if view.standIn?.lowercased() == member.userId.lowercased() {
            Button("Remove as stand-in", systemImage: "person.crop.circle.badge.minus") { store.stopStandIn(groupId, member: ref) }
        } else if store.standInsOffered, !member.roles.contains("members") {
            let replaces = view.standIn.flatMap(who)
            // A list newer than the names read: the question can't say yet whom it replaces.
            if view.standIn == nil || replaces != nil {
                Button("Make them the stand-in", systemImage: "person.crop.circle.badge.clock") {
                    store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .standIn, replaces: replaces))
                }
            }
        }
    }
}
