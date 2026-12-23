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
     * Whether the server at `origin` stopped serving this version. Any process's 426 says so (`heard`), so it is kept in the app
     * group, for the next start too, and with the version it was said of: once updated, the app owes nothing.
     */
    public static func owed(_ origin: String) -> Bool { AppGroup.defaults.string(forKey: key(origin)) == DriveAPI.clientHeader }
    /* Posted when `owed` changed in this process. */
    public static let changed = Notification.Name("com.hushos.app.update-owed")

    /*
     * A 426 to a request every version still served may make: the drive's, and a family's reads. Never a family's write, whose
     * own 426 names what that write needs, and only the server's own answer, never one of something in front of it.
     */
    static func heard(_ body: Data, _ origin: String) {
        guard answer(body)?["code"] as? String == "unsupported" else { return }
        keep(origin, DriveAPI.clientHeader)
    }

    /*
     * While an update is owed, whether that still holds: asked at a start and when the app comes to the front. Without the session,
     * so no answer says anything about it: the server looks at the version first, and only a version it serves is told to sign in.
     * No answer, or anybody else's, leaves it as it was.
     */
    public static func ask(_ origin: String, transport: URLSessionConfiguration = .ephemeral) async {
        guard owed(origin), let url = URL(string: origin + "/api/drive/workspace") else { return }
        var request = URLRequest(url: url)
        request.httpShouldHandleCookies = false
        request.timeoutInterval = 20
        request.setValue(DriveAPI.clientHeader, forHTTPHeaderField: "HushOS-Client")
        guard let (body, response) = try? await URLSession(configuration: transport).data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 401, answer(body)?["message"] is String else { return }
        keep(origin, nil)
    }

    private static func key(_ origin: String) -> String { "update-owed:\(origin)" }
    private static func answer(_ body: Data) -> [String: Any]? { try? JSONSerialization.jsonObject(with: body) as? [String: Any] }
    private static func keep(_ origin: String, _ version: String?) {
        guard AppGroup.defaults.string(forKey: key(origin)) != version else { return }
        AppGroup.defaults.set(version, forKey: key(origin))
        NotificationCenter.default.post(name: changed, object: nil)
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
