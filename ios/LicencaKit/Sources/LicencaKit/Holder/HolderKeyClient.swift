import Foundation

/// The holder key endpoints of the web app: the public read of a licence's key record (never
/// trusted: the caller verifies it on the chain) and the public key handover.
extension LicencaAPIClient {
    /// `GET /api/tar/<licence id>/holder-key`: the key record as stored, or nil. Throws
    /// `PayloadSourceError` when the app does not answer.
    public func fetchHolderKey(_ licenceId: String) async throws -> FetchedNotice? {
        let res: HTTPResponse
        do {
            res = try await transportSend(HTTPRequest(url: url("\(Self.tarPath(licenceId))/holder-key")))
        } catch {
            throw PayloadSourceError()
        }
        if res.status == 404 { return nil }
        if !res.isOK { throw PayloadSourceError() }
        guard let body = try? JSONParser.parse(responseBody: res.body), !body.isNull else { throw PayloadSourceError() }
        guard let record = body["record"], Self.truthy(record) else { return nil }
        return FetchedNotice(id: record["id"], version: FetchedVersion(version: record["version"], data: record["data"], checksum: record["checksum"]))
    }

    /// `POST /api/tar/<licence id>/holder-key/handover`. What became of it decides whether the new
    /// key must be kept: only `.refused` and `.notSent` prove that nothing was written. The answer's
    /// key is never used: the caller re-verifies on the chain.
    public func sendHandover(_ licenceId: String, version: Int, publicKey: String, signature: String) async -> HandoverPost {
        var o = JSONObject()
        o["version"] = .number(Double(version))
        o["publicKey"] = .string(publicKey)
        o["signature"] = .string(signature)
        guard let body = try? Canonical.canonicalize(.object(o)) else { return .notSent }
        let request = HTTPRequest(method: "POST", url: url("\(Self.tarPath(licenceId))/holder-key/handover"),
                                  headers: ["Content-Type": "application/json"], body: Data(body.utf8), timeout: 60)
        let res: HTTPResponse
        do {
            res = try await transportSend(request)
        } catch let error as URLError where HandoverPost.neverSent.contains(error.code) {
            return .notSent
        } catch {
            return .unknown("unexpected")
        }
        if res.isOK { return .accepted }
        let code = (try? JSONParser.parse(responseBody: res.body))?["error"]?.stringValue
        if let code, (400..<500).contains(res.status), HandoverPost.refusals.contains(code) { return .refused(code) }
        return .unknown(code ?? "unexpected")
    }
}

/// What became of a handover request.
public enum HandoverPost: Sendable, Hashable {
    /// The app answered 2xx: it says it wrote the phone's key (believe the chain, not this).
    case accepted
    /// The app answered with a refusal it makes before writing anything (`handover_refused`,
    /// `rate_limited`, `invalid_input`, `not_found`, `withdrawn`, ...): nothing was written.
    case refused(String)
    /// The request never left this device (no route, host or connection): nothing was written.
    case notSent
    /// Sent, but no answer that proves either way (time-out, lost connection, 5xx, an unknown code):
    /// the app may have written the phone's key.
    case unknown(String)

    /// Error codes the handover route answers only before it writes (see its route handler).
    static let refusals: Set<String> = ["handover_refused", "rate_limited", "invalid_input", "not_found", "withdrawn", "stored_record_mismatch", "not_a_licence"]

    /// URLSession failures that happen before the request is sent.
    static let neverSent: Set<URLError.Code> = [
        .badURL, .unsupportedURL, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet,
        .appTransportSecurityRequiresSecureConnection, .secureConnectionFailed, .serverCertificateUntrusted,
        .serverCertificateHasBadDate, .serverCertificateNotYetValid, .serverCertificateHasUnknownRoot,
        .clientCertificateRejected, .clientCertificateRequired, .internationalRoamingOff, .callIsActive, .dataNotAllowed,
    ]
}

