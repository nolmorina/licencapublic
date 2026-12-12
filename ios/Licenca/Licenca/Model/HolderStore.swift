import Foundation
import Observation
import LicencaKit

/// Where the holder's licence is kept. One file, protected until the first unlock after a restart
/// (so the daily background check can read it while the phone is locked).
protocol LicenceFileStoring: Sendable {
    func load() throws -> StoredLicence?
    func save(_ licence: StoredLicence) throws
    func delete() throws
}

struct LicenceFileStore: LicenceFileStoring {
    let url: URL

    static func standard() -> LicenceFileStore {
        let dir = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        return LicenceFileStore(url: dir.appendingPathComponent("Licenca", isDirectory: true).appendingPathComponent("holder-licence.json"))
    }

    func load() throws -> StoredLicence? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let data = try Data(contentsOf: url)
        return try JSONDecoder.licenca.decode(StoredLicence.self, from: data)
    }

    func save(_ licence: StoredLicence) throws {
        let dir = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        let data = try JSONEncoder.licenca.encode(licence)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    func delete() throws {
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }
}

extension JSONEncoder {
    static var licenca: JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        e.outputFormatting = [.sortedKeys]
        return e
    }
}

extension JSONDecoder {
    static var licenca: JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .iso8601
        return d
    }
}

/// Telling the holder about a change, and the daily background check. The app's real
/// implementation uses UserNotifications and BackgroundTasks; tests pass a recorder.
protocol HolderSystem: Sendable {
    /// Asked when the holder saves their licence, never at launch.
    func requestNotificationPermission() async
    /// A local notification that the stored licence changed.
    func notifyChange(number: String, verdict: Verdict) async
    /// Ask iOS for the next background check, no earlier than `earliest`.
    func scheduleRefresh(earliest: Date)
    func cancelRefresh()
}

/// The licence kept on this phone, kept current by the refresh policy (`RefreshPolicy` in
/// LicencaKit, confirmed by the user). It is "My licence" (bound) when this phone holds the
/// licence's registered holder key, taken over from the Chamber's letter; otherwise a saved licence.
/// Binding is the presence of that key in the Keychain for the stored licence's id.
@MainActor
@Observable
final class HolderStore {
    private(set) var stored: StoredLicence?
    private(set) var isChecking = false
    /// The last check failed (inconclusive). The stored copy is unchanged.
    private(set) var lastFailure: VerificationResult?
    /// The last check found a change (new version or verdict); shown until dismissed.
    private(set) var changedTo: Verdict?
    /// The stored file could not be read or written.
    private(set) var storageError = false
    /// The time the display state is judged at; moved on each appearance and check.
    private(set) var now: Date
    /// This phone holds the stored licence's registered holder key.
    private(set) var isBound = false
    /// The kind of this phone's key (Secure Enclave or Keychain), for a debug-only label.
    private(set) var keyKind: HolderKeyKind?
    /// A check found that the registered key is no longer this phone's: the binding was removed.
    private(set) var keyReplaced = false

    /// Activating a letter.
    enum Activation: Equatable {
        case idle
        case working
        case done
        /// A failure, as a localisation key of `letter.error.*`, with a reason line where there is one.
        case failed(key: String, reason: String?)
    }
    private(set) var activation: Activation = .idle
    /// A handover sent from this phone and not yet confirmed: this phone keeps its new key and
    /// finishes when the chain names it (`resumePending`). Nil when there is none.
    private(set) var pending: PendingHandover? {
        didSet {
            // What was said about the last check of a pending handover belongs to that handover.
            if pending != oldValue {
                pendingCheckedAt = nil
                pendingKeyUnreadable = false
            }
        }
    }
    /// Checking a pending handover against the chain.
    private(set) var isResuming = false
    /// The last check of the pending handover found it still unconfirmed, at this time (shown next
    /// to the pending notice, so "Try again" never ends without a visible answer).
    private(set) var pendingCheckedAt: Date?
    /// The key kept for the pending handover could not be read from the Keychain.
    private(set) var pendingKeyUnreadable = false
    /// A letter that was not taken (another activation running, another one pending, no network
    /// configured), as a localisation key; shown until dismissed.
    private(set) var letterNotice: String?

