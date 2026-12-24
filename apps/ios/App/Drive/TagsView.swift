import HushOSKit
import SwiftUI

/* A tag with the place whose list it is in: the same name in two places is two tags. */
private struct PlacedTag: Identifiable, Hashable {
    let place: DriveStore.TagPlace
    let tag: Tag
    let count: Int
    var id: String { "\(place.id)/\(tag.id)" }

    var items: String { count == 1 ? "1 item" : "\(count) items" }
    /* Read aloud when tags of several places are listed together, where one name may be there twice. */
    var spoken: String { "\(tag.name), \(place.title)" }
}

/* What is asked about one tag: a colour of its own, or whether it goes. */
private enum TagAsk: Identifiable {
    case colour(PlacedTag), remove(PlacedTag)
    var id: String {
        switch self {
        case .colour(let placed): return "colour-\(placed.id)"
        case .remove(let placed): return "remove-\(placed.id)"
        }
    }
    var removing: PlacedTag? { if case .remove(let placed) = self { placed } else { nil } }
}

/*
 * Tags: every tag this phone can open in one list, My files' and then each family folder's, each saying where it is used
 * once there is more than one place, with a filter for whose. A tap shows what a tag is on; its menu (and a swipe)
 * renames, recolours and removes it, where this phone may write and once that place's list was read. `browse` is off over
 * an item's own sheet, where a tap would lead away from it.
 */
