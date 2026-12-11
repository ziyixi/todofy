import Foundation

/// A message of the wire profile: proto field names, enum names without their prefix, REQUIRED fields always written.
public protocol WireMessage: Sendable {
    /// The proto field names in field-number order (the order of a request's query parameters).
    static var wireFieldOrder: [String] { get }
    init()
    /// A lenient read (an output): unknown fields are skipped, unknown enum names read as unspecified.
    init(wireObject: [String: JSONValue]) throws
    func wireObject() -> [String: JSONValue]
}

extension WireMessage {
    public init(wireJSON data: Data) throws {
        guard let object = try JSONValue.parse(data).objectValue else { throw WireError.type("not an object") }
        try self.init(wireObject: object)
    }

    public func wireJSON() throws -> Data { try JSONValue.object(wireObject()).serialized() }
}

/// An enum of the wire profile: the raw value is the wire name ("" is the zero value, never written).
public protocol WireEnum: RawRepresentable, CaseIterable, Hashable, Sendable where RawValue == String {}

/// google.protobuf.Empty.
public struct WireEmpty: WireMessage, Hashable {
    public static let wireFieldOrder: [String] = []
    public init() {}
    public init(wireObject: [String: JSONValue]) throws {}
    public func wireObject() -> [String: JSONValue] { [:] }
}

/// Writes fields as the profile asks: an unset field is omitted, a REQUIRED one is written as null.
public enum WireWrite {
    public static func scalar<T: Equatable & WireScalar>(
        _ out: inout [String: JSONValue], _ key: String, _ value: T, default zero: T, required: Bool
    ) {
        if value != zero || required { out[key] = value.jsonValue }
    }

    public static func optional(_ out: inout [String: JSONValue], _ key: String, _ value: JSONValue?, required: Bool) {
        if let value { out[key] = value } else if required { out[key] = .null }
    }

    public static func enumeration(_ out: inout [String: JSONValue], _ key: String, _ raw: String?, required: Bool) {
        if let raw, !raw.isEmpty { out[key] = .string(raw) } else if required { out[key] = .null }
    }

    public static func message(
        _ out: inout [String: JSONValue], _ key: String, _ object: [String: JSONValue]?, required: Bool
    ) {
        if let object { out[key] = .object(object) } else if required { out[key] = .null }
    }

    public static func list(_ out: inout [String: JSONValue], _ key: String, _ values: [JSONValue], required: Bool) {
        if !values.isEmpty || required { out[key] = .array(values) }
    }

    public static func timestamp(_ out: inout [String: JSONValue], _ key: String, _ date: Date?, required: Bool) {
        if let date { out[key] = .string(WireTimestamp.format(date)) } else if required { out[key] = .null }
    }

    public static func mask(_ out: inout [String: JSONValue], _ key: String, _ paths: [String]?, required: Bool) {
        if let paths { out[key] = .string(paths.joined(separator: ",")) } else if required { out[key] = .null }
    }
}

/// A scalar the profile writes as a JSON string, number or boolean.
public protocol WireScalar: Sendable {
    var jsonValue: JSONValue { get }
    static func read(_ value: JSONValue, _ key: String) throws -> Self
}

extension String: WireScalar {
    public var jsonValue: JSONValue { .string(self) }
    public static func read(_ value: JSONValue, _ key: String) throws -> String {
        guard case .string(let text) = value else { throw WireError.type("\(key) is not a string") }
        return text
    }
}

extension Bool: WireScalar {
    public var jsonValue: JSONValue { .bool(self) }
    public static func read(_ value: JSONValue, _ key: String) throws -> Bool {
        guard case .bool(let flag) = value else { throw WireError.type("\(key) is not a boolean") }
        return flag
    }
}

extension Int: WireScalar {
    public var jsonValue: JSONValue { .number(Double(self)) }
    public static func read(_ value: JSONValue, _ key: String) throws -> Int {
        guard case .number(let number) = value, number.rounded() == number, abs(number) <= 2_147_483_648 else {
            throw WireError.type("\(key) is not an int32")
        }
        return Int(number)
    }
}