    @ObservationIgnored private let checker: any LicenceChecking
    @ObservationIgnored private let files: any LicenceFileStoring
    @ObservationIgnored private let system: any HolderSystem
    @ObservationIgnored private let clock: @Sendable () -> Date
    @ObservationIgnored private let keys: any HolderKeyStoring

    init(checker: any LicenceChecking, files: any LicenceFileStoring, system: any HolderSystem, keys: any HolderKeyStoring, clock: @escaping @Sendable () -> Date = { Date() }) {
        self.checker = checker
        self.files = files
        self.system = system
        self.keys = keys
        self.clock = clock
        self.now = clock()
        do {
            stored = try files.load()
        } catch {
            stored = nil
            storageError = true
        }
        loadBinding()
        loadPending()
    }

    /// Reads the pending handover. One that is already this phone's key (the app stopped between
    /// storing the key and removing the pending copy) is finished here.
    private func loadPending() {
        guard let (p, _) = keys.loadPending() else { pending = nil; return }
        if let current = stored, current.tarId == p.tarId, keys.load(tarId: p.tarId)?.publicKeyText == p.publicKey {
            keys.deletePending()
            pending = nil
            return
        }
        pending = p
    }

    private func loadBinding() {
        let key = stored.flatMap { keys.load(tarId: $0.tarId) }
        isBound = key != nil
        keyKind = key?.kind
    }

    private func unbind() {
        keys.delete()
        isBound = false
        keyKind = nil
    }

    var isAvailable: Bool { checker.environment.isConfigured }

    /// What the screen shows: only `.verified(.valid)` may present the licence as valid.
    var displayState: RefreshPolicy.DisplayState? {
        stored.map { RefreshPolicy.displayState(stored: $0, now: now) }
    }

    /// The QR code's content: the verification link, so whoever scans it sees today's status.
    var verificationLink: URL? {
        stored.flatMap { checker.environment.verificationLink(tarId: $0.tarId) }
    }

    /// The QR code's content for a bound licence: a presentation made by this phone's key at `date`
    /// (the phone's clock), so the checker sees that the code comes from this phone. Nil when not
    /// bound or when the key cannot sign; the screen then shows `verificationLink`.
    func presentationLink(at date: Date) -> URL? {
        guard isBound, let stored, let key = keys.load(tarId: stored.tarId) else { return nil }
        return try? key.presentationLink(base: checker.environment.baseURL, licenceId: stored.tarId, at: date)
    }

    func tick() { now = clock() }

    // MARK: - Save and remove

    /// Keeps a conclusive result as the holder's licence. Returns false when the result may not
    /// be stored (inconclusive, or not a licence).
    @discardableResult
    func save(_ result: VerificationResult) async -> Bool {
        guard let copy = StoredLicence(result: result) else { return false }
        // The phone's key belongs to the licence it was handed over for.
        if let current = stored, current.tarId != copy.tarId { unbind() }
        do {
            try files.save(copy)
            storageError = false
        } catch {
            storageError = true
            return false
        }
        stored = copy
        lastFailure = nil
        changedTo = nil
        now = clock()
        system.scheduleRefresh(earliest: clock().addingTimeInterval(RefreshPolicy.backgroundInterval))
        await system.requestNotificationPermission()
        return true
    }

    func remove() {
        unbind()
        keyReplaced = false
        do {
            try files.delete()
            storageError = false
        } catch {
            storageError = true
        }
        stored = nil
        lastFailure = nil
        changedTo = nil
        // "Your licence is on this phone" must not stay above the empty state; work in progress stays.
        clearActivationResult()
        system.cancelRefresh()
    }

