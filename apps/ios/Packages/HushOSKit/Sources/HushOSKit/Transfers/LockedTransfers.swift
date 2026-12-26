import Foundation

/*
 * What the queue goes on with while the app is locked: what the session alone can do, since no key is held. Sealed parts go up and
 * chunks of a keep come down, and a new file of the own drive is finished. Everything else waits for the unlock with its record as it
 * is: sealing, a family's (its family is asked again), a new version (its name is signed again), and putting a kept file together.
 */
public enum LockedTransfers {
    public enum Step: Sendable { case seal, send, finish }

    /* `expired`: some of its addresses ran out. A keep's new one is asked for with what the lock took. */
    public static func goesOn(_ step: Step, upload: Bool, family: Bool, replacing: Bool, expired: Bool = false) -> Bool {
        switch step {
        case .seal: false
        case .send: upload || !expired
        case .finish: upload && !family && !replacing
        }
    }

    /* A refusal that may say the folder is gone: only the open drive can ask that, so the upload waits as it is and is refused again then. */
    public static func waits(after error: Error) -> Bool { Vault.asksFolder(error) }
}
