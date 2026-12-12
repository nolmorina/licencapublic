import Foundation
import Testing
import UIKit
import LicencaKit
@testable import Licenca

@MainActor
@Suite("Check")
struct CheckModelTests {
    @Test func unrecognisedTextNeverReachesTheNetwork() async {
        let checker = FakeChecker()
        let model = CheckModel(checker: checker)
        await model.check("hello world")
        #expect(model.phase == .failed(.unrecognised))
        #expect(checker.resolveCalls == 0)
        #expect(checker.verifyCalls == 0)
    }

    @Test func unknownNumberSaysSo() async {
        let model = CheckModel(checker: FakeChecker(resolve: .failure(.licenceNumberNotFound("OIK-999999"))))
        model.input = "oik 999999"
        await model.submit()
        #expect(model.phase == .failed(.numberNotFound("OIK-999999")))
    }

    @Test func lookupFailureIsNotAVerdict() async {
        let model = CheckModel(checker: FakeChecker(resolve: .failure(.lookupFailed("unexpected"))))
        await model.check("OMK-100001")
        #expect(model.phase == .failed(.lookupFailed))
        #expect(model.result == nil)
    }

    @Test func unconfiguredNetworkChecksNothing() async {
        let checker = FakeChecker(environment: .production)
        let model = CheckModel(checker: checker)
        #expect(!model.isAvailable)
        await model.check("OIK-100001")
        #expect(model.phase == .failed(.notConfigured))
        #expect(checker.resolveCalls == 0)
    }

    @Test func everyCheckIsLiveAndAnUnverifiableResultCannotBeSaved() async throws {
        let checker = FakeChecker()
        let model = CheckModel(checker: checker)
        await model.check("OIK-100001")
        await model.check("OIK-100001")
        #expect(checker.verifyCalls == 2)
        let result = try #require(model.result)
        #expect(result.verdict == .unverifiable)
        #expect(!result.isValid)
        #expect(!CheckModel.canSave(result))
        model.reset()
        #expect(model.phase == .idle)
        #expect(model.input.isEmpty)
    }

    @Test func errorMapping() {
        #expect(CheckModel.failure(for: .unrecognisedInput) == .unrecognised)
        #expect(CheckModel.failure(for: .invalidTarID) == .unrecognised)
        #expect(CheckModel.failure(for: .notConfigured) == .notConfigured)
    }
}

@MainActor
@Suite("Saved licence")
struct HolderStoreTests {
    private func store(_ stored: StoredLicence?, now: Date = Fixtures.now) -> (HolderStore, FakeChecker, RecordingSystem, MemoryFiles) {
        let checker = FakeChecker()
        let system = RecordingSystem()
        let files = MemoryFiles(stored)
        let store = HolderStore(checker: checker, files: files, system: system, keys: MemoryKeys(), clock: { now })
        return (store, checker, system, files)
    }

    @Test func anInconclusiveResultIsNeverStored() async {
        let (store, _, system, files) = store(nil)
        let saved = await store.save(await Fixtures.inconclusive())
        #expect(!saved)
        #expect(store.stored == nil)
        #expect(files.current == nil)
        #expect(system.permissionRequests == 0)
    }

