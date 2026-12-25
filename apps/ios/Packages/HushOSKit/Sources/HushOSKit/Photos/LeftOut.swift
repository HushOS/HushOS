import Foundation
import HushOSCore

/* What the bytes of a file on its way up say of its photo: with the name it goes under, whether it will be among the photos (`photoLeftOut`). */
public func saidOfPhoto(_ file: URL, name: String, mime: String?) -> PhotoSaid? {
    guard let bytes = try? KeptCopy(url: file) else { return nil }
    let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
    defer { control.finish() }
    return try? HushOSCore.photoRead(name: name, mime: mime, source: bytes, control: control)
}
