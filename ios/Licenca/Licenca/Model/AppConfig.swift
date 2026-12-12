import Foundation
import LicencaKit

/// Which network this build checks against. Decided by the build, never switchable in the app:
/// Debug builds use the local test chain only; Release builds use Etherlink mainnet only (currently
/// not configured, so the app shows "not available yet" and checks nothing; it never falls back).
///
/// Debug only: the web app's address of the local environment can be set (Settings, Developer, or
/// the launch argument `-LicencaLocalBaseURL http://192.168.x.y:3000`) so a real iPhone reaches the
/// Mac on the LAN. It is applied with `LicencaEnvironment.with(baseURL:)`: the pinned chain id and
/// Chamber wallets never change with it. Takes effect at the next launch. Compiled out of Release.
enum AppConfig {
    /// Read once per launch, so a changed Debug address applies to everything at the next launch.
    static let environment: LicencaEnvironment = {
        #if DEBUG
        if let base = localBaseURL { return LicencaEnvironment.local.with(baseURL: base) }
        return .local
        #else
        return .production
        #endif
    }()

    #if DEBUG
    /// The user default that holds the Debug base URL (also settable as a launch argument).
    static let localBaseURLKey = "LicencaLocalBaseURL"

    /// The Debug base URL of the local environment, when one is set and valid.
    static var localBaseURL: URL? {
        UserDefaults.standard.string(forKey: localBaseURLKey).flatMap(validBaseURL)
    }

    /// `http` or `https` with a host, nothing after the port but an optional "/"; nil otherwise.
    static func validBaseURL(_ text: String) -> URL? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: t), let scheme = c.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = c.host, !host.isEmpty, c.user == nil, c.password == nil, c.query == nil, c.fragment == nil,
              c.path.isEmpty || c.path == "/" else { return nil }
        var out = URLComponents()
        out.scheme = scheme
        out.host = host
        out.port = c.port
        return out.url
    }

    /// Saves (or with nil/empty clears) the Debug base URL. False when the text is not a valid URL.
    @discardableResult
    static func setLocalBaseURL(_ text: String?) -> Bool {
        guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            UserDefaults.standard.removeObject(forKey: localBaseURLKey)
            return true
        }
        guard let url = validBaseURL(text) else { return false }
        UserDefaults.standard.set(url.absoluteString, forKey: localBaseURLKey)
        return true
    }
    #endif

    /// The identifier of the daily background check (also in Info.plist).
    static let refreshTaskID = "org.example.licenca.refresh"

    /// Localisation key of the environment's display name.
    static func networkNameKey(_ env: LicencaEnvironment) -> String {
        env.chainId == LicencaEnvironment.local.chainId ? "settings.network.local" : "settings.network.production"
    }
}

/// What the screens need from the verifier. `LicenceVerifier` conforms; tests pass a fake.
protocol LicenceChecking: Sendable {
    var environment: LicencaEnvironment { get }
    func resolve(_ input: String) async throws(LicencaError) -> String
    func verify(tarId: String) async -> VerificationResult
    /// Resolves and verifies scanned or typed text; a typed number must be the verified licence's number.
    func verify(scanned input: String) async throws(LicencaError) -> VerificationResult
    /// The verified holder key of a licence that verified as a Chamber's own.
    func holderKey(for result: VerificationResult) async -> HolderKeyCheck
    /// The holder's presentation in a scanned `…/v/<id>?t=&s=` link, checked live. Never changes the verdict.
    func presentation(scanned text: String, result: VerificationResult) async -> PresentationCheck
    /// Activates a holder letter: hands the licence's key over from the letter to `newKey`, calling
    /// `beforeSending` (which keeps `newKey` as pending) just before the request goes out.
    func activate(letter text: String, newKey: any HolderSigningKey, beforeSending: @Sendable (_ licenceId: String, _ version: Int) async throws -> Void) async -> LetterActivation
    /// Checks a handover sent earlier from this phone against the verified key record. Sends nothing.
    func resumeHandover(licenceId: String, publicKey: String, sentVersion: Int) async -> HandoverResumption
}

extension LicenceVerifier: LicenceChecking {}
