import Foundation

/// A JSON value exactly as JavaScript's `JSON.parse` would hold it.
///
/// - Numbers are `Double`, like JavaScript numbers: `12345678901234567890` becomes
///   `12345678901234567000`, as it does in the browser. This matters because the checksum is taken
///   over the RFC 8785 form of the value the browser holds, not of the original text.
/// - Object members keep their keys byte for byte. Swift's `String ==` treats canonically
///   equivalent strings as equal ("ë" and "e" + U+0308); JavaScript does not, so lookups here
///   compare Unicode scalars exactly. A key repeated in the text keeps its last value, as in
///   `JSON.parse`.
/// - `invalidString` is a JSON string containing an unpaired UTF-16 surrogate escape (`"\ud800"`),
///   which a Swift `String` cannot hold. Its payload is the text with U+FFFD in place of the
///   surrogate. JCS refuses it, exactly as the TypeScript `canonicalize` does.
public enum JSONValue: Sendable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object(JSONObject)
    case invalidString(String)

    /// The member `key` of an object; nil when this is not an object or has no such member
    /// (JavaScript's `undefined`).
    public subscript(key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    /// The string, when this is a well-formed string.
    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var numberValue: Double? {
        if case .number(let d) = self { return d }
        return nil
    }

    public var objectValue: JSONObject? {
        if case .object(let o) = self { return o }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public var isNull: Bool {
        if case .null = self { return true }
        return false
    }
}

/// One member of a JSON object.
public struct JSONMember: Sendable, Hashable {
    public var key: String
    public var value: JSONValue
    /// True when the key held an unpaired surrogate escape in the text (JCS refuses it).
    public internal(set) var keyIsMalformed: Bool = false

    public init(key: String, value: JSONValue) {
        self.key = key
        self.value = value
    }
}

/// A JSON object. Keys are compared by their Unicode scalars, never by canonical equivalence.
public struct JSONObject: Sendable, Hashable, Sequence {
    public private(set) var members: [JSONMember] = []

    public init() {}

    public init(_ pairs: [(String, JSONValue)]) {
        for (k, v) in pairs { self[k] = v }
    }

    public subscript(key: String) -> JSONValue? {
        get { members.first { exactlyEqual($0.key, key) }?.value }
        set {
            if let i = members.firstIndex(where: { exactlyEqual($0.key, key) }) {
                if let newValue { members[i].value = newValue } else { members.remove(at: i) }
            } else if let newValue {
                members.append(JSONMember(key: key, value: newValue))
            }
        }
    }

    /// Sets a member parsed from text, remembering whether its key was well formed.
    mutating func set(_ key: String, _ value: JSONValue, keyIsMalformed: Bool) {
        if let i = members.firstIndex(where: { exactlyEqual($0.key, key) }) {
            members[i].value = value
            members[i].keyIsMalformed = keyIsMalformed
        } else {
            var m = JSONMember(key: key, value: value)
            m.keyIsMalformed = keyIsMalformed
            members.append(m)
        }
    }

    public var keys: [String] { members.map(\.key) }
    public var count: Int { members.count }

    public func makeIterator() -> IndexingIterator<[JSONMember]> { members.makeIterator() }
}

/// String equality as JavaScript's `===`: the same code units, not merely canonically equivalent.
@inline(__always)
func exactlyEqual(_ a: String, _ b: String) -> Bool {
    a.utf8.elementsEqual(b.utf8)
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByNilLiteral,
    ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral
{
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(nilLiteral: ()) { self = .null }
    public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSONValue)...) { self = .object(JSONObject(elements)) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
}

extension JSONValue: Codable {
    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null; return }
        if let b = try? c.decode(Bool.self) { self = .bool(b); return }
        if let d = try? c.decode(Double.self) { self = .number(d); return }
        if let s = try? c.decode(String.self) { self = .string(s); return }
        if let a = try? c.decode([JSONValue].self) { self = .array(a); return }
        if let o = try? c.decode([String: JSONValue].self) {
            self = .object(JSONObject(o.sorted { $0.key.utf16.lexicographicallyPrecedes($1.key.utf16) }.map { ($0.key, $0.value) }))
            return
        }
        throw DecodingError.dataCorruptedError(in: c, debugDescription: "Not a JSON value")
    }

    /// Stored as the JSON text it stands for, so it round-trips through any Codable store.
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let d): try c.encode(d)
        case .string(let s), .invalidString(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o):
            var dict: [String: JSONValue] = [:]
            for m in o { dict[m.key] = m.value }
            try c.encode(dict)
        }
    }
}

