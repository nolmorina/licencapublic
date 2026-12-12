import Foundation

/// What a scanned QR code or typed text names. Classified without any network access.
public enum ScannedInput: Sendable, Hashable {
    /// A TAR id, from a bare id or a verification link (`…/v/<id>`, `…/certificate/<id>`).
    /// `link` is the URL it came from, if any. The id keeps its spelling (only the `urn:tar:eip155.`
    /// prefix and a `0X` are normalised), because a Registry looks ids up as exact strings.
    case tarID(String, link: URL?)
    /// A licence number ("OIK-100001", "OMK-100001"), from a bare number or a short link (`…/n/<number>`).
    case licenceNumber(String, link: URL?)
    case unrecognised
}

/// Classifies scanned or typed text. Pure: no network.
///
/// Accepts, case- and whitespace-tolerant: a full verification link (any host; the check always
/// runs against the app's pinned environment), a short link, a bare TAR id with or without `0x`,
/// and a bare licence number (`oik-100001`, `OIK 100001`, `OIK100001`, `OIK–100001`).
public enum LinkParser {
    public static func classify(_ text: String) -> ScannedInput {
        let t = text.trimmingCharacters(in: JSONValue.jsWhitespace)
        if t.isEmpty { return .unrecognised }
        if let id = normaliseTarID(t) { return .tarID(id, link: nil) }
        if let n = normaliseLicenceNumber(t) { return .licenceNumber(n, link: nil) }
        guard t.contains("/") else { return .unrecognised }
        let hasScheme = t.range(of: "^[A-Za-z][A-Za-z0-9+.-]*://", options: .regularExpression) != nil
        guard let components = URLComponents(string: hasScheme ? t : "https://" + t),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https"
        else { return .unrecognised }
        let segments = components.percentEncodedPath.split(separator: "/").map(String.init)
        let link = hasScheme ? URL(string: t) : nil
        var i = segments.count - 2
        while i >= 0 {
            let name = segments[i].lowercased()
            let value = segments[i + 1].removingPercentEncoding ?? segments[i + 1]
            if name == "v" || name == "certificate", let id = normaliseTarID(value) { return .tarID(id, link: link) }
            if name == "n", let n = normaliseLicenceNumber(value) { return .licenceNumber(n, link: link) }
            i -= 1
        }
        if let number = components.queryItems?.first(where: { $0.name == "number" })?.value, let n = normaliseLicenceNumber(number) {
            return .licenceNumber(n, link: link)
        }
        return .unrecognised
    }

    /// The licence number a verification link `…/v/<id>?n=<number>` holds its check to, or nil when
    /// the text is no such link or `n` is absent, repeated or blank. As the website reads it
    /// (`src/app/v/[id]/page.tsx`): trimmed, upper case, at most 32 characters, and NOT checked
    /// for form, so a malformed `n` holds the check to a number no licence carries (the answer is
    /// then `unverifiable`, as on the web).
    public static func expectedNumber(_ text: String) -> String? {
        let t = text.trimmingCharacters(in: JSONValue.jsWhitespace)
        guard case .tarID = classify(t), t.contains("/") else { return nil }
        let hasScheme = t.range(of: "^[A-Za-z][A-Za-z0-9+.-]*://", options: .regularExpression) != nil
        guard let components = URLComponents(string: hasScheme ? t : "https://" + t) else { return nil }
        let segments = components.percentEncodedPath.split(separator: "/").map(String.init)
        // The same segment `classify` takes the id from: the last `v` or `certificate` before an id.
        var i = segments.count - 2
        var isVerdictPage = false
        while i >= 0 {
            let name = segments[i].lowercased()
            let value = segments[i + 1].removingPercentEncoding ?? segments[i + 1]
            if name == "v" || name == "certificate", normaliseTarID(value) != nil {
                isVerdictPage = name == "v"
                break
            }
            i -= 1
        }
        guard isVerdictPage else { return nil }
        // Decoded as URLSearchParams decodes it on the web: `+` is a space.
        let values = (components.percentEncodedQueryItems ?? [])
            .filter { ($0.name.replacingOccurrences(of: "+", with: "%20").removingPercentEncoding ?? $0.name) == "n" }
        guard values.count == 1, let encoded = values[0].value,
              let raw = encoded.replacingOccurrences(of: "+", with: "%20").removingPercentEncoding
        else { return nil }
        let n = raw.trimmingCharacters(in: JSONValue.jsWhitespace).uppercased()
        return n.isEmpty ? nil : String(n.prefix(32))
    }

    /// A TAR id with its `urn:tar:eip155.` prefix in lower case and `0X` as `0x`; nil when the
    /// result is not a TAR id.
    public static func normaliseTarID(_ text: String) -> String? {
        let t = text.trimmingCharacters(in: JSONValue.jsWhitespace)
        let prefix = "urn:tar:eip155."
        guard t.count > prefix.count, t.prefix(prefix.count).lowercased() == prefix else { return nil }
        var rest = String(t.dropFirst(prefix.count))
        if let colon = rest.firstIndex(of: ":") {
            let after = rest.index(after: colon)
            if rest[after...].hasPrefix("0X") { rest.replaceSubrange(after..<rest.index(after, offsetBy: 2), with: "0x") }
        }
        let id = prefix + rest
        return TarID.isTarID(id) ? id : nil
    }

    /// "OIK-100001" from `oik-100001`, `OIK 100001`, `OIK100001`, `OIK–100001`; nil otherwise.
    public static func normaliseLicenceNumber(_ text: String) -> String? {
        let dashes: [Unicode.Scalar] = ["\u{2010}", "\u{2011}", "\u{2012}", "\u{2013}", "\u{2014}", "\u{2212}"]
        let s = text.uppercased().unicodeScalars
            .filter { !$0.properties.isWhitespace }
            .map { dashes.contains($0) ? Unicode.Scalar("-") : $0 }
        var t = String(String.UnicodeScalarView(s))
        for issuer in Issuer.list where t.hasPrefix(issuer.numberPrefix) && !t.hasPrefix(issuer.numberPrefix + "-") {
            t = issuer.numberPrefix + "-" + t.dropFirst(issuer.numberPrefix.count)
        }
        return Issuer.isLicenceNumber(t) ? t : nil
    }
}