struct TagsView: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    var browse = true
    @State private var whose = Whose.all
    @State private var creating = false
    @State private var asked: TagAsk?
    /* The places whose list couldn't be read, by id. */
    @State private var failed: Set<String> = []
    @State private var loaded = false

    enum Whose: Hashable { case all, mine, family }

    private var shown: [DriveStore.TagPlace] {
        store.tagPlaces.filter { whose == .all || (whose == .mine) == ($0.workspace == nil) }
    }

    private func tags(in place: DriveStore.TagPlace) -> [PlacedTag] {
        let list = store.registry(in: place.workspace)
        return list.tags.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            .map { PlacedTag(place: place, tag: $0, count: list.nodes(with: $0.id).count) }
    }

    var body: some View {
        let places = store.tagPlaces
        let several = places.count > 1
        let rows = shown.flatMap(tags)
        // Offline with this phone's copy listed, the line above says it: only the changes wait.
        let broken = shown.filter { failed.contains($0.id) && !(store.offline && $0.workspace == nil && !store.tags.tags.isEmpty) }
        List {
            if store.offline || several {
                BareSection {
                    VStack(alignment: .leading, spacing: Alpine.Space.s3) {
                        if store.offline { OfflineCapsule() }
                        if several {
                            Picker("Whose tags", selection: $whose) {
                                Text("All").tag(Whose.all)
                                Text("My files").tag(Whose.mine)
                                Text(store.trashFamily?.name ?? "Family").tag(Whose.family)
                            }
                            .pickerStyle(.segmented)
                        }
                    }
                }
            }
            if !broken.isEmpty {
                Section {
                    ForEach(broken) { place in
                        HStack {
                            Text(place.workspace == nil ? "Your tags couldn’t be opened" : "The tags in \(place.title) couldn’t be opened").foregroundStyle(Alpine.ink)
                            Spacer(minLength: Alpine.Space.s2)
                            Button("Try again") { Task { await load() } }.foregroundStyle(Alpine.primary)
                        }
                        .alpineRow()
                    }
                }
            }
            if !rows.isEmpty {
                Section {
                    ForEach(rows) { placed in row(placed, several: several) }
                }
            } else if loaded, broken.isEmpty {
                EmptyStateView(title: "No tags yet").bareRow(top: Alpine.Space.s12)
            } else if !loaded {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .environment(\.defaultMinListRowHeight, 1)
        .listSectionSpacing(Alpine.Space.s4)
        .screenChrome(title: "Tags") {
            Button { creating = true } label: { HeaderIcon(symbol: "plus") }.accessibilityLabel("New tag")
        }
        .sheet(isPresented: $creating) {
            // My files unless the family's tags are what is on screen; the sheet says which, and who sees it.
            // A tag added to a place the filter hides would seem lost, so the filter goes back to All.
            NewTagSheet(first: whose == .family ? shown.first(where: \.writable) : nil) { place in
                if !shown.contains(where: { $0.id == place.id }) { whose = .all }
            }
            .environment(store)
        }
        .tagAsks($asked, store: store)
        .refreshable { await load() }
        // Each family folder's own list, as the families' checks open their folders.
        .task(id: places.map(\.id)) { await load() }
        // The family gone (left, removed): nothing to filter by any more.
        .onChange(of: several) { _, now in if !now { whose = .all } }
    }

    private func load() async {
        for place in store.tagPlaces {
            let read = await store.refreshTags(in: place.workspace)
            guard !Task.isCancelled else { return }
            if read { failed.remove(place.id) } else { failed.insert(place.id) }
        }
        loaded = true
    }

    private func changes(_ placed: PlacedTag) -> Bool { placed.place.writable && store.tagsRead(in: placed.place.workspace) }

    @ViewBuilder private func row(_ placed: PlacedTag, several: Bool) -> some View {
        HStack(spacing: Alpine.Space.s1) {
            if browse {
                NavigationLink { TagItemsView(place: placed.place, tagId: placed.tag.id).environment(store) } label: { label(placed, several: several) }
                    .navigationLinkIndicatorVisibility(.hidden)
            } else {
                label(placed, several: several)
            }
            if changes(placed) {
                Menu { TagMenu(placed: placed, asked: $asked) } label: {
                    Image(systemName: "ellipsis").foregroundStyle(Alpine.inkMuted).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("More for \(several ? placed.spoken : placed.tag.name)")
            }
        }
        .itemRow()
        // One action at each edge: Rename from the leading edge, Remove (asked first) from the trailing one.
        .swipeActions(edge: .leading) {
            if changes(placed) { SwipeAction("Rename", symbol: "pencil") { TagMenu.rename(placed, store: store) } }
        }
        .swipeActions(edge: .trailing) {
            if changes(placed) { SwipeAction("Remove tag", symbol: "trash", fill: Alpine.dangerFill) { asked = .remove(placed) } }
        }
    }

    private func label(_ placed: PlacedTag, several: Bool) -> some View {
        HStack(spacing: Alpine.Space.s3) {
            TagDot(tag: placed.tag, size: 14).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                // Whole at the largest text sizes: cut short, two tags can read the same.
                Text(placed.tag.name).font(Theme.Text.body).foregroundStyle(Alpine.ink).lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                if several { Text(placed.place.title).font(Theme.Text.footnote).foregroundStyle(Alpine.inkMuted).lineLimit(typeSize.isAccessibilitySize ? nil : 1) }
            }
            Spacer(minLength: Alpine.Space.s2)
            // Said in full to VoiceOver; the bare number is enough beside the name.
            Text("\(placed.count)").font(Theme.Text.callout).foregroundStyle(Alpine.inkMuted).accessibilityLabel(placed.items)
        }
        .frame(minHeight: Theme.row).contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/* A tag's verbs: Rename, Colour, Remove tag. Only where this phone may write its list, once it was read. */
private struct TagMenu: View {
    @Environment(DriveStore.self) private var store
    let placed: PlacedTag
    @Binding var asked: TagAsk?

    var body: some View {
        let tag = placed.tag, workspace = placed.place.workspace
        Group {
            Button("Rename", systemImage: "pencil") { Self.rename(placed, store: store) }
            Menu("Colour", systemImage: "paintpalette") {
                ForEach(TagRegistry.offered, id: \.self) { preset in
                    Button { Task { await store.changeTag(in: workspace) { list in list.recolour(tag.id, to: preset) } } } label: {
                        if tag.colour == preset { Label(TagColour.label(preset), systemImage: "checkmark") } else { Text(TagColour.label(preset)) }
                    }
                }
                Divider()
                Button("Custom colour", systemImage: "paintpalette") { asked = .colour(placed) }
            }
            Divider()
            Button("Remove tag", systemImage: "trash", role: .destructive) { asked = .remove(placed) }
        }
        .menuItems()
    }

    static func rename(_ placed: PlacedTag, store: DriveStore) {
        let tag = placed.tag, workspace = placed.place.workspace
        let others = store.registry(in: workspace).tags.filter { $0.id != tag.id }
        TextPrompt.present(title: "Rename tag", message: nil, text: tag.name, placeholder: "Name", action: "Rename", selectStem: false,
                           validate: { $0.trimmingCharacters(in: .whitespaces).isEmpty ? "Enter a name." : TagName.problem($0, among: others) }) { name in
            Task { await store.changeTag(in: workspace) { list in try list.rename(tag.id, to: name) } }
        }
    }
}

/* Why a tag can't take a name, once something is typed: the one another tag of the same list has, or one too long. */
private enum TagName {
    static func problem(_ typed: String, among others: [Tag]) -> String? {
        let name = typed.trimmingCharacters(in: .whitespaces)
        if others.contains(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) { return "There’s already a tag called “\(name)”." }
        return name.unicodeScalars.count > 40 ? "Use at most 40 characters." : nil
    }
}

private extension View {
    /* The two questions a tag's menu asks: a colour of its own, and Remove tag, which says how much it comes off. */
    func tagAsks(_ asked: Binding<TagAsk?>, store: DriveStore) -> some View {
        let removing = asked.wrappedValue?.removing
        return sheet(item: Binding(get: { if case .colour = asked.wrappedValue { asked.wrappedValue } else { nil } }, set: { if $0 == nil { asked.wrappedValue = nil } })) { ask in
            if case .colour(let placed) = ask { TagColourSheet(placed: placed).environment(store) }
        }
        .alert(removing.map { "Remove “\($0.tag.name)”?" } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { asked.wrappedValue = nil } }), presenting: removing) { placed in
            Button("Cancel", role: .cancel) {}
            Button("Remove tag", role: .destructive) { Task { await store.removeTag(placed.tag.id, count: placed.count, in: placed.place.workspace) } }
        } message: { placed in
            let list = placed.place.workspace == nil ? "your list" : "the family’s list"
            Text(placed.count == 0 ? "It leaves \(list)." : "It comes off \(placed.items) and leaves \(list).")
        }
    }
}

/* A colour none of the swatches is, from the system's picker. */
private struct TagColourSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let placed: PlacedTag
    @State private var custom: Color

    init(placed: PlacedTag) {
        self.placed = placed
        _custom = State(initialValue: TagColour.swiftUI(placed.tag.colour))
    }

    var body: some View {
        NavigationStack {
            Form { ColorPicker("Custom colour", selection: $custom, supportsOpacity: false).alpineRow() }
                .alpineGrouped()
                .navigationTitle("Colour")
                .navigationSubtitle(Text(placed.tag.name))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            let hex = TagColour.hex(custom), tagId = placed.tag.id
                            dismiss()
                            Task { await store.changeTag(in: placed.place.workspace) { list in list.recolour(tagId, to: hex) } }
                        }
                    }
                }
        }
        .presentationDetents([.medium])
    }
}