    @Test func copyCheckedSecondsAgoIsValidAndNotRecheckedOnOpen() async {
        let (store, checker, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now.addingTimeInterval(-30)))
        #expect(store.displayState == .verified(.valid))
        await store.checkOnOpenIfNeeded()
        #expect(checker.verifyCalls == 0)
    }

    @Test func copyOlderThanAMinuteIsCheckedOnOpen() async {
        let (store, checker, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now.addingTimeInterval(-120)))
        await store.checkOnOpenIfNeeded()
        #expect(checker.verifyCalls == 1)
    }

    @Test func failedCheckKeepsTheCopyAndSaysSo() async {
        let checked = Fixtures.now.addingTimeInterval(-2 * 86_400)
        let (store, _, system, files) = store(Fixtures.stored(lastChecked: checked))
        let changed = await store.refresh()
        #expect(!changed)
        #expect(store.lastFailure?.reason == .notConfigured)
        #expect(store.stored?.lastChecked == checked)
        #expect(files.current?.lastChecked == checked)
        #expect(system.scheduled.count == 1)
        #expect(system.notifications.isEmpty)
    }

    @Test func staleCopyIsNeverShownAsValid() {
        let (store, _, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now.addingTimeInterval(-8 * 86_400)))
        #expect(store.displayState == .notCheckedRecently)
        #expect(store.displayState?.isValid == false)
        let look = HolderLook(.notCheckedRecently)
        #expect(look.muted)
        #expect(look.tone == .neutral)
    }

    @Test func pastItsEndDateItIsExpiredEvenOffline() {
        let licence = Fixtures.licence(validFrom: "2020-01-01", validUntil: "2026-11-24")
        let (store, _, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now.addingTimeInterval(-3600), licence: licence))
        #expect(store.displayState == .expired)
    }

    @Test func withdrawnIsGreyedAndNotValid() {
        let look = HolderLook(.verified(.withdrawn))
        #expect(look.muted)
        #expect(!RefreshPolicy.DisplayState.verified(.withdrawn).isValid)
    }

    @Test func removeClearsTheFileAndTheBackgroundCheck() {
        let (store, _, system, files) = store(Fixtures.stored(lastChecked: Fixtures.now))
        store.remove()
        #expect(store.stored == nil)
        #expect(files.current == nil)
        #expect(system.cancels == 1)
    }

    @Test func theQRCodeIsTheVerificationLink() {
        let (store, _, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now))
        #expect(store.verificationLink?.absoluteString == "http://localhost:3000/v/\(Fixtures.tarId)")
        #expect(QRGenerator.image(for: store.verificationLink!.absoluteString) != nil)
    }

    @Test func aGeneratedQRCodeReadsBackFromAPhoto() async throws {
        let link = "http://localhost:3000/v/\(Fixtures.tarId)"
        let image = try #require(QRGenerator.image(for: link))
        // Like a photo of a printed code: the code on a larger white page.
        let page = UIGraphicsImageRenderer(size: CGSize(width: 900, height: 1200)).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 900, height: 1200))
            UIImage(cgImage: image).draw(in: CGRect(x: 150, y: 300, width: 600, height: 600))
        }
        let data = try #require(page.pngData())
        #expect(await QRReader.firstQRCode(in: data) == link)
        #expect(await QRReader.firstQRCode(in: try #require(UIImage(systemName: "star")?.pngData())) == nil)
    }

    @Test func fileStoreRoundTripsWithProtection() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let files = LicenceFileStore(url: dir.appendingPathComponent("holder-licence.json"))
        let copy = Fixtures.stored(lastChecked: Fixtures.now)
        try files.save(copy)
        #expect(try files.load() == copy)
        try files.delete()
        #expect(try files.load() == nil)
        try? FileManager.default.removeItem(at: dir)
    }
}

@MainActor
@Suite("Language and look")
struct LocalizerTests {
    private func localizer(_ language: AppLanguage) -> Localizer {
        let defaults = UserDefaults(suiteName: "licenca.tests.\(UUID().uuidString)")!
        let loc = Localizer(defaults: defaults)
        loc.language = language
        return loc
    }

    @Test func englishAndAlbanianWordingMatchTheWebsite() {
        let en = localizer(.en)
        #expect(en.verdict(.valid) == "Valid licence")
        #expect(en.t("action.showEvidence") == "Show the evidence")
        let sq = localizer(.sq)
        #expect(sq.verdict(.valid) == "Licencë e vlefshme")
        #expect(sq.t("action.checkAnother") == "Verifiko një licencë tjetër")
        #expect(sq.t("brand.demoNotice").hasPrefix("Demonstrim i përgatitur"))
    }

    @Test func placeholdersAreFilled() {
        let en = localizer(.en)
        #expect(en.t("check.error.notFoundTitle", ["number": "OIK-999999"]) == "No licence with the number OIK-999999")
    }