    func dismissChange() { changedTo = nil }
    func dismissKeyReplaced() { keyReplaced = false }
    func dismissActivation() { activation = .idle }
    /// The result of the last activation (done or failed) and a letter that was not taken are
    /// one-time messages: they go when the holder refreshes or leaves the tab. Work in progress is
    /// never hidden.
    func clearActivationResult() {
        if activation != .working { activation = .idle }
        letterNotice = nil
    }

    // MARK: - The letter

    /// Activates a holder letter (scanned, picked from a photo or pasted), once the holder confirmed
    /// it on this phone: the licence and its key record are verified on the chain, the letter's key
    /// hands over to a new key made here, and only when the chain shows this phone's key is the
    /// licence kept as "My licence". The new key is kept as PENDING just before the request is sent,
    /// so an answer lost on the way never loses the key the chain may already name: the phone
    /// finishes later (`resumePending`). The letter's text is not kept.
    func activate(letter text: String) async {
        letterNotice = nil
        guard isAvailable else {
            letterNotice = "letter.error.unavailable"
            return
        }
        guard activation != .working, !isResuming else {
            letterNotice = "letter.error.busy"
            return
        }
        guard let letter = HolderLetter.parse(text) else {
            activation = .failed(key: "letter.error.notALetter", reason: nil)
            return
        }
        // One pending handover at a time: its key must not be lost to another letter.
        let reused = keys.loadPending()
        if let (p, _) = reused, !Self.sameLicence(p.tarId, letter.licenceId) {
            letterNotice = "letter.error.otherPending"
            return
        }
        activation = .working
        // A letter scanned again after a lost answer hands over to the SAME key (or finds it done).
        let newKey = reused?.1 ?? keys.makeKey()
        let keys = self.keys
        let outcome = await checker.activate(letter: text, newKey: newKey) { licenceId, version in
            try keys.savePending(newKey, PendingHandover(tarId: licenceId, version: version, publicKey: newKey.publicKeyText))
        }
        now = clock()
        switch outcome {
        case .activated(let result, _):
            if finish(result, key: newKey) {
                activation = .done
                await system.requestNotificationPermission()
            } else {
                // The chain names this phone's key; it stays pending until it can be kept.
                loadPending()
                activation = .failed(key: "letter.error.storage", reason: nil)
            }
        case .unconfirmed:
            // Sent, not confirmed: keep the key; the pending notice says what happens next.
            loadPending()
            activation = .idle
        case .failed(let code):
            // Nothing was written. A key made for this attempt goes; one from an earlier, unconfirmed
            // attempt stays (only the chain or the holder may end it).
            if reused == nil { keys.deletePending() }
            loadPending()
            activation = .failed(key: Self.failureKey(code), reason: nil)
        case .notALetter, .licenceNotVerified, .letterNotCurrent, .alreadyUsed, .expired:
            if reused == nil { keys.deletePending() }
            loadPending()
            // The letter this phone was bound with, given again: say so, not "contact the Chamber".
            if case .alreadyUsed = outcome, await registeredKeyIsThisPhones(licenceId: letter.licenceId) {
                activation = .failed(key: "letter.error.usedHere", reason: nil)
            } else {
                activation = Self.failure(outcome)
            }
        }
    }

    /// True when this phone is bound to the licence `licenceId` and the VERIFIED key record names this
    /// phone's key now. Anything unreadable is false (the general "already used" message stays).
    private func registeredKeyIsThisPhones(licenceId: String) async -> Bool {
        guard isBound, let current = stored, Self.sameLicence(current.tarId, licenceId),
              let mine = keys.load(tarId: current.tarId) else { return false }
        let result = await checker.verify(tarId: current.tarId)
        guard result.verdict.isAuthentic, case .registered(let e) = await checker.holderKey(for: result) else { return false }
        return e.stage == .phone && e.publicKey == mine.publicKeyText
    }

    private static func failureKey(_ code: String) -> String {
        switch code {
        case "not_sent": "letter.error.notSent"
        case "storage": "letter.error.keyNotKept"
        default: "letter.error.failed"
        }
    }

