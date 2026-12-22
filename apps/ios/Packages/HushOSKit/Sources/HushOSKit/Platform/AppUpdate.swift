import Foundation

/*
 * The server no longer serves this version of the app (426, `DRIVE_CLIENT_MINIMUMS`): only an update helps. Not the
 * session's end, and nothing of the person's was refused: they stay signed in, files kept on this phone still open, and
 * what waits to upload waits for the update.
 */
public enum AppUpdate {
    /* As on Android (Problems.UPDATE); the server says the same to versions from before this. */
    public static let words = "Update HushOS to keep using it."

    /*
     * Where the update is: the App Store, whose builds (TestFlight's too) carry no provisioning profile. A sideloaded one
     * always does; the App Store's copy couldn't update it or see what it holds, so it gets the page of the releases.
     */
    @MainActor public static var page: URL { page(sideloaded: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision") != nil) }
    static func page(sideloaded: Bool) -> URL {
        URL(string: sideloaded ? "https://github.com/HushOS/HushOS/releases/latest" : "https://apps.apple.com/app/hushos-encrypted-cloud-drive/id6831238356")!
    }

    public static func needed(_ error: any Error) -> Bool {
        if case DriveAPIError.server(426, _) = error { return true }
        return false
    }
}