    @Test func datesAreLongAndInKosovoTime() {
        #expect(localizer(.en).day("2026-11-24") == "24 November 2026")
        #expect(localizer(.sq).day("2026-11-24") == "24 nëntor 2026")
        // 23:30 UTC on 24 November is already 25 November in Kosovo.
        #expect(localizer(.en).eventDay("2026-11-24T23:30:00Z") == "25 November 2026")
    }

    @Test func everyKeyExistsInBothLanguages() throws {
        let enURL = try #require(Bundle.main.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: "en"))
        let sqURL = try #require(Bundle.main.url(forResource: "Localizable", withExtension: "strings", subdirectory: nil, localization: "sq"))
        let en = try #require(NSDictionary(contentsOf: enURL) as? [String: String])
        let sq = try #require(NSDictionary(contentsOf: sqURL) as? [String: String])
        #expect(Set(en.keys) == Set(sq.keys))
        for verdict in Verdict.allCases {
            #expect(en["verdict.\(verdict.rawValue)"] != nil)
            #expect(sq["verdictDetail.\(verdict.rawValue)"] != nil)
        }
        for reason in VerdictReason.allCases where reason != .ok {
            #expect(en["reason.\(reason.rawValue)"] != nil, "reason.\(reason.rawValue)")
        }
    }

    @Test func tonesMatchTheWebsite() {
        #expect(Verdict.valid.tone == .valid)
        #expect(Verdict.suspended.tone == .caution)
        #expect(Verdict.expired.tone == .caution)
        #expect(Verdict.revoked.tone == .danger)
        #expect(Verdict.tampered.tone == .danger)
        #expect(Verdict.unverifiable.tone == .neutral)
        #expect(!Verdict.unverifiable.describesLicence)
    }
}

@MainActor
@Suite("My licence: the holder letter")
struct HolderBindingTests {
    private func store(_ stored: StoredLicence? = nil) -> (HolderStore, FakeChecker, MemoryKeys, MemoryFiles) {
        let checker = FakeChecker()
        let keys = MemoryKeys()
        let files = MemoryFiles(stored)
        let now = Fixtures.now
        return (HolderStore(checker: checker, files: files, system: RecordingSystem(), keys: keys, clock: { now }), checker, keys, files)
    }

    /// Activates with the chain confirming the key the store made.
    private func activated() async -> (HolderStore, FakeChecker, MemoryKeys, MemoryFiles) {
        let (store, checker, keys, files) = store()
        // The fake answers "activated" for whatever key the store offers; the evidence names it after the call.
        checker.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: "set-below", stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        return (store, checker, keys, files)
    }

    @Test func activationBindsTheLicenceAndKeepsTheKeyOnlyAfterTheChainConfirms() async throws {
        let (store, checker, keys, files) = await activated()
        #expect(store.activation == .done)
        #expect(store.isBound)
        #expect(files.current?.tarId == Fixtures.tarId)
        let saved = try #require(keys.stored)
        #expect(saved.tarId == Fixtures.tarId)
        #expect(checker.activatedWith == [saved.publicKey])
    }

    @Test func aFailedActivationChangesNothing() async {
        for outcome: LetterActivation in [.notALetter, .alreadyUsed, .expired, .letterNotCurrent, .failed("handover_refused"), .failed("not_sent"), .licenceNotVerified(await Fixtures.inconclusive())] {
            let (store, checker, keys, files) = store()
            checker.answer(activation: outcome)
            await store.activate(letter: Fixtures.letter())
            #expect(!store.isBound)
            #expect(keys.stored == nil)
            #expect(files.current == nil)
            #expect(keys.pendingStored == nil)
            #expect(store.pending == nil)
            if case .failed = store.activation {} else { Issue.record("\(outcome): \(store.activation)") }
        }
    }

