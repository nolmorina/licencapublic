import Foundation
import Synchronization
import LicencaKit
@testable import Licenca

/// A checker that answers from the test. Results that LicencaKit lets the app build itself come
/// from a real `LicenceVerifier` on the unconfigured production environment (no network).
final class FakeChecker: LicenceChecking {
    let environment: LicencaEnvironment
    private struct State {
        var resolve: Result<String, LicencaError>
        var resolveCalls = 0
        var verifyCalls = 0
        /// When set, `verify(tarId:)` answers this instead of an inconclusive result.
        var result: VerificationResult?
        var key: HolderKeyCheck = .notApplicable
        var activation: LetterActivation?
        var presentation: PresentationCheck = .absent
        var activatedWith: [String] = []
        var resumption: HandoverResumption = .pending
        var resumeCalls = 0
        /// Runs inside `holderKey(for:)` before it answers (a slow network), then cleared.
        var beforeKeyAnswer: (@Sendable () async -> Void)?
    }
    private let state: Mutex<State>

    init(environment: LicencaEnvironment = .local, resolve: Result<String, LicencaError> = .success(Fixtures.tarId)) {
        self.environment = environment
        state = Mutex(State(resolve: resolve))
    }

    var resolveCalls: Int { state.withLock { $0.resolveCalls } }
    var verifyCalls: Int { state.withLock { $0.verifyCalls } }
    /// Public keys the store asked to hand over to.
    var activatedWith: [String] { state.withLock { $0.activatedWith } }
    func answer(_ result: VerificationResult?) { state.withLock { $0.result = result } }
    func answer(key: HolderKeyCheck) { state.withLock { $0.key = key } }
    func answer(activation: LetterActivation) { state.withLock { $0.activation = activation } }
    func answer(presentation: PresentationCheck) { state.withLock { $0.presentation = presentation } }
    func answer(resumption: HandoverResumption) { state.withLock { $0.resumption = resumption } }
    var resumeCalls: Int { state.withLock { $0.resumeCalls } }
    /// Delays the next key-record answer by `work`; the answer is read after it has run.
    func beforeKeyAnswer(_ work: @escaping @Sendable () async -> Void) { state.withLock { $0.beforeKeyAnswer = work } }

    func resolve(_ input: String) async throws(LicencaError) -> String {
        let r = state.withLock { s in
            s.resolveCalls += 1
            return s.resolve
        }
        return try r.get()
    }

    func verify(tarId: String) async -> VerificationResult {
        let answer = state.withLock { s in
            s.verifyCalls += 1
            return s.result
        }
        if let answer { return answer }
        return await Fixtures.inconclusive(tarId: tarId)
    }

    func verify(scanned input: String) async throws(LicencaError) -> VerificationResult {
        await verify(tarId: try await resolve(input))
    }

    func holderKey(for result: VerificationResult) async -> HolderKeyCheck {
        let work = state.withLock { s in
            defer { s.beforeKeyAnswer = nil }
            return s.beforeKeyAnswer
        }
        if let work { await work() }
        return state.withLock { $0.key }
    }

    func presentation(scanned text: String, result: VerificationResult) async -> PresentationCheck { state.withLock { $0.presentation } }

    /// Like LicenceVerifier: `beforeSending` runs for the outcomes that reach the request (a handover
    /// that was sent, refused, not sent or not confirmed), and a throw there means nothing is sent.
    func activate(letter text: String, newKey: any HolderSigningKey, beforeSending: @Sendable (_ licenceId: String, _ version: Int) async throws -> Void) async -> LetterActivation {
        let outcome = state.withLock { s in
            s.activatedWith.append(newKey.publicKeyText)
            return s.activation ?? .notALetter
        }
        switch outcome {
        case .activated, .unconfirmed, .failed:
            guard let letter = HolderLetter.parse(text) else { return .notALetter }
            do { try await beforeSending(letter.licenceId, 1) } catch { return .failed("storage") }
        default: break
        }
        return outcome
    }

    func resumeHandover(licenceId: String, publicKey: String, sentVersion: Int) async -> HandoverResumption {
        state.withLock { s in
            s.resumeCalls += 1
            return s.resumption
        }
    }
}

/// Holder keys in memory, software only.
final class MemoryKeys: HolderKeyStoring {
    private struct State {
        var key: (tarId: String, key: SoftwareSigningKey)?
        var pending: (PendingHandover, SoftwareSigningKey)?
        var failSave = false
        var failPending = false
        var made: [String] = []
    }
    private let state = Mutex(State())
    var stored: (tarId: String, publicKey: String)? { state.withLock { $0.key.map { ($0.tarId, $0.key.publicKeyText) } } }
    var pendingStored: PendingHandover? { state.withLock { $0.pending?.0 } }
    /// Public keys made by `makeKey`.
    var made: [String] { state.withLock { $0.made } }
    func failing(save: Bool = false, pending: Bool = false) { state.withLock { $0.failSave = save; $0.failPending = pending } }
    func makeKey() -> any HolderSigningKey {
        let k = SoftwareSigningKey()
        state.withLock { $0.made.append(k.publicKeyText) }
        return k
    }
    func load(tarId: String) -> (any HolderSigningKey)? { state.withLock { $0.key?.tarId == tarId ? $0.key?.key : nil } }
    func save(_ key: any HolderSigningKey, tarId: String) throws {
        guard let k = key as? SoftwareSigningKey else { throw KeychainHolderKeys.KeychainError.unsupported }
        try state.withLock {
            if $0.failSave { throw KeychainHolderKeys.KeychainError.status(-1) }
            $0.key = (tarId, k)
        }
    }
    func delete() { state.withLock { $0.key = nil } }
    func savePending(_ key: any HolderSigningKey, _ pending: PendingHandover) throws {
        guard let k = key as? SoftwareSigningKey else { throw KeychainHolderKeys.KeychainError.unsupported }
        try state.withLock {
            if $0.failPending { throw KeychainHolderKeys.KeychainError.status(-1) }
            $0.pending = (pending, k)
        }
    }
    func loadPending() -> (PendingHandover, any HolderSigningKey)? { state.withLock { $0.pending.map { ($0.0, $0.1) } } }
    func deletePending() { state.withLock { $0.pending = nil } }
}