/*
 * A new tag: its name, where it is for (asked once there is more than one place this phone may write), and its colour.
 * Each place keeps its own list, so what is on show says who will see it: the family sees a family folder's.
 */
private struct NewTagSheet: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /* The place shown first (nil: My files). */
    let first: DriveStore.TagPlace?
    /* The place a tag is being added to. */
    let adding: (DriveStore.TagPlace) -> Void
    @State private var name = ""
    /* The place chosen, by id. */
    @State private var chosen: String
    @State private var colour: String?
    @FocusState private var typing: Bool

    init(first: DriveStore.TagPlace?, adding: @escaping (DriveStore.TagPlace) -> Void) {
        self.first = first
        self.adding = adding
        _chosen = State(initialValue: first?.id ?? "mine")
    }

    private var places: [DriveStore.TagPlace] { store.tagPlaces.filter(\.writable) }
    /* The folder chosen can go meanwhile (removed, or a key change): then nothing is added until a place is chosen again. */
    private var place: DriveStore.TagPlace? { places.first { $0.id == chosen } }

    var body: some View {
        let list = place.map { store.registry(in: $0.workspace) } ?? .empty
        let problem = TagName.problem(name, among: list.tags)
        let suggested = TagRegistry.offered[list.tags.count % TagRegistry.offered.count]
        let picked = colour ?? suggested
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $name).focused($typing).submitLabel(.done).foregroundStyle(Alpine.ink).alpineRow()
                } footer: {
                    if let problem { Text(problem).foregroundStyle(Alpine.danger) }
                    else if places.count == 1, place != nil { Text("Only you see it.").foregroundStyle(Alpine.inkMuted) }
                }
                if places.count > 1 || place == nil {
                    Section {
                        Picker("Used in", selection: $chosen) {
                            if place == nil { Text("Choose").tag(chosen) }
                            ForEach(places) { place in Text(place.title).tag(place.id) }
                        }
                        .foregroundStyle(Alpine.ink).alpineRow()
                    } footer: {
                        if let place { Text(place.workspace == nil ? "Only you see it." : "Everyone in the family sees it.").foregroundStyle(Alpine.inkMuted) }
                        else { Text("You can’t add tags there now. Choose another place.").foregroundStyle(Alpine.danger) }
                    }
                }
                Section {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: Alpine.Space.s1)], spacing: Alpine.Space.s1) {
                        ForEach(TagRegistry.offered, id: \.self) { value in swatch(value, on: value == picked) }
                    }
                    .alpineRow()
                }
            }
            .alpineGrouped()
            .navigationTitle("New tag")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") {
                        guard let place else { return }
                        let name = name
                        dismiss()
                        adding(place)
                        Task { await store.editTags(in: place.workspace) { list in _ = try list.add(name: name, colour: picked) } }
                    }
                    .disabled(place == nil || problem != nil || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear { typing = true }
        }
        .presentationDetents([.medium, .large])
    }

    private func swatch(_ value: String, on: Bool) -> some View {
        Button { colour = value } label: {
            Circle().fill(TagColour.swiftUI(value)).frame(width: 32, height: 32)
                .overlay { if on { Image(systemName: "checkmark").font(.system(size: 13, weight: .bold)).foregroundStyle(.black) } }
                .padding(4)
                .overlay { Circle().strokeBorder(on ? Alpine.ink : .clear, lineWidth: 2) }
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(TagColour.label(value))
        .accessibilityAddTraits(on ? [.isSelected] : [])
    }
}

