import HushOSCore
import HushOSKit
import SwiftUI
import UIKit

/*
 * Photo details, opened from Info's one row (PhotoDetails): read when the screen opens, stopped when it goes, and gone with
 * the session or its family's folder (PhotoHold). The place is text until Open in Maps is pressed; nothing reaches a map before that.
 */
struct PhotoDetailsView: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.openURL) private var openURL
    let item: Opened

    private enum Phase {
        case reading
        case read(PhotoInfo)
        case failed(String)
    }

    @State private var phase = Phase.reading
    @State private var attempt = 0
    @State private var hold: PhotoHold?

    var body: some View {
        Group {
            switch phase {
            case .reading:
                ProgressView().tint(Alpine.primary).frame(maxWidth: .infinity, maxHeight: .infinity).accessibilityLabel("Reading photo details")
            case .failed(let words):
                EmptyStateView(title: words) {
                    Button(EditorWords.tryAgain) { attempt += 1 }.buttonStyle(PrimaryCapsuleStyle())
                }
                .frame(maxHeight: .infinity)
            case .read(let info): details(info)
            }
        }
        .background(Alpine.ground.ignoresSafeArea())
        .navigationTitle(PhotoDetails.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(item.id)-\(item.node.currentVersion?.id ?? "")-\(store.sessionKey.hashValue)-\(attempt)") { await read() }
        .onReceive(NotificationCenter.default.publisher(for: ArchiveSessions.familyClosed)) { note in
            guard let closed = note.userInfo?["archive"] as? UUID, closed == hold?.identity else { return }
            phase = .failed(FamilyWords.openAgain)
        }
        .onDisappear {
            phase = .reading
            hold = nil
        }
    }

    private func read() async {
        phase = .reading
        do {
            let hold = try await PhotoHold(item, vault: store.vault)
            guard !Task.isCancelled else { return }
            self.hold = hold
            let info = try await store.vault.photoInfo(of: item, under: hold)
            guard !Task.isCancelled else { return }
            // Again here, where its notice comes: the folder may have gone as the answer was on its way.
            try hold.stands()
            phase = .read(info)
        } catch {
            guard !Task.isCancelled, !ErrorWords.isCancellation(error) else { return }
            if endsSession(error) { store.report(error) }
            phase = .failed((error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? PhotoDetails.failed)
        }
    }

    @ViewBuilder private func details(_ info: PhotoInfo) -> some View {
        let rows = PhotoDetails.rows(info)
        let empty = PhotoDetails.empty(info, rows: rows)
        List {
            Section {
                // A value too long for its label's line goes under it, and reads from the left.
                ForEach(rows) { row in
                    LabeledContent {
                        Text(row.value).foregroundStyle(Alpine.inkMuted).textSelection(.enabled)
                    } label: {
                        Text(row.label).foregroundStyle(Alpine.ink)
                    }
                    .alpineRow()
                }
                switch info.place {
                case .none: EmptyView()
                case .unread:
                    LabeledContent {
                        Text(PhotoDetails.unreadPlace).foregroundStyle(Alpine.inkMuted)
                    } label: {
                        Text("Location").foregroundStyle(Alpine.ink)
                    }
                    .alpineRow()
                case .at(let latitude, let longitude): place("Location", latitude, longitude, offMap: info.offMap).alpineRow()
                }
                if let to = info.destination { place("Destination", to.latitudeE6, to.longitudeE6, offMap: info.offMap).alpineRow() }
            } footer: {
                if let empty { Text(empty).foregroundStyle(Alpine.inkMuted) }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
    }

    /* `offMap`: the numbers aren't a map's (PhotoInfo), so none is opened at them. */
    private func place(_ label: String, _ latitude: Int32, _ longitude: Int32, offMap: Bool) -> some View {
        let taken = label == "Location"
        let text = photoCoordinates(latitudeE6: latitude, longitudeE6: longitude)
        return HStack(spacing: Alpine.Space.s1) {
            VStack(alignment: .leading, spacing: 2) {
                Text(label).foregroundStyle(Alpine.ink)
                Text(text).foregroundStyle(Alpine.inkMuted).textSelection(.enabled)
            }
            Spacer(minLength: 0)
            Button {
                UIPasteboard.general.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                store.notify(taken ? PhotoDetails.copiedLocation : PhotoDetails.copiedDestination)
            } label: { Image(systemName: "doc.on.doc").frame(width: 44, height: 44) }
                .accessibilityLabel(taken ? PhotoDetails.copyLocation : PhotoDetails.copyDestination)
            if !offMap, let address = PhotoDetails.mapsAddress(latitudeE6: latitude, longitudeE6: longitude) {
                Button { openURL(address) } label: { Image(systemName: "map").frame(width: 44, height: 44) }
                    .accessibilityLabel(taken ? PhotoDetails.openInMaps : PhotoDetails.openDestinationInMaps)
            }
        }
        .buttonStyle(.borderless)
        .padding(.vertical, Alpine.Space.s1)
    }
}