/// Records what the holder store asks of the system.
final class RecordingSystem: HolderSystem {
    private let state = Mutex((permissionRequests: 0, notifications: [String](), scheduled: [Date](), cancels: 0))

    var permissionRequests: Int { state.withLock { $0.permissionRequests } }
    var notifications: [String] { state.withLock { $0.notifications } }
    var scheduled: [Date] { state.withLock { $0.scheduled } }
    var cancels: Int { state.withLock { $0.cancels } }

    func requestNotificationPermission() async { state.withLock { $0.permissionRequests += 1 } }
    func notifyChange(number: String, verdict: Verdict) async { state.withLock { $0.notifications.append("\(number) \(verdict.rawValue)") } }
    func scheduleRefresh(earliest: Date) { state.withLock { $0.scheduled.append(earliest) } }
    func cancelRefresh() { state.withLock { $0.cancels += 1 } }
}

/// An in-memory licence file.
final class MemoryFiles: LicenceFileStoring {
    private let state: Mutex<StoredLicence?>
    private let failing = Mutex(false)
    private let failingLoad: Bool
    init(_ initial: StoredLicence? = nil, failLoad: Bool = false) { state = Mutex(initial); failingLoad = failLoad }
    var current: StoredLicence? { state.withLock { $0 } }
    func failSaves(_ fail: Bool) { failing.withLock { $0 = fail } }
    func load() throws -> StoredLicence? {
        if failingLoad { throw CocoaError(.fileReadCorruptFile) }
        return state.withLock { $0 }
    }
    func save(_ licence: StoredLicence) throws {
        if failing.withLock({ $0 }) { throw CocoaError(.fileWriteOutOfSpace) }
        state.withLock { $0 = licence }
    }
    func delete() throws { state.withLock { $0 = nil } }
}

enum Fixtures {
    static let tarId = "urn:tar:eip155.31337:9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"

    /// A holder letter's code for `tarId` (a fresh letter key each time).
    static func letter(tarId: String = tarId) -> String {
        "http://localhost:3000/letter/\(tarId)#k=\(Base64URL.encode(SoftwareSigningKey().key.rawRepresentation))"
    }

    /// A real `unverifiable / not_configured` result, made by LicencaKit without any network.
    static func inconclusive(tarId: String = tarId) async -> VerificationResult {
        await LicenceVerifier(environment: .production).verify(tarId: tarId)
    }

    static func licence(validFrom: String = "2024-01-15", validUntil: String = "2029-01-14", status: String = "active") -> LicencePayload {
        let json = """
        {"@context":"urn:tar:eip155.31337:5fbdb2315678afecb367f032d93f642f64180aa3","@type":"NursingLicence",
         "licenceNumber":"OIK-100001","holderName":"Arta Krasniqi","profession":"nurse","status":"\(status)",
         "validFrom":"\(validFrom)","validUntil":"\(validUntil)","event":{"type":"issued","date":"2024-01-15T09:00:00Z"}}
        """
        return try! JSONDecoder().decode(LicencePayload.self, from: Data(json.utf8))
    }

    static func stored(verdict: Verdict = .valid, lastChecked: Date, licence: LicencePayload = licence()) -> StoredLicence {
        StoredLicence(tarId: tarId, version: 1, licence: licence, lastVerdict: verdict, lastChecked: lastChecked, lastChanged: lastChecked)
    }

    /// A conclusive `valid` result for the fixture licence, as LicencaKit would give.
    static func valid(tarId: String = tarId) -> VerificationResult {
        var r = VerificationResult(tarId: tarId, rpcURL: "fake://", checkedAt: now)
        r.verdict = .valid
        r.reason = .ok
        r.totalVersions = 1
        r.licence = licence()
        r.trust.issuer = .oik
        return r
    }

    static func keyEvidence(publicKey: String?, stage: HolderKeyStage, version: Int = 2) -> HolderKeyEvidence {
        HolderKeyEvidence(recordId: "urn:tar:eip155.31337:\(String(repeating: "ab", count: 20))", contract: "0x" + String(repeating: "ab", count: 20),
                          publicKey: publicKey, stage: stage, date: "2026-11-25",
                          proof: VersionProof(version: version, payload: .null, canonical: "", bytes: 0, computed: "0x", onChain: nil, registryClaim: nil, match: true),
                          deployedAtNonce: 7)
    }

    /// 2026-11-25 12:00 in Kosovo.
    static let now: Date = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = KosovoCalendar.timeZone
        return c.date(from: DateComponents(year: 2026, month: 11, day: 25, hour: 12))!
    }()
}