    @Test func refreshKeepsTheBindingWhileTheRegisteredKeyIsThisPhones() async throws {
        let (store, checker, keys, _) = await activated()
        let mine = try #require(keys.stored?.publicKey)
        checker.answer(Fixtures.valid())
        checker.answer(key: .registered(Fixtures.keyEvidence(publicKey: mine, stage: .phone)))
        await store.refresh()
        #expect(store.isBound)
        #expect(!store.keyReplaced)
        // Unreadable or missing key record: nothing is unbound (a silent server cannot unbind a phone).
        for answer: HolderKeyCheck in [.unavailable, .none] {
            checker.answer(key: answer)
            await store.refresh()
            #expect(store.isBound)
        }
    }

    @Test func aNewLetterOrACancellationUnbindsThisPhone() async throws {
        for answer: HolderKeyCheck in [
            .registered(Fixtures.keyEvidence(publicKey: SoftwareSigningKey().publicKeyText, stage: .letter)),
            .registered(Fixtures.keyEvidence(publicKey: SoftwareSigningKey().publicKeyText, stage: .phone)),
            .cancelled(Fixtures.keyEvidence(publicKey: nil, stage: .cancelled)),
        ] {
            let (store, checker, keys, files) = await activated()
            checker.answer(Fixtures.valid())
            checker.answer(key: answer)
            await store.refresh()
            #expect(!store.isBound)
            #expect(store.keyReplaced)
            #expect(keys.stored == nil)
            #expect(files.current != nil) // the licence stays, as a saved licence
        }
    }

    @Test func removingTheLicenceDeletesTheKey() async {
        let (store, _, keys, _) = await activated()
        store.remove()
        #expect(keys.stored == nil)
        #expect(!store.isBound)
    }

    @Test func savingAnotherLicenceUnbinds() async {
        let (store, _, keys, _) = await activated()
        await store.save(Fixtures.valid(tarId: "urn:tar:eip155.31337:" + String(repeating: "cd", count: 20)))
        #expect(keys.stored == nil)
        #expect(!store.isBound)
    }

    @Test func theBoundQRCodeIsAPresentationSignedByThisPhone() async throws {
        let (store, _, keys, _) = await activated()
        let link = try #require(store.presentationLink(at: Fixtures.now))
        let parsed = try #require(Presentations.parse(link: link.absoluteString))
        guard case .present(let p) = parsed.input else { Issue.record("no presentation in \(link)"); return }
        #expect(p.t == Int(Fixtures.now.timeIntervalSince1970))
        #expect(parsed.licenceId == Fixtures.tarId)
        let pub = try #require(keys.stored?.publicKey)
        let check = Presentations.verify(licenceId: parsed.licenceId, input: parsed.input,
                                         key: .registered(Fixtures.keyEvidence(publicKey: pub, stage: .phone)), now: Fixtures.now.addingTimeInterval(20))
        #expect(check == .verified(secondsAgo: 20))
        // An unbound licence shows the plain verification link.
        store.remove()
        #expect(store.presentationLink(at: Fixtures.now) == nil)
    }

    @Test func theKeychainStoreRoundTripsAndForgets() throws {
        let keys = KeychainHolderKeys()
        keys.delete()
        let key = keys.makeKey()
        try keys.save(key, tarId: Fixtures.tarId)
        #expect(keys.load(tarId: Fixtures.tarId)?.publicKeyText == key.publicKeyText)
        #expect(keys.load(tarId: "urn:tar:eip155.31337:" + String(repeating: "cd", count: 20)) == nil)
        keys.delete()
        #expect(keys.load(tarId: Fixtures.tarId) == nil)
    }

    // MARK: - A lost answer

    @Test func nothingSentSaysTheLetterStillWorks() async {
        let (store, checker, keys, _) = store()
        checker.answer(activation: .failed("not_sent"))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.notSent", reason: nil))
        #expect(keys.pendingStored == nil)
        // Keeping the pending key failed: nothing was sent either.
        keys.failing(pending: true)
        checker.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: "x", stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.keyNotKept", reason: nil))
        #expect(!store.isBound)
    }