/// How activating a letter ended. Nothing is bound unless it is `.activated`.
public enum LetterActivation: Sendable {
    /// The phone's key is the licence's registered key, confirmed on the chain.
    case activated(VerificationResult, HolderKeyEvidence)
    /// The text is not a holder letter's code.
    case notALetter
    /// The licence did not verify as a Chamber's own (the result says why); nothing was sent.
    case licenceNotVerified(VerificationResult)
    /// The letter's key is not the licence's current key: a newer letter replaced it, the key was
    /// cancelled, or there is no key record. Ask the Chamber.
    case letterNotCurrent
    /// The letter's key was already handed over to another phone (this letter was used).
    case alreadyUsed
    /// More than 30 days since the letter was issued.
    case expired
    /// Nothing was written: the key record or the chain could not be read, the request was never
    /// sent (`not_sent`), the app refused it (its code), or `beforeSending` failed (`storage`). The
    /// letter still works; try again. A new key made for this attempt may be discarded.
    case failed(String)
    /// The handover was sent (or may have been) but the chain does not show this phone's key yet
    /// (`code`: what the app answered, or `not_confirmed`). KEEP `newKey`: `resumeHandover` adopts it
    /// once the chain names it. The letter must not be used on another phone.
    case unconfirmed(String)
}

/// A handover sent earlier and not yet confirmed, checked again on the chain.
public enum HandoverResumption: Sendable {
    /// The verified record's latest version is `stage: "phone"` with the pending key: adopt it.
    case adopted(VerificationResult, HolderKeyEvidence)
    /// Nothing decides it yet (unreadable, the licence did not verify, or the record still at the
    /// version the handover was signed for): keep the pending key.
    case pending
    /// The verified record moved past the version the handover was signed for without naming the
    /// pending key (another phone's key, a newer letter, a cancellation). It can never be this
    /// phone's: discard the pending key.
    case superseded(HolderKeyCheck)
}

extension LicenceVerifier {
    /// The trusted issuer that anchored a verified licence, from the pinned trust anchors.
    func anchoringIssuer(_ result: VerificationResult) async -> TrustedIssuer? {
        guard result.licence != nil, let id = result.trust.issuer, case .success(let trust) = await trustAnchors() else { return nil }
        return trust.first { $0.id == id }
    }

    /// The verified holder key of a licence that verified as a Chamber's own.
    public func holderKey(for result: VerificationResult) async -> HolderKeyCheck {
        guard let issuer = await anchoringIssuer(result) else { return .notApplicable }
        let api = self.api
        let id = result.tarId
        return await LicenceVerification.checkHolderKey(
            licenceId: id, issuer: issuer, chain: chainReader, chainId: environment.chainId, nonces: deploymentIndex,
            fetch: { try await api.fetchHolderKey(id) })
    }

    /// The presentation in scanned text (`…/v/<id>?t=&s=`), checked against the licence's key. Only
    /// for a result that verified as a Chamber's own, for the same id; never changes the verdict.
    public func presentation(scanned text: String, result: VerificationResult) async -> PresentationCheck {
        guard let (id, input) = Presentations.parse(link: text), TarID.same(id, result.tarId) || id == result.tarId else { return .absent }
        if case .absent = input { return .absent }
        guard result.licence != nil, result.verdict.isAuthentic else { return .noKey }
        let key = await holderKey(for: result)
        return Presentations.verify(licenceId: id, input: input, key: key, now: clockNow())
    }

