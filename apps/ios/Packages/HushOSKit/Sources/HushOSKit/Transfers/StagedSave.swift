import Foundation

/*
 * Save to HushOS: the shared file is linked into the queue's folder and sealed there, and stays in it
 * for the queue to seal again (UploadSetback). Whatever stops it before the note is written (a refusal,
 * no answer, a cancellation) removes the folder, so the sheet still holds the file and says it wasn't
 * saved. A cancellation once left no words, the sheet said Saved and closed, and the copy had already
 * been deleted with the folder.
 */
public enum StagedSave {
    public static let failed = "Couldn’t save it. Try again."

    /* How far the copy of one shared file is. Another app may bring its files down first, each in its own time. */
    public enum Copy: Equatable, Sendable {
        case reading, here(URL), unreadable
    }

    /*
     * What Save sends: every file that could be read. Nil while one is still being read: saved without it, the sheet would
     * close and nobody would hear that a file stayed behind.
     */
    public static func ready(_ copies: [Copy]) -> [URL]? {
        var here: [URL] = []
        for copy in copies {
            switch copy {
            case .reading: return nil
            case .here(let url): here.append(url)
            case .unreadable: continue
            }
        }
        return here
    }

    /*
     * Runs `seal` on the file at `directory/content`, under the queue folder's protection (a shared file keeps the class it
     * was made with, and one sealed only while unlocked couldn't be read again for a re-seal). Linked in rather than moved:
     * whatever a failed seal does to the folder (FamilyUploads removes it when the person is no longer in the family), the
     * sheet still holds the file to save elsewhere. The sheet's copy goes only once the seal returns.
     */
    public static func seal<T>(_ copy: URL, in directory: URL, _ seal: (URL) async throws -> T) async throws -> T {
        let content = QueuedFile.url(in: directory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        // This process's, before the file goes in: the queue's sweep leaves it while the process may run,
        // however long a suspended sheet writes nothing (ShareHandoff.sweepOrphans).
        ShareHandoff.claim(directory)
        do { try FileManager.default.linkItem(at: copy, to: content) } catch { try FileManager.default.copyItem(at: copy, to: content) }
        Unbacked.protectFile(content)
        do {
            let result = try await seal(content)
            try? FileManager.default.removeItem(at: copy)
            return result
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    /* What the sheet says for a file that didn't save: always something, a cancellation included (nothing was saved). */
    public static func words(_ error: Error) -> String {
        // The sheet has no row to retry: Change, beside the folder, is what helps.
        if error is FolderGone { return "That folder is gone. Choose another." }
        return ErrorWords.say(error, otherwise: failed) ?? failed
    }
}
