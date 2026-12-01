import Foundation

/// Untyped JSON value: every API read goes through it so a missing or mistyped field never fails a decode.
enum JSON: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    init(_ s: String?) { self = s.map { .string($0) } ?? .null }
    init(_ b: Bool) { self = .bool(b) }
    init(_ n: Int) { self = .number(Double(n)) }

    init(any: Any?) {
        switch any {
        case let n as NSNumber:
            // JSONSerialization hands booleans back as NSNumber too.
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) } else { self = .number(n.doubleValue) }
        case let s as String: self = .string(s)
        case let a as [Any]: self = .array(a.map { JSON(any: $0) })
        case let o as [String: Any]: self = .object(o.mapValues { JSON(any: $0) })
        default: self = .null
        }
    }

    static func parse(_ data: Data) -> JSON {
        guard !data.isEmpty else { return .null }
        if let obj = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) { return JSON(any: obj) }
        // hooked truncates strings with JS slice(), which can cut an emoji in half: the lone
        // surrogate escape it leaves makes JSONSerialization reject the whole document.
        guard let fixed = replacingLoneSurrogates(data),
              let obj = try? JSONSerialization.jsonObject(with: fixed, options: [.fragmentsAllowed]) else { return .null }
        return JSON(any: obj)
    }

    /// Rewrites `\uD8xx` without its low half (and a low half on its own) as `\uFFFD`; nil when there is none.
    static func replacingLoneSurrogates(_ data: Data) -> Data? {
        let b = [UInt8](data)
        var out = [UInt8]()
        out.reserveCapacity(b.count)
        var changed = false
        func unit(at i: Int) -> UInt16? {
            guard i + 5 < b.count, b[i] == 0x5C, b[i + 1] == 0x75 else { return nil }
            var v: UInt16 = 0
            for k in 2...5 {
                guard let h = hexValue(b[i + k]) else { return nil }
                v = v << 4 | h
            }
            return v
        }
        var i = 0
        while i < b.count {
            guard b[i] == 0x5C, i + 1 < b.count else { out.append(b[i]); i += 1; continue }
            guard let u = unit(at: i) else {
                // Any other escape: copy it whole, so an escaped backslash never starts a \u.
                out.append(b[i]); out.append(b[i + 1]); i += 2; continue
            }
            if (0xD800...0xDBFF).contains(u), let low = unit(at: i + 6), (0xDC00...0xDFFF).contains(low) {
                out.append(contentsOf: b[i..<(i + 12)]); i += 12
            } else if (0xD800...0xDFFF).contains(u) {
                out.append(contentsOf: Array(#"\ufffd"#.utf8)); i += 6; changed = true
            } else {
                out.append(contentsOf: b[i..<(i + 6)]); i += 6
            }
        }
        return changed ? Data(out) : nil
    }

    private static func hexValue(_ c: UInt8) -> UInt16? {
        switch c {
        case 0x30...0x39: return UInt16(c - 0x30)
        case 0x41...0x46: return UInt16(c - 0x37)
        case 0x61...0x66: return UInt16(c - 0x57)
        default: return nil
        }
    }

    var any: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n): return n == n.rounded() && abs(n) < 1e15 ? Int(n) as Any : n
        case .string(let s): return s
        case .array(let a): return a.map(\.any)
        case .object(let o): return o.mapValues(\.any)
        }
    }

    func data() throws -> Data { try JSONSerialization.data(withJSONObject: any, options: [.fragmentsAllowed]) }

    subscript(key: String) -> JSON {
        if case .object(let o) = self { return o[key] ?? .null }
        return .null
    }

    var isNull: Bool { if case .null = self { return true } else { return false } }

    var string: String? {
        switch self {
        case .string(let s): return s
        case .number(let n): return n == n.rounded() ? String(Int(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        default: return nil
        }
    }

    /// Non-empty string, or nil.
    var text: String? { string.flatMap { $0.isEmpty ? nil : $0 } }

    var double: Double? {
        switch self {
        case .number(let n): return n
        case .string(let s): return Double(s)
        case .bool(let b): return b ? 1 : 0
        default: return nil
        }
    }

    var int: Int? { double.map { Int($0) } }

    var bool: Bool {
        switch self {
        case .bool(let b): return b
        case .number(let n): return n != 0
        case .string(let s): return s == "true" || s == "1"
        default: return false
        }
    }

    var array: [JSON] { if case .array(let a) = self { return a } else { return [] } }

    var object: [String: JSON]? { if case .object(let o) = self { return o } else { return nil } }

    /// ISO-8601 string (with or without fractional seconds) or epoch milliseconds.
    var date: Date? {
        switch self {
        case .number(let n): return Date(timeIntervalSince1970: n > 1e11 ? n / 1000 : n)
        case .string(let s):
            if let n = Double(s) { return JSON.number(n).date }
            return JSON.isoFrac.date(from: s) ?? JSON.iso.date(from: s)
        default: return nil
        }
    }

    /// Compact one-line rendering for values of unknown shape.
    var display: String {
        switch self {
        case .null: return "—"
        case .string, .number, .bool: return string ?? ""
        case .array, .object:
            guard let d = try? JSONSerialization.data(withJSONObject: any, options: [.sortedKeys, .fragmentsAllowed]) else { return "" }
            return String(decoding: d, as: UTF8.self)
        }
    }

    nonisolated(unsafe) private static let isoFrac: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    nonisolated(unsafe) private static let iso = ISO8601DateFormatter()
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral, ExpressibleByNilLiteral {
    init(stringLiteral v: String) { self = .string(v) }
    init(booleanLiteral v: Bool) { self = .bool(v) }
    init(integerLiteral v: Int) { self = .number(Double(v)) }
    init(dictionaryLiteral elements: (String, JSON)...) {
        self = .object(Dictionary(elements.filter { !$0.1.isNull }, uniquingKeysWith: { _, b in b }))
    }
    init(arrayLiteral elements: JSON...) { self = .array(elements) }
    init(nilLiteral: ()) { self = .null }
}

extension JSON {
    /// A copy with the value at `path` replaced, creating objects along the way.
    func setting(_ path: ArraySlice<String>, _ value: JSON) -> JSON {
        guard let key = path.first else { return value }
        var o = object ?? [:]
        o[key] = (o[key] ?? .null).setting(path.dropFirst(), value)
        return .object(o)
    }
}