// MARK: - JavaScript coercions used by the TypeScript code being ported

extension JSONValue {
    /// `Number.isInteger(v)`: a finite number with no fraction. Nil for anything else.
    static func jsInteger(_ v: JSONValue?) -> Double? {
        guard case .number(let d)? = v, d.isFinite, d.rounded(.towardZero) == d else { return nil }
        return d
    }

    /// JavaScript's ToNumber, as used by `<` between a served value and a number.
    /// `nil` is `undefined`.
    static func jsToNumber(_ v: JSONValue?) -> Double {
        guard let v else { return .nan }
        switch v {
        case .null: return 0
        case .bool(let b): return b ? 1 : 0
        case .number(let d): return d
        case .string(let s): return jsStringToNumber(s)
        case .invalidString: return .nan
        case .object: return .nan
        case .array(let a): return jsStringToNumber(jsArrayToString(a))
        }
    }

    private static func jsArrayToString(_ a: [JSONValue]) -> String {
        a.map { e -> String in
            switch e {
            case .null: return ""
            case .bool(let b): return b ? "true" : "false"
            case .number(let d): return ECMAScriptNumber.format(d)
            case .string(let s), .invalidString(let s): return s
            case .object: return "[object Object]"
            case .array(let inner): return jsArrayToString(inner)
            }
        }.joined(separator: ",")
    }

    /// StringToNumber (ECMA-262 7.1.4.1.1).
    static func jsStringToNumber(_ raw: String) -> Double {
        let s = raw.trimmingCharacters(in: jsWhitespace)
        if s.isEmpty { return 0 }
        switch s {
        case "Infinity", "+Infinity": return .infinity
        case "-Infinity": return -.infinity
        default: break
        }
        let lower = s.lowercased()
        for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] where lower.hasPrefix(prefix) && s.count > 2 {
            let digits = s.dropFirst(2)
            var value = 0.0
            for ch in digits {
                guard let d = ch.hexDigitValue, d < radix else { return .nan }
                value = value * Double(radix) + Double(d)
            }
            return value
        }
        // StrDecimalLiteral: [+-] (digits [. digits] | . digits) [e [+-] digits]
        let scalars = Array(s.unicodeScalars)
        var i = 0
        func digits() -> Int {
            var n = 0
            while i < scalars.count, ("0"..."9").contains(scalars[i]) { i += 1; n += 1 }
            return n
        }
        if i < scalars.count, scalars[i] == "+" || scalars[i] == "-" { i += 1 }
        let intDigits = digits()
        var fracDigits = 0
        if i < scalars.count, scalars[i] == "." { i += 1; fracDigits = digits() }
        guard intDigits + fracDigits > 0 else { return .nan }
        if i < scalars.count, scalars[i] == "e" || scalars[i] == "E" {
            i += 1
            if i < scalars.count, scalars[i] == "+" || scalars[i] == "-" { i += 1 }
            guard digits() > 0 else { return .nan }
        }
        guard i == scalars.count else { return .nan }
        var text = s
        if text.hasSuffix(".") { text += "0" }
        if text.hasPrefix(".") || text.hasPrefix("+.") || text.hasPrefix("-.") {
            text = text.replacingOccurrences(of: ".", with: "0.", options: [], range: text.range(of: "."))
        }
        return Double(text) ?? .nan
    }

    /// WhiteSpace and LineTerminator of ECMA-262.
    static let jsWhitespace: CharacterSet = {
        var set = CharacterSet(charactersIn: "\u{9}\u{A}\u{B}\u{C}\u{D}\u{20}\u{A0}\u{FEFF}\u{2028}\u{2029}")
        set.formUnion(CharacterSet(charactersIn: "\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{202F}\u{205F}\u{3000}"))
        return set
    }()
}