    @Test func anUnconfirmedHandoverKeepsThePendingKeyAndIsAdoptedLater() async throws {
        let (store, checker, keys, files) = store()
        checker.answer(activation: .unconfirmed("unexpected"))
        await store.activate(letter: Fixtures.letter())
        let pending = try #require(store.pending)
        #expect(pending.tarId == Fixtures.tarId)
        #expect(pending.publicKey == checker.activatedWith.last)
        #expect(keys.pendingStored == pending)
        #expect(!store.isBound)
        #expect(files.current == nil)
        #expect(store.activation == .idle)

        // A new store (the app restarted) still knows the pending handover.
        let reopened = HolderStore(checker: checker, files: files, system: RecordingSystem(), keys: keys, clock: { Fixtures.now })
        #expect(reopened.pending == pending)

        // The register cannot tell yet: nothing changes.
        checker.answer(resumption: .pending)
        await reopened.checkOnOpenIfNeeded()
        #expect(reopened.pending == pending)
        #expect(!reopened.isBound)

        // The verified record names the pending key: adopted as this phone's key.
        checker.answer(resumption: .adopted(Fixtures.valid(), Fixtures.keyEvidence(publicKey: pending.publicKey, stage: .phone)))
        await reopened.resumePending()
        #expect(reopened.isBound)
        #expect(reopened.pending == nil)
        #expect(keys.pendingStored == nil)
        #expect(keys.stored?.publicKey == pending.publicKey)
        #expect(files.current?.tarId == Fixtures.tarId)
        #expect(reopened.activation == .done)
    }

    @Test func scanningTheSameLetterAgainReusesThePendingKey() async throws {
        let (store, checker, keys, _) = store()
        checker.answer(activation: .unconfirmed("not_confirmed"))
        await store.activate(letter: Fixtures.letter())
        let pending = try #require(store.pending)
        checker.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: pending.publicKey, stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        #expect(checker.activatedWith == [pending.publicKey, pending.publicKey])
        #expect(keys.made.count == 1)
        #expect(store.isBound)
        #expect(store.pending == nil)
        #expect(keys.stored?.publicKey == pending.publicKey)
    }

    @Test func aRefusalAfterAnEarlierUnconfirmedAttemptKeepsThePendingKey() async throws {
        let (store, checker, keys, _) = store()
        checker.answer(activation: .unconfirmed("unexpected"))
        await store.activate(letter: Fixtures.letter())
        let pending = try #require(store.pending)
        checker.answer(activation: .failed("rate_limited"))
        await store.activate(letter: Fixtures.letter())
        #expect(store.pending == pending)
        #expect(keys.pendingStored == pending)
    }

    @Test func aSupersededOrCancelledPendingKeyIsDiscarded() async throws {
        do {
            let (store, checker, keys, _) = store()
            checker.answer(activation: .unconfirmed("unexpected"))
            await store.activate(letter: Fixtures.letter())
            checker.answer(resumption: .superseded(.registered(Fixtures.keyEvidence(publicKey: SoftwareSigningKey().publicKeyText, stage: .phone))))
            await store.resumePending()
            #expect(store.pending == nil)
            #expect(keys.pendingStored == nil)
            #expect(!store.isBound)
            #expect(store.activation == .failed(key: "letter.error.superseded", reason: nil))
        }
        do {
            let (store, checker, keys, _) = store()
            checker.answer(activation: .unconfirmed("unexpected"))
            await store.activate(letter: Fixtures.letter())
            store.cancelPending()
            #expect(store.pending == nil)
            #expect(keys.pendingStored == nil)
        }
    }

    @Test func anotherLetterWaitsWhileOneIsPending() async throws {
        let (store, checker, _, _) = store()
        checker.answer(activation: .unconfirmed("unexpected"))
        await store.activate(letter: Fixtures.letter())
        let pending = try #require(store.pending)
        await store.activate(letter: Fixtures.letter(tarId: "urn:tar:eip155.31337:" + String(repeating: "cd", count: 20)))
        #expect(store.letterNotice == "letter.error.otherPending")
        #expect(store.pending == pending)
        #expect(checker.activatedWith.count == 1)
    }

