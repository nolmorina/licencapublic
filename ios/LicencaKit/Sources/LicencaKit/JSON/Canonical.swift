import CryptoKit
import Foundation

/// Why a value has no RFC 8785 form. The TypeScript `canonicalize` throws for the same values.
public enum CanonicalizationError: Error, Sendable, Equatable {
    case nonFiniteNumber
    case loneSurrogate
    /// `undefined`: a payload that is missing altogether.
    case missingValue
}

/// RFC 8785 (JCS) canonicalisation and the SHA-256 checksum the contracts hold.
///
/// checksum = SHA-256(UTF-8(JCS(payload))), as lower-case `0x` hex.
public enum Canonical {
    /// The RFC 8785 form of a JSON value: members sorted by UTF-16 code units, no whitespace,
    /// numbers as ECMAScript prints them, strings as `JSON.stringify` escapes them.
    public static func canonicalize(_ value: JSONValue) throws(CanonicalizationError) -> String {
        var out = ""
        try write(value, into: &out)
        return out
    }

    /// `canonicalize(undefined)`: a missing payload has no canonical form.
    public static func canonicalize(_ value: JSONValue?) throws(CanonicalizationError) -> String {
        guard let value else { throw .missingValue }
        return try canonicalize(value)
    }

    /// SHA-256 of a string's UTF-8 bytes, as lower-case `0x` hex.
    public static func sha256Hex(_ text: String) -> String {
        "0x" + SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    public struct Digest: Sendable, Equatable {
        public let canonical: String
        public let checksum: String
        public let bytes: Int
    }

    public static func digest(_ value: JSONValue?) throws(CanonicalizationError) -> Digest {
        let c = try canonicalize(value)
        return Digest(canonical: c, checksum: sha256Hex(c), bytes: c.utf8.count)
    }

    /// Checksums are compared without regard to letter case (the Registry prints upper, RPC lower).
    /// Nil or empty never matches.
    public static func sameChecksum(_ a: String?, _ b: String?) -> Bool {
        guard let a, let b, !a.isEmpty, !b.isEmpty else { return false }
        return exactlyEqual(a.lowercased(), b.lowercased())
    }

    private static func write(_ value: JSONValue, into out: inout String) throws(CanonicalizationError) {
        switch value {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .number(let d):
            guard d.isFinite else { throw .nonFiniteNumber }
            out += ECMAScriptNumber.format(d)
        case .string(let s): writeString(s, into: &out)
        case .invalidString: throw .loneSurrogate
        case .array(let items):
            out += "["
            for (n, item) in items.enumerated() {
                if n > 0 { out += "," }
                try write(item, into: &out)
            }
            out += "]"
        case .object(let obj):
            let sorted = obj.members.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }
            out += "{"
            for (n, m) in sorted.enumerated() {
                if n > 0 { out += "," }
                if m.keyIsMalformed { throw .loneSurrogate }
                writeString(m.key, into: &out)
                out += ":"
                try write(m.value, into: &out)
            }
            out += "}"
        }
    }

    /// `JSON.stringify` of a well-formed string.
    static func writeString(_ s: String, into out: inout String) {
        out += "\""
        for scalar in s.unicodeScalars {
            switch scalar.value {
            case 0x22: out += "\\\""
            case 0x5C: out += "\\\\"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x00..<0x20: out += String(format: "\\u%04x", scalar.value)
            default: out.unicodeScalars.append(scalar)
            }
        }
        out += "\""
    }
}

/// ECMAScript's Number::toString for finite numbers (the form JCS requires).
public enum ECMAScriptNumber {
    public static func format(_ value: Double) -> String {
        precondition(value.isFinite)
        if value == 0 { return "0" }
        if value < 0 { return "-" + format(-value) }
        // Swift's description is the shortest representation that round-trips, as ECMAScript requires.
        let text = value.description
        var mantissa = Substring(text)
        var exponent = 0
        if let e = text.firstIndex(where: { $0 == "e" || $0 == "E" }) {
            mantissa = text[..<e]
            exponent = Int(text[text.index(after: e)...]) ?? 0
        }
        let parts = mantissa.split(separator: ".", omittingEmptySubsequences: false)
        let intPart = String(parts[0])
        let fracPart = parts.count > 1 ? String(parts[1]) : ""
        var digits = Array(intPart + fracPart)
        var n = intPart.count + exponent
        while digits.count > 1, digits.first == "0" { digits.removeFirst(); n -= 1 }
        while digits.count > 1, digits.last == "0" { digits.removeLast() }
        let k = digits.count
        let s = String(digits)
        if k <= n && n <= 21 {
            return s + String(repeating: "0", count: n - k)
        }
        if 0 < n && n <= 21 {
            return String(digits[0..<n]) + "." + String(digits[n...])
        }
        if -6 < n && n <= 0 {
            return "0." + String(repeating: "0", count: -n) + s
        }
        let e = n - 1
        let sign = e < 0 ? "-" : "+"
        if k == 1 { return s + "e" + sign + String(abs(e)) }
        return String(digits[0]) + "." + String(digits[1...]) + "e" + sign + String(abs(e))
    }
}
