import HushOSKit
import SwiftUI

/*
 * Naming a family's stand-in from a member's row (docs/groups-design.md 3.7): asked once, since everybody in the family sees
 * it and they could take over; ending it takes nothing from anybody, so it just goes.
 */
extension DriveStore {
    /* Whether the server takes one, asked as a manager opens the family's page; without an answer it isn't offered. */
    func noteStandIns() async {
        guard !standInsOffered, let session = beginSession() else { return }
        let offered = (try? await inFamily(session, { try await $0.standInsOffered() })) ?? nil
        if current(session) { standInsOffered = offered == true }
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
    /* Who somebody of the family is, by account id. */
    let who: (String) -> FamilyMemberRef

    var body: some View {
        if view.unknownPolicies {
            EmptyView()
        } else if view.standIn?.lowercased() == member.userId.lowercased() {
            Button("Stop being the stand-in", systemImage: "person.crop.circle.badge.minus") { store.stopStandIn(groupId, member: ref) }
        } else if store.standInsOffered, !member.roles.contains("members") {
            Button("Make them the stand-in", systemImage: "person.crop.circle.badge.clock") {
                store.askRole(RoleAsk(groupId: groupId, member: ref, kind: .standIn, replaces: view.standIn.map(who)))
            }
        }
    }
}
