import Foundation

/// A JSON value as the wire profile reads and writes it. Numbers are doubles, as in JavaScript: every integer the
/// contracts use (int32) is exact in a double.
public enum JSONValue: Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(_ value: String) { self = .string(value) }
    public init(_ value: Bool) { self = .bool(value) }
    public init(_ value: Int) { self = .number(Double(value)) }
    public init(_ value: Double) { self = .number(value) }

    /// Parses JSON text. Throws `WireError.syntax` for anything JSONSerialization refuses.
    public static func parse(_ data: Data) throws -> JSONValue {
        let any: Any
        do {
            any = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        } catch {
            throw WireError.syntax("not JSON")
        }
        return try JSONValue(foundation: any)
    }

    init(foundation any: Any) throws {
        switch any {
        case is NSNull:
            self = .null
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() {
                self = .bool(number.boolValue)
            } else {
                self = .number(number.doubleValue)
            }
        case let string as String:
            self = .string(string)
        case let array as [Any]:
            self = .array(try array.map { try JSONValue(foundation: $0) })
        case let object as [String: Any]:
            var out: [String: JSONValue] = [:]
            for (key, value) in object { out[key] = try JSONValue(foundation: value) }
            self = .object(out)
        default:
            throw WireError.syntax("unsupported JSON value")
        }
    }

    var foundation: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let value): return value
        case .number(let value):
            if value.rounded() == value, abs(value) < 9_007_199_254_740_992 { return Int64(value) }
            return value
        case .string(let value): return value
        case .array(let values): return values.map(\.foundation)
        case .object(let values): return values.mapValues(\.foundation)
        }
    }

    /// The JSON text, keys sorted so the bytes are stable.
    public func serialized() throws -> Data {
        try JSONSerialization.data(
            withJSONObject: foundation, options: [.fragmentsAllowed, .sortedKeys, .withoutEscapingSlashes])
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    public var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }
}

/// A wire value that cannot be read or written.
public enum WireError: Error, Equatable, CustomStringConvertible {
    case syntax(String)
    case type(String)

    public var description: String {
        switch self {
        case .syntax(let message): return "Wire JSON: \(message)"
        case .type(let message): return "Wire JSON: \(message)"
        }
    }
}
