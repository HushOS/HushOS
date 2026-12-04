import Foundation
#if os(macOS)
import Security
#endif

/*
 * The app group the app and its extensions share (the container, the shared defaults, the keychain's
 * access group, background transfers' shared container), decided the same way in every process.
 *
 * Each bundle's Info.plist names the group it was built with (HushOSAppGroup, from APP_GROUP_ID). A
 * sideloading tool (AltStore, SideStore, iloader) signs the unsigned IPA again under the person's own
 * team and gives the app a group of that team's, usually the built one with the team appended
 * (group.com.hushos.app.ABCDE12345), but leaves Info.plist alone: read from there, every process asks
 * for a group it isn't entitled to and the extensions lose the shared session. So the group comes from
 * the provisioning profile the tool embedded, when there is one: its Entitlements'
 * com.apple.security.application-groups, the entry that is the built group or extends it. App Store
 * and TestFlight builds carry no embedded profile, nor do simulator and unsigned builds; they, and a
 * profile that names no group, keep the built one.
 */
public enum AppGroup {
    /* HushOS's own group: what a bundle without HushOSAppGroup (the package's tests) was built with. */
    public static let builtIn = "group.com.hushos.app"

    public static let current: String = resolve(declared: declared(in: .main), profile: embeddedProfile(of: Bundle.main.bundleURL))