    @Test func aConfirmedHandoverThatCannotBeSavedStaysPending() async throws {
        let (store, checker, keys, files) = store()
        files.failSaves(true)
        checker.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: "x", stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.storage", reason: nil))
        let pending = try #require(store.pending)
        #expect(!store.isBound)
        // The file can be written again: the next check adopts the key.
        files.failSaves(false)
        checker.answer(resumption: .adopted(Fixtures.valid(), Fixtures.keyEvidence(publicKey: pending.publicKey, stage: .phone)))
        await store.resumePending()
        #expect(store.isBound)
        #expect(keys.stored?.publicKey == pending.publicKey)
        // The key could not be kept, the file could: a saved licence, still pending.
        let (s2, c2, k2, f2) = self.store()
        k2.failing(save: true)
        c2.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: "x", stage: .phone)))
        await s2.activate(letter: Fixtures.letter())
        #expect(s2.pending != nil)
        #expect(f2.current != nil)
        #expect(!s2.isBound)
    }

    @Test func lettersAreNotDroppedSilently() async {
        let checker = FakeChecker(environment: .production)
        let store = HolderStore(checker: checker, files: MemoryFiles(), system: RecordingSystem(), keys: MemoryKeys(), clock: { Fixtures.now })
        await store.activate(letter: Fixtures.letter())
        #expect(store.letterNotice == "letter.error.unavailable")
        #expect(checker.activatedWith.isEmpty)
    }

    @Test func theConfirmationNamesTheLicence() async {
        let (store, _, _, _) = store(Fixtures.stored(lastChecked: Fixtures.now))
        #expect(store.letterLabel(Fixtures.letter()) == "OIK-100001")
        #expect(store.letterLabel(Fixtures.letter(tarId: "urn:tar:eip155.31337:" + String(repeating: "cd", count: 20))) == "urn:tar:eip155.31337:cdcd…cdcd")
        #expect(store.letterLabel("http://localhost:3000/v/\(Fixtures.tarId)") == nil)
    }

    @Test func theKeychainKeepsAPendingKeyApartFromTheFinalOne() throws {
        let keys = KeychainHolderKeys()
        keys.delete()
        keys.deletePending()
        let final = keys.makeKey(), next = keys.makeKey()
        try keys.save(final, tarId: Fixtures.tarId)
        try keys.savePending(next, PendingHandover(tarId: Fixtures.tarId, version: 3, publicKey: next.publicKeyText))
        let (p, k) = try #require(keys.loadPending())
        #expect(p == PendingHandover(tarId: Fixtures.tarId, version: 3, publicKey: next.publicKeyText))
        #expect(k.publicKeyText == next.publicKeyText)
        #expect(keys.load(tarId: Fixtures.tarId)?.publicKeyText == final.publicKeyText)
        // Saving over the final key replaces it in place.
        try keys.save(next, tarId: Fixtures.tarId)
        #expect(keys.load(tarId: Fixtures.tarId)?.publicKeyText == next.publicKeyText)
        keys.deletePending()
        #expect(keys.loadPending() == nil)
        #expect(keys.load(tarId: Fixtures.tarId) != nil)
        keys.delete()
    }

    @Test func theDebugBaseURLIsValidatedAndKeepsTheTrustModel() {
        #expect(AppConfig.validBaseURL("http://192.168.1.20:3000")?.absoluteString == "http://192.168.1.20:3000")
        #expect(AppConfig.validBaseURL(" https://mac.local/ ")?.absoluteString == "https://mac.local")
        for bad in ["", "192.168.1.20:3000", "ftp://host", "http://", "http://host/path", "http://u:p@host", "http://host?x=1", "javascript:alert(1)"] {
            #expect(AppConfig.validBaseURL(bad) == nil, "\(bad)")
        }
        let env = LicencaEnvironment.local.with(baseURL: URL(string: "http://192.168.1.20:3000")!)
        #expect(env.chainId == LicencaEnvironment.local.chainId)
        #expect(env.pinnedIssuers == LicencaEnvironment.local.pinnedIssuers)
        #expect(env.effectiveRPCURL.absoluteString == "http://192.168.1.20:3000/api/rpc")
    }
}

