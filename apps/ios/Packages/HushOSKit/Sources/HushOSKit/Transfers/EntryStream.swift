import Foundation
import HushOSCore

/*
 * An extracted file too large to hold, between the core and its upload (Extract.swift): the run's
 * thread writes the entry into it as the core inflates it (`ZipArchiveSession.extractFileTo`, a
 * MiB at a time), and the upload reads it a chunk at a time as it seals and sends (Vault's
 * `.stream` source). At most `capacity` bytes wait between them: the writer waits for room, the
 * reader for bytes, so the file is never held whole.
 *
 * Its size is the one the archive declared, which the upload's begin needs. Never more is taken;
 * fewer, or a failure, fails every read. The read that reaches the end waits for `finish()` too: the
 * core hands over an entry's last bytes only once it checked out (CRC, size), and the run calls
 * `finish()` only once the core returned, so a damaged entry never completes its upload. Read once,
 * in order: an upload that would read it again from its start (sealed afresh) can't.
 */
public final class EntryStream: EntrySink, @unchecked Sendable {
    public let size: UInt64
    private let capacity: Int
    /* The writer's run: a wait for room ends when the run does. */
    private let control: RunControl?
    private let lock = NSCondition()
    /*
     * The bytes waiting, as the pieces the core wrote, each let go of whole once read: never one growing
     * Data, whose removeFirst moves its start but keeps what was read allocated until the whole is freed.
     * `head` is where the first piece's unread bytes start; `buffered` counts the unread bytes.
     */
    private var pieces: [Data] = []
    private var head = 0
    private var buffered = 0
    private var written: UInt64 = 0
    private var taken: UInt64 = 0
    private var finished = false
    private var failure: Error?
    private var gaveUp = false
    /* What the waiting read needs: the writer is never held back below it, whatever the capacity. */
    private var wanted = 0
    private var reader: CheckedContinuation<Void, Never>?

    public init(size: UInt64, capacity: Int = 8 << 20, control: RunControl? = nil) {
        self.size = size
        self.capacity = max(capacity, 1)
        self.control = control
    }

    /* Whether its upload read any of it: one that did can't read it again. */
    public var started: Bool { lock.withLock { taken > 0 } }

    /* Whether the writer gave it up (the entry was refused, the run stopped): the run says why, not the upload. */
    public var abandoned: Bool { lock.withLock { gaveUp } }

    /* The storage it holds now, read bytes of a piece not yet let go of included: what bounds its memory. */
    var retained: Int { lock.withLock { pieces.reduce(0) { $0 + $1.count } } }

    /* The core's side, on the run's thread: waits while `capacity` bytes wait for the upload. */
    public func write(chunk: Data) throws {
        lock.lock()
        defer { lock.unlock() }
        if let failure { throw FetchError.Failed(reason: ErrorWords.say(failure) ?? "Cancelled.") }
        if written + UInt64(chunk.count) > size {
            fail(locked: EntryStreamFailure.long)
            throw FetchError.Failed(reason: EntryStreamFailure.long.message)
        }
        while buffered > 0, buffered + chunk.count > capacity, buffered >= wanted, failure == nil {
            _ = lock.wait(until: Date().addingTimeInterval(0.5))
            if control?.isEnded() == true { throw FetchError.Failed(reason: "Cancelled.") }
        }
        if let failure { throw FetchError.Failed(reason: ErrorWords.say(failure) ?? "Cancelled.") }
        if !chunk.isEmpty {
            pieces.append(chunk)
            buffered += chunk.count
        }
        written += UInt64(chunk.count)
        wakeReader()
    }

    /* Every byte written and checked out: the last read may return. Fewer than declared fails it. */
    public func finish() {
        lock.withLock {
            guard failure == nil, !finished else { return }
            if written != size { fail(locked: EntryStreamFailure.short); return }
            finished = true
            wakeReader()
        }
    }

    /* Its upload ended: every wait ends, every later call fails. */
    public func fail(_ error: Error) { lock.withLock { fail(locked: error) } }

    /* The writer's side of `fail`: the entry was refused or the run stopped, which says so itself. */
    public func abandon(_ error: Error) {
        lock.withLock {
            if failure == nil { gaveUp = true }
            fail(locked: error)
        }
    }

    /*
     * The upload's side: `length` bytes from `offset`, which must be where the last read ended.
     * Waits for them (and, for the read that reaches the end, for `finish()`); a cancelled task fails the stream.
     */
    func read(at offset: UInt64, length: UInt64) async throws -> Data {
        try await withTaskCancellationHandler {
            while true {
                if let ready = try take(at: offset, length: length) { return ready }
                await withCheckedContinuation { (waiting: CheckedContinuation<Void, Never>) in
                    lock.lock()
                    if failure != nil || ready(at: offset, length: length) {
                        lock.unlock()
                        waiting.resume()
                    } else {
                        reader = waiting
                        wanted = Int(length)
                        // A writer held back for room it can't get until this read takes more than is here.
                        lock.broadcast()
                        lock.unlock()
                    }
                }
            }
        } onCancel: {
            fail(CancellationError())
        }
    }

    private func take(at offset: UInt64, length: UInt64) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        if let failure { throw failure }
        // Past the end (suite 3's padding after the last chunk): nothing to read, once the end checked out.
        if offset >= size, length == 0 { return finished ? Data() : nil }
        guard offset == taken else { throw EntryStreamFailure.again }
        guard ready(at: offset, length: length) else { return nil }
        // Copied out of the pieces it spans; each piece read to its end goes at once.
        var out = Data(capacity: Int(length))
        while out.count < Int(length) {
            let first = pieces[0]
            let count = min(first.count - head, Int(length) - out.count)
            let from = first.startIndex + head
            out.append(first[from ..< from + count])
            head += count
            if head == first.count {
                pieces.removeFirst()
                head = 0
            }
        }
        buffered -= Int(length)
        taken += length
        wanted = 0
        // Room for the writer.
        lock.broadcast()
        return out
    }

    /* Under the lock: the bytes are here, and the read reaching the end has the writer's word. */
    private func ready(at offset: UInt64, length: UInt64) -> Bool {
        if offset >= size, length == 0 { return finished }
        return UInt64(buffered) >= length && (offset + length < size || finished)
    }

    private func fail(locked error: Error) {
        if failure == nil { failure = error }
        pieces = []
        head = 0
        buffered = 0
        lock.broadcast()
        wakeReader()
    }

    private func wakeReader() {
        let waiting = reader
        reader = nil
        waiting?.resume()
    }
}

/* Why a streamed entry's upload stops: in the person's words, through ErrorWords. */
public enum EntryStreamFailure: Error, Equatable, WordedError {
    /* The entry ran past or ended short of its declared size. */
    case long, short
    /* The upload would read it again: it was sealed afresh after its first bytes went. */
    case again

    var message: String {
        switch self {
        case .long, .short: "This archive is damaged, or isn’t something HushOS can read."
        case .again: "This file was saved as it was read, so it can’t be started again. Try again."
        }
    }

    public var errorDescription: String? { message }
}