    private static func failure(_ outcome: LetterActivation) -> Activation {
        switch outcome {
        case .notALetter: .failed(key: "letter.error.notALetter", reason: nil)
        // With a reason line the lead sentence leaves "try again later" to it (no doubled advice).
        case .licenceNotVerified(let result): result.reason == .ok
            ? .failed(key: "letter.error.licence", reason: nil)
            : .failed(key: "letter.error.licenceLead", reason: result.reason.rawValue)
        case .letterNotCurrent: .failed(key: "letter.error.notCurrent", reason: nil)
        case .alreadyUsed: .failed(key: "letter.error.used", reason: nil)
        case .expired: .failed(key: "letter.error.expired", reason: nil)
        case .failed(let code): .failed(key: failureKey(code), reason: nil)
        case .activated, .unconfirmed: .idle
        }
    }

    nonisolated static func sameLicence(_ a: String, _ b: String) -> Bool { a == b || TarID.same(a, b) }

    /// Makes `key` this phone's key for the verified licence in `result`, in an order where a stop at
    /// any point leaves a state the next launch reads correctly: the licence file first (until the key
    /// follows it is a saved licence, and the pending key still finishes it), then the key (written in
    /// place over any old one), then the pending copy goes, then memory. False when the file or the
    /// key could not be written; the pending key then stays and the next check tries again.
    private func finish(_ result: VerificationResult, key: any HolderSigningKey) -> Bool {
        guard let copy = StoredLicence(result: result) else { return false }
        do {
            try files.save(copy)
        } catch {
            storageError = true
            return false
        }
        // The file now names the new licence: memory follows it at once, unbound until the key is kept.
        storageError = false
        stored = copy
        lastFailure = nil
        changedTo = nil
        keyReplaced = false
        do {
            try keys.save(key, tarId: copy.tarId)
        } catch {
            storageError = true
            loadBinding()
            return false
        }
        keys.deletePending()
        pending = nil
        loadBinding()
        system.scheduleRefresh(earliest: now.addingTimeInterval(RefreshPolicy.backgroundInterval))
        return true
    }

    /// Checks a pending handover against the verified key record: adopts the key when the record
    /// names it, discards it when a later version names another key or a cancellation, and otherwise
    /// keeps it. Runs on open, on "Check now" and from the pending notice. Sends nothing.
    func resumePending() async {
        guard let p = pending, isAvailable, !isResuming, activation != .working else { return }
        guard let (_, key) = keys.loadPending(), key.publicKeyText == p.publicKey else {
            // Said next to the pending notice: the check cannot run without the key.
            pendingKeyUnreadable = true
            return
        }
        pendingKeyUnreadable = false
        isResuming = true
        defer { isResuming = false }
        let outcome = await checker.resumeHandover(licenceId: p.tarId, publicKey: p.publicKey, sentVersion: p.version)
        now = clock()
        // The holder cancelled, or a letter replaced it, while the check ran.
        guard pending == p else { return }
        switch outcome {
        case .adopted(let result, _):
            if finish(result, key: key) {
                activation = .done
                await system.requestNotificationPermission()
            } else {
                // The chain names this phone's key; it stays pending until it can be kept.
                activation = .failed(key: "letter.error.storage", reason: nil)
            }
        case .superseded:
            keys.deletePending()
            pending = nil
            activation = .failed(key: "letter.error.superseded", reason: nil)
        case .pending:
            pendingCheckedAt = now
        }
    }

    /// The holder gives up a pending handover: this phone forgets the key. If the chain already names
    /// it, the letter is used up and the Chamber has to issue a new one.
    func cancelPending() {
        keys.deletePending()
        pending = nil
    }

    func dismissLetterNotice() { letterNotice = nil }

    /// The licence a letter is for, as the confirmation names it: the number when this phone keeps that
    /// licence (verified earlier), else the id shortened in the middle.
    func letterLabel(_ text: String) -> String? {
        guard let letter = HolderLetter.parse(text) else { return nil }
        if let stored, Self.sameLicence(stored.tarId, letter.licenceId) { return stored.licence.licenceNumber }
        return Self.shortId(letter.licenceId)
    }

