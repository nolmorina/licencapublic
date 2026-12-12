import Foundation
import Observation
import LicencaKit

/// The verifier's check: scanned or typed text in, a live verdict out. Nothing is cached: every
/// check reads the chain now.
@MainActor
@Observable
final class CheckModel {
    enum Failure: Equatable, Sendable {
        /// Neither a licence number nor a link nor a TAR id.
        case unrecognised
        /// The register has no licence under this number (the prefix names the chamber).
        case numberNotFound(String)
        /// The register lookup did not answer.
        case lookupFailed
        /// This build's network is not configured.
        case notConfigured
        /// A photo held no readable QR code.
        case noCodeInPhoto
    }

    enum Phase: Equatable {
        case idle
        case checking
        case result(VerificationResult)
        case failed(Failure)
    }

    var input = ""
    private(set) var phase: Phase = .idle
    /// The holder's presentation in the scanned link (`?t=&s=`), checked after the verdict; nil
    /// while not known or when the link had none.
    private(set) var presence: PresentationCheck?
    /// A photo picked for a check is being read (an iCloud photo can take seconds).
    private(set) var isReadingPhoto = false
    @ObservationIgnored private let checker: any LicenceChecking
    @ObservationIgnored private var generation = 0

    init(checker: any LicenceChecking) {
        self.checker = checker
    }

    var isAvailable: Bool { checker.environment.isConfigured }

    var result: VerificationResult? {
        if case .result(let r) = phase { return r }
        return nil
    }

    var isChecking: Bool { phase == .checking }

    /// Checks what was typed into the field.
    func submit() async {
        await check(input)
    }

    /// Checks scanned or typed text: classified here, resolved against the register if it is a
    /// number, then verified on the device.
    func check(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // Every call supersedes a check still in flight, also when it ends at once.
        generation += 1
        let mine = generation
        presence = nil
        isReadingPhoto = false
        guard isAvailable else { phase = .failed(.notConfigured); return }
        if case .unrecognised = LinkParser.classify(trimmed) {
            phase = .failed(.unrecognised)
            return
        }
        phase = .checking
        presence = nil
        do {
            let result = try await checker.verify(scanned: trimmed)
            guard mine == generation else { return }
            phase = .result(result)
            // Shown from the holder's phone? Checked separately; it never changes the verdict.
            if result.verdict.isAuthentic, Presentations.parse(link: trimmed).map({ $0.input != .absent }) == true {
                let check = await checker.presentation(scanned: trimmed, result: result)
                guard mine == generation else { return }
                presence = check == .absent ? nil : check
            }
        } catch {
            guard mine == generation else { return }
            phase = .failed(Self.failure(for: error))
        }
    }

    /// A photo was picked: what was on screen from an earlier check goes, and a check still in
    /// flight is superseded. Returns the token `finishReadingPhoto` needs.
    func beginReadingPhoto() -> Int {
        generation += 1
        presence = nil
        phase = .idle
        isReadingPhoto = true
        return generation
    }

    /// The photo has been read. False when another check or a reset began after it was picked: its
    /// result is then dropped, so a slow photo never replaces a newer check.
    func finishReadingPhoto(_ token: Int) -> Bool {
        guard token == generation else { return false }
        isReadingPhoto = false
        return true
    }

    func photoHadNoCode() {
        generation += 1
        presence = nil
        isReadingPhoto = false
        phase = .failed(.noCodeInPhoto)
    }

    /// Back to an empty form ("Check another licence").
    func reset() {
        generation += 1
        isReadingPhoto = false
        input = ""
        phase = .idle
        presence = nil
    }

    nonisolated static func failure(for error: LicencaError) -> Failure {
        switch error {
        case .unrecognisedInput, .invalidTarID: .unrecognised
        case .licenceNumberNotFound(let n): .numberNotFound(n)
        case .lookupFailed: .lookupFailed
        case .notConfigured: .notConfigured
        }
    }

    /// True when this result may be kept as the holder's own licence (a conclusive check of a
    /// licence; nothing unverified is ever stored).
    nonisolated static func canSave(_ result: VerificationResult) -> Bool {
        StoredLicence(result: result) != nil
    }
}
