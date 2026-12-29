import Foundation

/*
 * The server no longer serves this version of the app (426, `DRIVE_CLIENT_MINIMUMS`): only an update helps. Not the
 * session's end, and nothing of the person's was refused: they stay signed in, files kept on this phone still open, and
 * what waits to upload waits for the update.
 */
public enum AppUpdate {
    /* As on Android (Problems.UPDATE); the server says the same to versions from before this. */
    public static let words = "Update HushOS to keep using it."
    /* Where one thing waits for the update and the app goes on: as Problems.UPDATE_TO_FINISH. */
    public static let toFinish = "Update HushOS to finish it."

    /*
     * Where the update is: the App Store, whose builds (TestFlight's too) carry no provisioning profile. A sideloaded one
     * always does; the App Store's copy couldn't update it or see what it holds, so it gets the page of the releases.
     */
    @MainActor public static var page: URL { page(sideloaded: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") != nil) }
    static func page(sideloaded: Bool) -> URL {
        URL(string: sideloaded ? "https://github.com/HushOS/HushOS/releases/latest" : "https://apps.apple.com/app/hushos-encrypted-cloud-drive/id6831238356")!
    }

    /*
     * Whether the server at `origin` stopped serving this version. Any process's 426 says so (`heard`), so it is kept where the app
     * and its extensions both read, for the next start too, and with the version it was said of: once updated, the app owes
     * nothing. By server, so out of backups, and gone with the account.
     */
    public static func owed(_ origin: String) -> Bool { kept()[origin] == DriveAPI.clientHeader }
    /* Posted when `owed` changed in this process. */
    public static let changed = Notification.Name("com.hushos.app.update-owed")

    /* How a request is sent: a session's own calls end with it. */
    typealias Asking = (URLRequest) async throws -> (Data, URLResponse)

    /*
     * The server's own 426 to one request. It may be about that request alone (restoring a version sealed with an old key, say),
     * so the server is asked whether it still serves this version at all. Whether it may be more than that request it refuses.
     */
    static func heard(_ body: Data, _ origin: String, asking: Asking) async -> Bool {
        guard refuses(426, answer(body)) else { return false }
        if owed(origin) { return true }
        let serves = await serves(origin, asking)
        if serves == false { keep { $0.merging([origin: DriveAPI.clientHeader]) { $1 } } }
        return serves != true
    }

    /* While an update is owed, whether that still holds: asked at a start and when the app comes to the front. */
    public static func ask(_ origin: String, transport: URLSessionConfiguration = .ephemeral) async {
        if !owed(origin) {
            keep { $0 }
        } else if await serves(origin, { try await URLSession(configuration: transport).data(for: $0) }) == true {
            keep { $0.filter { $0.key != origin } }
        }
    }

    /*
     * Whether the server serves this version, by a read every version may make. Without the session, so no answer says anything
     * about it: the server looks at the version first, and only a version it serves is told to sign in. Nil for no answer, and
     * for one of something in front of the server.
     */
    private static func serves(_ origin: String, _ asking: Asking) async -> Bool? {
        guard let url = URL(string: origin + "/api/drive/workspace") else { return nil }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.timeoutInterval = 20
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        guard let (body, response) = try? await asking(request) else { return nil }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let said = answer(body)
        if refuses(status, said) { return false }
        // Its codes for a missing session: the drive's, and the families'.
        return status == 401 && ["forbidden", "signed-out"].contains(said?["code"] as? String) ? true : nil
    }

    /* The server's own refusal: a proxy's 426 carries no code of its own. */
    private static func refuses(_ status: Int, _ said: [String: Any]?) -> Bool { status == 426 && said?["code"] as? String == "unsupported" }

    static let file = "updates-owed.json"
    static let lock = NSLock()
    static func kept() -> [String: String] { Unbacked.read([String: String].self, file) ?? [:] }
    private static func answer(_ body: Data) -> [String: Any]? { try? JSONSerialization.jsonObject(with: body) as? [String: Any] }
    /* What was said of another version of the app goes with it. */
    private static func keep(_ change: ([String: String]) -> [String: String]) {
        let moved = lock.withLock {
            let before = kept(), now = change(before.filter { $0.value == DriveAPI.clientHeader })
            if now != before { Unbacked.write(now.isEmpty ? nil : now, file) }
            return now != before
        }
        if moved { NotificationCenter.default.post(name: changed, object: nil) }
    }

    public static func needed(_ error: any Error) -> Bool {
        if case DriveAPIError.server(426, _) = error { return true }
        return false
    }

    /* What this app says itself, with the same number, of a server too old for it: there an update of the app changes nothing. */
    static let serverTooOld = "This HushOS server needs an update before your files can sync."
    static func isServerTooOld(_ error: any Error) -> Bool {
        if case DriveAPIError.server(426, serverTooOld) = error { return true }
        return false
    }
}