    /// `urn:tar:eip155.31337:9fe4…a6e0`: the network part whole, the address shortened in the middle.
    nonisolated static func shortId(_ id: String) -> String {
        guard let colon = id.lastIndex(of: ":") else { return id }
        let head = id[...colon], tail = id[id.index(after: colon)...]
        guard tail.count > 12 else { return id }
        return "\(head)\(tail.prefix(4))…\(tail.suffix(4))"
    }

    /// After a conclusive check of a bound licence: is the registered key still this phone's? Only a
    /// VERIFIED record with another key, or a cancellation, unbinds; an unreadable or missing record
    /// changes nothing (a server cannot unbind a phone by staying silent).
    private func recheckKey(_ result: VerificationResult) async {
        guard isBound, activation != .working, !isResuming, let current = stored,
              TarID.same(result.tarId, current.tarId) || result.tarId == current.tarId,
              result.verdict.isAuthentic, let mine = keys.load(tarId: current.tarId) else { return }
        let answer = await checker.holderKey(for: result)
        // The answer is about the key this phone had when the check began. An activation or a resumed
        // handover may have finished meanwhile (a new key in the Keychain) or be running now: then the
        // answer says nothing about the current key, and acting on it would delete a key the chain may
        // just have named. Judge only when the licence, the binding and the key are all unchanged.
        guard isBound, activation != .working, !isResuming,
              let latest = stored, latest.tarId == current.tarId,
              let held = keys.load(tarId: latest.tarId), held.publicKeyText == mine.publicKeyText else { return }
        switch answer {
        case .registered(let e) where e.stage == .phone && e.publicKey == held.publicKeyText:
            return
        case .registered, .cancelled:
            unbind()
            keyReplaced = true
            // "Your licence is on this phone" is no longer true.
            if activation == .done { activation = .idle }
        case .none, .unavailable, .notApplicable:
            return
        }
    }

    // MARK: - Checks

    /// On open and on coming back to the front: checks unless the last successful check is under a minute old.
    func checkOnOpenIfNeeded() async {
        now = clock()
        if pending != nil { await resumePending() }
        guard let stored, RefreshPolicy.needsCheckOnOpen(lastChecked: stored.lastChecked, now: now) else { return }
        await refresh()
    }

    /// Pull-to-refresh and "Check now". Returns true when the licence changed.
    @discardableResult
    func refresh() async -> Bool {
        if pending != nil { await resumePending() }
        guard let current = stored, isAvailable, !isChecking else { return false }
        isChecking = true
        defer { isChecking = false }
        let result = await checker.verify(tarId: current.tarId)
        let changed = apply(result, to: current)
        await recheckKey(result)
        return changed
    }

    /// The daily background check. Posts a local notification when the licence changed.
    func backgroundRefresh() async {
        if pending != nil { await resumePending() }
        guard let current = stored, isAvailable else { return }
        let result = await checker.verify(tarId: current.tarId)
        let changed = apply(result, to: current)
        await recheckKey(result)
        if changed, let next = stored {
            await system.notifyChange(number: next.licence.licenceNumber, verdict: next.lastVerdict)
        }
    }

    /// Applies a result: only a conclusive one replaces the copy (LicencaKit decides).
    private func apply(_ result: VerificationResult, to current: StoredLicence) -> Bool {
        now = clock()
        // The holder removed or replaced the licence while the check ran.
        guard stored == current else { return false }
        system.scheduleRefresh(earliest: now.addingTimeInterval(RefreshPolicy.backgroundInterval))
        guard RefreshPolicy.isConclusive(result.verdict) else {
            lastFailure = result
            return false
        }
        let (next, changed) = current.updated(with: result)
        do {
            try files.save(next)
            storageError = false
        } catch {
            storageError = true
        }
        stored = next
        lastFailure = nil
        if changed { changedTo = next.lastVerdict }
        return changed
    }
}