    /// Activates a holder letter on this phone: verifies the licence and the key record on the chain,
    /// checks that the letter's key is the current `stage: "letter"` key and not expired, signs the
    /// handover to `newKey` with the letter's key, calls `beforeSending` (the app keeps `newKey` as
    /// pending there; if it throws, nothing is sent), sends it, and re-verifies on the chain that the
    /// latest version is `stage: "phone"` with `newKey`. The letter's key lives only in this call.
    /// When the chain already names `newKey` (an earlier attempt from this phone that was written but
    /// not confirmed), it is `.activated` without sending anything.
    public func activate(
        letter text: String, newKey: any HolderSigningKey,
        beforeSending: @Sendable (_ licenceId: String, _ version: Int) async throws -> Void = { _, _ in }
    ) async -> LetterActivation {
        guard let (licenceId, scalar) = HolderLetter.parse(text), let letterKey = SoftwareSigningKey(privateScalar: scalar) else { return .notALetter }
        let result = await verify(tarId: licenceId)
        guard result.verdict.isAuthentic, result.licence != nil else { return .licenceNotVerified(result) }
        let key = await holderKey(for: result)
        let evidence: HolderKeyEvidence
        switch key {
        case .registered(let e): evidence = e
        case .unavailable: return .failed("unavailable")
        default: return .letterNotCurrent
        }
        let newPublic = newKey.publicKeyText
        if evidence.stage == .phone, evidence.publicKey == newPublic { return .activated(result, evidence) }
        guard evidence.publicKey == letterKey.publicKeyText else {
            return evidence.stage == .phone ? .alreadyUsed : .letterNotCurrent
        }
        if evidence.stage != .letter { return .alreadyUsed }
        if HolderLetter.expired(evidence.date, now: clockNow()) { return .expired }

        let sentVersion = evidence.proof.version
        let message = HolderLetter.handoverMessage(licenceId: licenceId, version: sentVersion, newPublicKey: newPublic)
        guard let signature = try? letterKey.sign(Data(message.utf8)) else { return .failed("unexpected") }
        do {
            try await beforeSending(licenceId, sentVersion)
        } catch {
            return .failed("storage")
        }
        let code: String
        switch await api.sendHandover(licenceId, version: sentVersion, publicKey: newPublic, signature: Base64URL.encode(signature)) {
        case .notSent: return .failed("not_sent")
        case .refused(let c): return .failed(c)
        case .accepted: code = "not_confirmed"
        case .unknown(let c): code = c
        }
        // Believe the chain, not the answer: the latest version must now be this phone's key.
        switch Self.resumption(await holderKey(for: result), publicKey: newPublic, sentVersion: sentVersion) {
        case .adopted(let now): return .activated(result, now)
        case .superseded(let check):
            if case .registered(let e) = check, e.stage == .phone { return .alreadyUsed }
            return .letterNotCurrent
        case .pending: return .unconfirmed(code)
        }
    }

    /// Finishes a handover sent earlier from this phone whose answer or confirmation was lost: reads
    /// the licence and its verified key record, and says whether the record names `publicKey` (adopt
    /// it), cannot name it any more (discard it), or cannot tell yet. Sends nothing.
    public func resumeHandover(licenceId: String, publicKey: String, sentVersion: Int) async -> HandoverResumption {
        let result = await verify(tarId: licenceId)
        guard result.verdict.isAuthentic, result.licence != nil else { return .pending }
        switch Self.resumption(await holderKey(for: result), publicKey: publicKey, sentVersion: sentVersion) {
        case .adopted(let e): return .adopted(result, e)
        case .superseded(let check): return .superseded(check)
        case .pending: return .pending
        }
    }

    enum Resumption {
        case adopted(HolderKeyEvidence)
        case superseded(HolderKeyCheck)
        case pending
    }

    /// A handover signed for `sentVersion` can only be written while that version is the latest; so a
    /// verified later version that does not name `publicKey` means it never will be.
    static func resumption(_ check: HolderKeyCheck, publicKey: String, sentVersion: Int) -> Resumption {
        switch check {
        case .registered(let e) where e.stage == .phone && e.publicKey == publicKey:
            return .adopted(e)
        case .registered(let e) where e.proof.version > sentVersion, .cancelled(let e) where e.proof.version > sentVersion:
            return .superseded(check)
        default:
            return .pending
        }
    }
}

extension Verdict {
    /// The record is a trusted Chamber's own and unaltered (the verdicts that show a licence).
    public var isAuthentic: Bool {
        switch self {
        case .valid, .notYetValid, .expired, .suspended, .revoked: true
        default: false
        }
    }
}
