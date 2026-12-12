import Foundation

/// A JSON text could not be parsed (JavaScript's `SyntaxError` from `JSON.parse`).
public struct JSONSyntaxError: Error, Sendable, Equatable {
    public let offset: Int
}

/// A strict RFC 8259 parser with the semantics of JavaScript's `JSON.parse`: numbers become
/// `Double`, a repeated key keeps its last value, `\ud800`-style unpaired surrogates are kept as
/// `JSONValue.invalidString`. It reads UTF-16 code units, as JavaScript does.
public enum JSONParser {
    /// Parses a JSON text. `stripByteOrderMark` mirrors `Response.json()`, whose UTF-8 decoding
    /// drops a leading BOM; `JSON.parse` itself does not.
    public static func parse(_ text: String, stripByteOrderMark: Bool = false) throws(JSONSyntaxError) -> JSONValue {
        var units = Array(text.utf16)
        if stripByteOrderMark, units.first == 0xFEFF { units.removeFirst() }
        var p = Parser(units: units)
        p.skipWhitespace()
        let value = try p.value(depth: 0)
        p.skipWhitespace()
        guard p.i == units.count else { throw JSONSyntaxError(offset: p.i) }
        return value
    }

    /// Parses UTF-8 bytes as a fetch response body (`await res.json()`): invalid UTF-8 becomes
    /// U+FFFD and a leading BOM is dropped.
    public static func parse(responseBody data: Data) throws(JSONSyntaxError) -> JSONValue {
        try parse(String(decoding: data, as: UTF8.self), stripByteOrderMark: true)
    }

    private struct Parser {
        let units: [UInt16]
        var i = 0
        static let maxDepth = 512

        mutating func skipWhitespace() {
            while i < units.count, [0x20, 0x09, 0x0A, 0x0D].contains(units[i]) { i += 1 }
        }

        func fail() -> JSONSyntaxError { JSONSyntaxError(offset: i) }

        mutating func expect(_ literal: String) throws(JSONSyntaxError) {
            for u in literal.utf16 {
                guard i < units.count, units[i] == u else { throw fail() }
                i += 1
            }
        }

        mutating func value(depth: Int) throws(JSONSyntaxError) -> JSONValue {
            guard depth < Self.maxDepth, i < units.count else { throw fail() }
            switch units[i] {
            case 0x7B: return try object(depth: depth)
            case 0x5B: return try array(depth: depth)
            case 0x22: return try string()
            case 0x74: try expect("true"); return .bool(true)
            case 0x66: try expect("false"); return .bool(false)
            case 0x6E: try expect("null"); return .null
            case 0x2D, 0x30...0x39: return try number()
            default: throw fail()
            }
        }

        mutating func object(depth: Int) throws(JSONSyntaxError) -> JSONValue {
            i += 1
            var obj = JSONObject()
            skipWhitespace()
            if i < units.count, units[i] == 0x7D { i += 1; return .object(obj) }
            while true {
                skipWhitespace()
                guard i < units.count, units[i] == 0x22 else { throw fail() }
                let key: String
                var malformed = false
                switch try string() {
                case .string(let s): key = s
                case .invalidString(let s): key = s; malformed = true
                default: throw fail()
                }
                skipWhitespace()
                guard i < units.count, units[i] == 0x3A else { throw fail() }
                i += 1
                skipWhitespace()
                obj.set(key, try value(depth: depth + 1), keyIsMalformed: malformed)
                skipWhitespace()
                guard i < units.count else { throw fail() }
                if units[i] == 0x2C { i += 1; continue }
                if units[i] == 0x7D { i += 1; return .object(obj) }
                throw fail()
            }
        }

        mutating func array(depth: Int) throws(JSONSyntaxError) -> JSONValue {
            i += 1
            var items: [JSONValue] = []
            skipWhitespace()
            if i < units.count, units[i] == 0x5D { i += 1; return .array(items) }
            while true {
                skipWhitespace()
                items.append(try value(depth: depth + 1))
                skipWhitespace()
                guard i < units.count else { throw fail() }
                if units[i] == 0x2C { i += 1; continue }
                if units[i] == 0x5D { i += 1; return .array(items) }
                throw fail()
            }
        }

        mutating func hex4() throws(JSONSyntaxError) -> UInt16 {
            guard i + 4 <= units.count else { throw fail() }
            var v: UInt16 = 0
            for _ in 0..<4 {
                let u = units[i]
                let d: UInt16
                switch u {
                case 0x30...0x39: d = u - 0x30
                case 0x41...0x46: d = u - 0x41 + 10
                case 0x61...0x66: d = u - 0x61 + 10
                default: throw fail()
                }
                v = v << 4 | d
                i += 1
            }
            return v
        }

        mutating func string() throws(JSONSyntaxError) -> JSONValue {
            i += 1
            var out: [UInt16] = []
            while true {
                guard i < units.count else { throw fail() }
                let u = units[i]
                if u == 0x22 { i += 1; break }
                if u < 0x20 { throw fail() }
                if u == 0x5C {
                    i += 1
                    guard i < units.count else { throw fail() }
                    let e = units[i]
                    i += 1
                    switch e {
                    case 0x22: out.append(0x22)
                    case 0x5C: out.append(0x5C)
                    case 0x2F: out.append(0x2F)
                    case 0x62: out.append(0x08)
                    case 0x66: out.append(0x0C)
                    case 0x6E: out.append(0x0A)
                    case 0x72: out.append(0x0D)
                    case 0x74: out.append(0x09)
                    case 0x75: out.append(try hex4())
                    default: throw fail()
                    }
                } else {
                    out.append(u)
                    i += 1
                }
            }
            let text = String(decoding: out, as: UTF16.self)
            return Self.wellFormed(out) ? .string(text) : .invalidString(text)
        }

        static func wellFormed(_ units: [UInt16]) -> Bool {
            var k = 0
            while k < units.count {
                let u = units[k]
                if UTF16.isLeadSurrogate(u) {
                    guard k + 1 < units.count, UTF16.isTrailSurrogate(units[k + 1]) else { return false }
                    k += 2
                } else if UTF16.isTrailSurrogate(u) {
                    return false
                } else {
                    k += 1
                }
            }
            return true
        }

        mutating func number() throws(JSONSyntaxError) -> JSONValue {
            let start = i
            func isDigit(_ u: UInt16) -> Bool { u >= 0x30 && u <= 0x39 }
            if units[i] == 0x2D { i += 1 }
            guard i < units.count, isDigit(units[i]) else { throw fail() }
            if units[i] == 0x30 {
                i += 1
            } else {
                while i < units.count, isDigit(units[i]) { i += 1 }
            }
            if i < units.count, units[i] == 0x2E {
                i += 1
                guard i < units.count, isDigit(units[i]) else { throw fail() }
                while i < units.count, isDigit(units[i]) { i += 1 }
            }
            if i < units.count, units[i] == 0x65 || units[i] == 0x45 {
                i += 1
                if i < units.count, units[i] == 0x2B || units[i] == 0x2D { i += 1 }
                guard i < units.count, isDigit(units[i]) else { throw fail() }
                while i < units.count, isDigit(units[i]) { i += 1 }
            }
            let text = String(decoding: units[start..<i], as: UTF16.self)
            // Double(String) rounds correctly, like JavaScript; overflow gives ±infinity, as in JS.
            guard let d = Double(text) else { throw fail() }
            return .number(d)
        }
    }
}