@MainActor
@Suite("Audit fixes (2026-11-29)")
struct AuditFixTests {
    private func store(_ stored: StoredLicence? = nil, files: MemoryFiles? = nil) -> (HolderStore, FakeChecker, MemoryKeys, MemoryFiles) {
        let checker = FakeChecker()
        let keys = MemoryKeys()
        let files = files ?? MemoryFiles(stored)
        let now = Fixtures.now
        return (HolderStore(checker: checker, files: files, system: RecordingSystem(), keys: keys, clock: { now }), checker, keys, files)
    }

    private func activated() async -> (HolderStore, FakeChecker, MemoryKeys, MemoryFiles) {
        let (store, checker, keys, files) = store()
        checker.answer(activation: .activated(Fixtures.valid(), Fixtures.keyEvidence(publicKey: "set-below", stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        return (store, checker, keys, files)
    }

    /// The letter this phone was bound with, given again: "already used on this phone", and the
    /// binding stays. Another phone's use keeps the general message.
    @Test func theSameLetterAgainOnTheBoundPhoneSaysSo() async throws {
        let (store, checker, keys, _) = await activated()
        let mine = try #require(keys.stored?.publicKey)
        checker.answer(Fixtures.valid())
        checker.answer(activation: .alreadyUsed)
        checker.answer(key: .registered(Fixtures.keyEvidence(publicKey: mine, stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.usedHere", reason: nil))
        #expect(store.isBound)
        #expect(keys.stored?.publicKey == mine)
        checker.answer(key: .registered(Fixtures.keyEvidence(publicKey: "another-phone", stage: .phone)))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.used", reason: nil))
    }

    /// Finding 4: an activation that finishes while the key record is being read must not lose its new key.
    @Test func anActivationFinishedDuringTheKeyCheckKeepsItsNewKey() async throws {
        let (store, checker, keys, _) = await activated()
        let first = try #require(keys.stored?.publicKey)
        checker.answer(Fixtures.valid())
        // While the key record is read, a new letter is activated on this phone (a new key), and the
        // chain then names that new key: the answer is not about the key the check began with.
        checker.beforeKeyAnswer { @MainActor in
            await store.activate(letter: Fixtures.letter())
            checker.answer(key: .registered(Fixtures.keyEvidence(publicKey: keys.stored?.publicKey, stage: .phone)))
        }
        await store.refresh()
        let second = try #require(keys.stored?.publicKey)
        #expect(second != first)
        #expect(store.isBound)
        #expect(!store.keyReplaced)
        #expect(store.activation == .done)
        // A later check against the new key keeps it.
        await store.refresh()
        #expect(store.isBound)
        #expect(keys.stored?.publicKey == second)
    }

    /// Finding 4: an answer about an older key never unbinds the key that replaced it.
    @Test func anOldAnswerAboutAReplacedKeyChangesNothing() async throws {
        let (store, checker, keys, _) = await activated()
        let first = try #require(keys.stored?.publicKey)
        checker.answer(Fixtures.valid())
        checker.answer(key: .registered(Fixtures.keyEvidence(publicKey: first, stage: .letter)))
        checker.beforeKeyAnswer { @MainActor in
            await store.activate(letter: Fixtures.letter())
        }
        await store.refresh()
        #expect(store.isBound)
        #expect(!store.keyReplaced)
        #expect(keys.stored != nil && keys.stored?.publicKey != first)
    }

    /// Finding 5: removing the licence also removes "Your licence is on this phone".
    @Test func removeClearsTheActivationResultAndTheLetterNotice() async {
        let (store, _, _, _) = await activated()
        #expect(store.activation == .done)
        store.remove()
        #expect(store.activation == .idle)
        #expect(store.letterNotice == nil)
        #expect(!store.storageError)
    }

    /// Finding 6a: "Try again" on a pending handover always ends with something to show.
    @Test func retryingAPendingHandoverSaysWhatHappened() async throws {
        let (store, checker, keys, files) = store()
        checker.answer(activation: .unconfirmed("unexpected"))
        await store.activate(letter: Fixtures.letter())
        let pending = try #require(store.pending)
        #expect(store.pendingCheckedAt == nil)
        // Still unconfirmed: the time of the check is kept for the screen.
        checker.answer(resumption: .pending)
        await store.resumePending()
        #expect(store.pendingCheckedAt == Fixtures.now)
        #expect(!store.pendingKeyUnreadable)
        // Confirmed, but the licence cannot be saved: said, and still pending.
        files.failSaves(true)
        checker.answer(resumption: .adopted(Fixtures.valid(), Fixtures.keyEvidence(publicKey: pending.publicKey, stage: .phone)))
        await store.resumePending()
        #expect(store.activation == .failed(key: "letter.error.storage", reason: nil))
        #expect(store.pending == pending)
        // The pending key cannot be read: said too.
        keys.deletePending()
        await store.resumePending()
        #expect(store.pendingKeyUnreadable)
        // Ending the pending handover clears both.
        store.cancelPending()
        #expect(store.pendingCheckedAt == nil)
        #expect(!store.pendingKeyUnreadable)
    }

    /// Finding 6b: a licence file that cannot be read at launch is reported, not taken as "none".
    @Test func anUnreadableFileAtLaunchIsReported() {
        let (store, _, _, _) = store(files: MemoryFiles(Fixtures.stored(lastChecked: Fixtures.now), failLoad: true))
        #expect(store.storageError)
        #expect(store.stored == nil)
    }

    /// Finding 6b: a failed write is reported, and a later successful one clears it.
    @Test func aFailedWriteIsReportedAndClearedLater() async {
        let (store, checker, _, files) = store(Fixtures.stored(lastChecked: Fixtures.now.addingTimeInterval(-120)))
        files.failSaves(true)
        checker.answer(Fixtures.valid())
        await store.refresh()
        #expect(store.storageError)
        files.failSaves(false)
        await store.refresh()
        #expect(!store.storageError)
    }

    /// Finding 12: a letter that was not taken is a one-time message like the activation's result.
    @Test func aLetterNoticeGoesOnRefreshOrLeavingTheTab() async {
        let checker = FakeChecker(environment: .production)
        let store = HolderStore(checker: checker, files: MemoryFiles(), system: RecordingSystem(), keys: MemoryKeys(), clock: { Fixtures.now })
        await store.activate(letter: Fixtures.letter())
        #expect(store.letterNotice == "letter.error.unavailable")
        store.clearActivationResult()
        #expect(store.letterNotice == nil)
    }

    /// Finding 14: with a reason line, the lead sentence does not also say "try again later".
    @Test func anUnverifiedLicenceWithAReasonUsesTheShortLead() async {
        let (store, checker, _, _) = store()
        let inconclusive = await Fixtures.inconclusive()
        checker.answer(activation: .licenceNotVerified(inconclusive))
        await store.activate(letter: Fixtures.letter())
        #expect(store.activation == .failed(key: "letter.error.licenceLead", reason: inconclusive.reason.rawValue))
    }

    /// Finding 10: a photo read after a newer check or a reset is dropped.
    @Test func aSlowPhotoNeverReplacesANewerCheck() async {
        let model = CheckModel(checker: FakeChecker())
        let token = model.beginReadingPhoto()
        #expect(model.isReadingPhoto)
        await model.check("OIK-100001")
        #expect(!model.isReadingPhoto)
        #expect(!model.finishReadingPhoto(token))
        #expect(model.result != nil)

        let afterReset = model.beginReadingPhoto()
        model.reset()
        #expect(!model.finishReadingPhoto(afterReset))
        #expect(model.phase == .idle)

        let current = model.beginReadingPhoto()
        #expect(model.finishReadingPhoto(current))
        #expect(!model.isReadingPhoto)
        model.photoHadNoCode()
        #expect(model.phase == .failed(.noCodeInPhoto))
    }
}