    /*
     * The folder the app and its extensions share; nil for a process that has no right to it (the
     * package's tests). iOS answers nil itself. macOS names the folder in the person's Library to any
     * process, and asks them before it lets one in that isn't entitled, so the entitlement is read first.
     */
    public static var container: URL? {
        guard entitled else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: current)
    }

    /*
     * This process's temporary folder, which a sign-out empties (AccountStore.wipe, TemporaryCopies.claim). iOS gives
     * each process one of its own. On a Mac a process outside the sandbox shares one with everything the person runs,
     * so the kit keeps to a folder in it: the app's and each extension's by its bundle, and one for this process alone
     * where it is neither (the package's tests, which may run twice at once), gone when it ends. Never FileManager's here.
     */
    public static let temporary: URL = {
        #if os(macOS)
        let shared = FileManager.default.temporaryDirectory
        if entitled { return kept(Bundle.main.bundleIdentifier ?? builtIn, in: shared) }
        atexit { if AppGroup.temporary != AppGroup.nowhere { try? FileManager.default.removeItem(at: AppGroup.temporary) } }
        return made(in: shared) ?? nowhere
        #else
        return FileManager.default.temporaryDirectory
        #endif
    }()

    #if os(macOS)
    /*
     * The app's own folder, always the same one, so a sign-out finds what an earlier launch left. One it can't have is no
     * folder at all, where every write fails: never another, whose copies nothing would look for again.
     */
    static func kept(_ name: String, in shared: URL) -> URL { owned(shared.appendingPathComponent(name, isDirectory: true)) ?? nowhere }

    /* Nothing can be made under it, nor listed. */
    static let nowhere = URL(fileURLWithPath: "/dev/null/HushOS", isDirectory: true)

    /*
     * The folder at `url`, made if it isn't there; nil unless it is a folder itself, this person's, and no one else's to
     * write in. What empties it must never follow a link left in its place out to something else.
     */
    static func owned(_ url: URL) -> URL? {
        let path = url.path
        guard mkdir(path, 0o700) == 0 || errno == EEXIST else { return nil }
        var found = stat()
        guard lstat(path, &found) == 0, found.st_mode & S_IFMT == S_IFDIR, found.st_uid == getuid(), found.st_mode & 0o022 == 0 else { return nil }
        return url
    }

    /* A new folder nobody else has the name of. */
    private static func made(in parent: URL) -> URL? {
        var template = Array(parent.appendingPathComponent(builtIn + ".XXXXXX").path.utf8CString)
        guard mkdtemp(&template) != nil else { return nil }
        return URL(fileURLWithPath: String(decoding: template.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self), isDirectory: true)
    }
    #endif

    /* This process's own Application Support; a temporary folder where it isn't the app (the package's tests on a Mac). */
    static var support: URL {
        entitled ? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0] : AppGroup.temporary
    }

    /* The defaults they share; the process's own where the group isn't its to use. */
    static var defaults: UserDefaults { entitled ? UserDefaults(suiteName: current) ?? .standard : .standard }

    #if os(macOS)
    private static let entitled: Bool = {
        guard let task = SecTaskCreateFromSelf(nil),
            let groups = SecTaskCopyValueForEntitlement(task, "com.apple.security.application-groups" as CFString, nil) as? [String]
        else { return false }
        return groups.contains(current)
    }()
    #else
    private static let entitled = true
    #endif

    /*
     * The group to use: the built one when the profile says nothing (no profile, no groups) or lists
     * it as it is; else the profile's entry that extends it (the built group then a dot); else the
     * profile's only group. Several groups, none of them this app's: the built one, as before.
     */
    public static func resolve(declared: String, profile: Data?) -> String {
        let groups = profile.map(applicationGroups(inProfile:)) ?? []
        if groups.isEmpty || groups.contains(declared) { return declared }
        if let extended = groups.first(where: { $0.hasPrefix(declared + ".") }) { return extended }
        if groups.count == 1 { return groups[0] }
        return declared
    }

    /*
     * The application groups a provisioning profile grants. The profile is a CMS (PKCS #7) envelope
     * with the property list inside it in the clear; iOS has no public CMS decoder, so the list is
     * taken from between its XML declaration and its closing tag. A signature is not checked: iOS
     * checked it when it installed the app, and a profile that lies only names a group the process
     * can't open.
     */
    public static func applicationGroups(inProfile data: Data) -> [String] {
        guard let start = data.range(of: Data("<?xml".utf8)),
            let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
            let plist = try? PropertyListSerialization.propertyList(from: data[start.lowerBound..<end.upperBound], format: nil) as? [String: Any],
            let entitlements = plist["Entitlements"] as? [String: Any],
            let groups = entitlements["com.apple.security.application-groups"] as? [String]
        else { return [] }
        return groups.filter { !$0.isEmpty }
    }

    /*
     * The `aps-environment` a provisioning profile grants ("development" or "production"), read the
     * same way: which APNs a development or ad hoc build's push token belongs to (PushNotifications).
     */
    public static func apsEnvironment(inProfile data: Data) -> String? {
        guard let start = data.range(of: Data("<?xml".utf8)),
            let end = data.range(of: Data("</plist>".utf8), in: start.lowerBound..<data.endIndex),
            let plist = try? PropertyListSerialization.propertyList(from: data[start.lowerBound..<end.upperBound], format: nil) as? [String: Any],
            let entitlements = plist["Entitlements"] as? [String: Any]
        else { return nil }
        // A Mac's has the prefix.
        return (entitlements["aps-environment"] ?? entitlements["com.apple.developer.aps-environment"]) as? String
    }

    /*
     * The bundle's provisioning profile; an extension without one of its own reads its app's. An iPhone's is
     * embedded.mobileprovision at the top, a Mac's embedded.provisionprofile in Contents.
     */
    static func embeddedProfile(of bundle: URL) -> Data? {
        func own(_ bundle: URL) -> Data? {
            (try? Data(contentsOf: bundle.appendingPathComponent("embedded.mobileprovision")))
                ?? (try? Data(contentsOf: bundle.appendingPathComponent("Contents/embedded.provisionprofile")))
        }
        if let own = own(bundle) { return own }
        // Extensions live in <App>.app/PlugIns or <App>.app/Extensions, on a Mac in Contents of it.
        let parent = bundle.deletingLastPathComponent()
        guard bundle.pathExtension == "appex", ["PlugIns", "Extensions"].contains(parent.lastPathComponent) else { return nil }
        let holder = parent.deletingLastPathComponent()
        return own(holder.lastPathComponent == "Contents" ? holder.deletingLastPathComponent() : holder)
    }

    private static func declared(in bundle: Bundle) -> String {
        (bundle.object(forInfoDictionaryKey: "HushOSAppGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } ?? builtIn
    }
}