/* What a tag is on, from every folder of its place: Recent's rows, and the tag's own menu at the top. */
private struct TagItemsView: View {
    @Environment(DriveStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let place: DriveStore.TagPlace
    let tagId: String
    /* nil until the first look answers. */
    @State private var found: [Opened]?
    @State private var asked: TagAsk?
    @State private var action: NodeAction?
    @State private var viewing: Opened?

    private var list: TagRegistry { store.registry(in: place.workspace) }
    /* The tag as its list holds it now; nil once it is removed, or its family folder is gone from this phone. */
    private var placed: PlacedTag? {
        guard let now = store.tagPlaces.first(where: { $0.id == place.id }), let tag = list.tags.first(where: { $0.id == tagId }) else { return nil }
        return PlacedTag(place: now, tag: tag, count: list.nodes(with: tagId).count)
    }
    /* Only what still carries it: a row whose tag was taken off leaves at once. */
    private var rows: [Opened] {
        guard placed != nil else { return [] }
        let carrying = Set(list.nodes(with: tagId))
        return (found ?? []).filter { carrying.contains($0.id) }
    }

    var body: some View {
        List {
            if store.offline { BareSection { OfflineCapsule() } }
            if found == nil {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else if rows.isEmpty {
                EmptyStateView(title: "Nothing tagged \(placed?.tag.name ?? "")").bareRow(top: Alpine.Space.s12)
            } else {
                Section { ForEach(rows) { item in row(item) } }
            }
        }
        .listStyle(.insetGrouped)
        .alpineGrouped()
        .environment(\.defaultMinListRowHeight, 1)
        .toolbarTitleDisplayMode(.inline)
        .toolbarRole(.browser)
        .navigationTitle(placed?.tag.name ?? "")
        .toolbar {
            ToolbarItem(placement: .title) {
                if let tag = placed?.tag {
                    HStack(spacing: Alpine.Space.s2) {
                        TagDot(tag: tag, size: 14)
                        Text(tag.name).font(.title3.weight(.bold)).foregroundStyle(Alpine.ink).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                if let placed, placed.place.writable, store.tagsRead(in: placed.place.workspace) {
                    Menu { TagMenu(placed: placed, asked: $asked) } label: { HeaderIcon(symbol: "ellipsis") }
                        .accessibilityLabel("More for \(placed.tag.name)")
                }
            }
        }
        .tagAsks($asked, store: store)
        .nodeActionSheets(action: $action, store: store)
        .fileViewer($viewing, among: rows, store: store)
        .refreshable { _ = await store.refreshTags(in: place.workspace); await look() }
        // Looked for again when what carries it changes, and when the drive does: a file replaced meanwhile is a newer one.
        .task(id: Look(nodes: list.nodes(with: tagId), drive: place.workspace == nil ? store.catalogueVersion : 0)) { await look() }
        .onChange(of: placed == nil) { _, gone in if gone { dismiss() } }
    }

    private struct Look: Equatable {
        let nodes: [String]
        let drive: Int
    }

    private func look() async {
        let items = await store.items(tagged: tagId, in: place.workspace)
        guard !Task.isCancelled else { return }
        found = items ?? []
    }

    @ViewBuilder private func row(_ item: Opened) -> some View {
        // Offline, a file that isn't on this phone won't open: it dims and says so.
        let away = store.offline && !item.isFolder && !Offline.entries().contains { $0.id == item.id }
        if item.isFolder {
            NavigationLink(value: item) { NodeRow(item: item, recent: true) }
                .nodeActions(item, action: $action, store: store)
                .itemRow(item: item)
        } else {
            Button { Opener.open(item, store: store) { viewing = $0 } } label: {
                NodeRow(item: item, note: away ? "Not on this phone" : nil, recent: true).opacity(away ? 0.5 : 1)
            }
            .buttonStyle(.plain)
            .nodeActions(item, action: $action, store: store)
            .itemRow(item: item)
        }
    }
}
