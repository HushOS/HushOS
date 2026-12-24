import Foundation
import HushOSCore

/* Whether a file on its way up won't be among the photos: a picture without a date taken, in no format a camera writes. */
public func leftOutOfPhotos(_ file: URL, name: String, mime: String?) -> Bool {
    guard let bytes = try? KeptCopy(url: file) else { return false }
    let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
    defer { control.finish() }
    guard let said = try? HushOSCore.photoRead(name: name, mime: mime, source: bytes, control: control) else { return false }
    return photoLeftOut(name: name, mime: mime, said: said)
}