extension Double: WireScalar {
    public var jsonValue: JSONValue { .number(self) }
    public static func read(_ value: JSONValue, _ key: String) throws -> Double {
        guard case .number(let number) = value else { throw WireError.type("\(key) is not a number") }
        return number
    }
}

/// Reads fields leniently: absent or null is the zero value, an unknown enum name is unspecified.
public enum WireRead {
    public static func scalar<T: WireScalar>(_ object: [String: JSONValue], _ key: String, default zero: T) throws -> T {
        guard let value = object[key], value != .null else { return zero }
        return try T.read(value, key)
    }

    public static func optional<T: WireScalar>(_ object: [String: JSONValue], _ key: String, as: T.Type) throws -> T? {
        guard let value = object[key], value != .null else { return nil }
        return try T.read(value, key)
    }

    public static func enumeration<E: WireEnum>(_ object: [String: JSONValue], _ key: String, as: E.Type) -> E? {
        guard case .string(let raw)? = object[key] else { return nil }
        return E(rawValue: raw) ?? E(rawValue: "")
    }

    public static func message<M: WireMessage>(_ object: [String: JSONValue], _ key: String, as: M.Type) throws -> M? {
        guard let value = object[key], value != .null else { return nil }
        guard case .object(let nested) = value else { throw WireError.type("\(key) is not an object") }
        return try M(wireObject: nested)
    }

    public static func list<T: WireScalar>(_ object: [String: JSONValue], _ key: String, as: T.Type) throws -> [T] {
        try array(object, key).map { try T.read($0, key) }
    }

    public static func enums<E: WireEnum>(_ object: [String: JSONValue], _ key: String, as: E.Type) throws -> [E] {
        try array(object, key).map { value in
            guard case .string(let raw) = value else { throw WireError.type("\(key) is not a list of names") }
            return E(rawValue: raw) ?? E(rawValue: "")!
        }
    }

    public static func messages<M: WireMessage>(_ object: [String: JSONValue], _ key: String, as: M.Type) throws -> [M] {
        try array(object, key).map { value in
            guard case .object(let nested) = value else { throw WireError.type("\(key) is not a list of objects") }
            return try M(wireObject: nested)
        }
    }

    public static func timestamp(_ object: [String: JSONValue], _ key: String) throws -> Date? {
        guard let value = object[key], value != .null else { return nil }
        guard case .string(let text) = value, let date = WireTimestamp.parse(text) else {
            throw WireError.type("\(key) is not an RFC 3339 timestamp")
        }
        return date
    }

    public static func mask(_ object: [String: JSONValue], _ key: String) throws -> [String]? {
        guard let value = object[key], value != .null else { return nil }
        guard case .string(let text) = value else { throw WireError.type("\(key) is not a field mask") }
        return text.isEmpty ? [] : text.split(separator: ",").map(String.init)
    }

    private static func array(_ object: [String: JSONValue], _ key: String) throws -> [JSONValue] {
        guard let value = object[key], value != .null else { return [] }
        guard case .array(let values) = value else { throw WireError.type("\(key) is not a list") }
        return values
    }
}

/// google.protobuf.Timestamp as the profile writes it: RFC 3339 UTC, no fraction for a whole second, else 3 digits.
public enum WireTimestamp {
    public static func format(_ date: Date) -> String {
        let millis = (date.timeIntervalSince1970 * 1000).rounded()
        let whole = Date(timeIntervalSince1970: (millis / 1000).rounded(.down))
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        formatter.timeZone = TimeZone(identifier: "UTC")
        let base = formatter.string(from: whole)
        let fraction = Int(millis.truncatingRemainder(dividingBy: 1000))
        guard fraction != 0 else { return base }
        return String(base.dropLast()) + String(format: ".%03dZ", fraction < 0 ? fraction + 1000 : fraction)
    }

    public static func parse(_ text: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }
}

extension WireMessage {
    /// A message built in place: `ListTasksRequest.with { $0.view = "today" }`.
    public static func with(_ build: (inout Self) throws -> Void) rethrows -> Self {
        var message = Self()
        try build(&message)
        return message
    }
}
