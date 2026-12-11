import Foundation

/// One rpc's primary google.api.http binding, as gen_swift.py reads it from the image.
public struct WireBinding: Sendable, Hashable {
    public let rpc: String
    public let method: String
    public let template: String
    /// "" (no body), "*" (the whole request) or one field's name.
    public let body: String
    /// The request's update_mask field when the body is one field (an AIP-134 update).
    public let updateMask: String?

    public init(rpc: String, method: String, template: String, body: String, updateMask: String?) {
        self.rpc = rpc
        self.method = method
        self.template = template
        self.body = body
        self.updateMask = updateMask
    }
}

/// The HTTP request of one call, before transport: path and query relative to the API's origin, and the JSON body.
public struct WireRequest: Sendable, Hashable {
    public let rpc: String
    public let method: String
    public let path: String
    public let query: [WireQueryItem]
    public let body: Data?

    /// Path and query as one relative URL, encoded as http-client.ts encodes them (encodeURIComponent).
    public var relativeURL: String {
        guard !query.isEmpty else { return path }
        return path + "?" + query.map { "\(WirePath.component($0.name))=\(WirePath.component($0.value))" }
            .joined(separator: "&")
    }
}

public struct WireQueryItem: Sendable, Hashable {
    public let name: String
    public let value: String
    public init(name: String, value: String) {
        self.name = name
        self.value = value
    }
}

/// Sends a request and answers the status and body. The transport adds the origin, credentials and headers.
public protocol WireTransport: Sendable {
    func send(_ request: WireRequest) async throws -> (status: Int, body: Data)
}

/// A response with a google.rpc.Status body.
public struct RpcStatusError: Error, Sendable, Hashable, LocalizedError {
    public let httpStatus: Int
    /// The google.rpc.Code name, e.g. ABORTED.
    public let status: String?
    public let message: String
    public let reason: String?
    public let localizedMessage: String?
    public let requestId: String?

    public var errorDescription: String? { localizedMessage ?? (message.isEmpty ? "HTTP \(httpStatus)" : message) }
}

/// A response that is not what the API answers: a proxy's HTML, an Access login page, an unreadable 2xx.
public struct HttpResponseError: Error, Sendable, Hashable, LocalizedError {
    public let httpStatus: Int
    public let message: String
    public init(httpStatus: Int, message: String) {
        self.httpStatus = httpStatus
        self.message = message
    }
    public var errorDescription: String? { message }
}

/// Thrown before anything is sent when a request cannot be laid out by its binding.
public struct HttpEncodeError: Error, Sendable, Hashable, LocalizedError {
    public let message: String
    public init(message: String) { self.message = message }
    public var errorDescription: String? { message }
}

extension WireTransport {
    /// Encodes `request` by `binding`, sends it and reads the response leniently.
    public func call<Request: WireMessage, Response: WireMessage>(
        _ binding: WireBinding, _ request: Request, as: Response.Type
    ) async throws -> Response {
        let encoded = try WireLayout.encode(binding, request.wireObject(), order: Request.wireFieldOrder)
        let (status, data) = try await send(encoded)
        guard (200..<300).contains(status) else { throw WireLayout.readError(status, data) }
        let json: JSONValue
        do { json = try JSONValue.parse(data) } catch { throw HttpResponseError(httpStatus: status, message: "the response is not JSON") }
        guard let object = json.objectValue else {
            throw HttpResponseError(httpStatus: status, message: "the response is not an object")
        }
        do { return try Response(wireObject: object) } catch {
            throw HttpResponseError(httpStatus: status, message: "the response is not a \(Response.self): \(error)")
        }
    }
}

/// Lays a request out by its binding (http-client.ts encodeHttpRequest).
public enum WireLayout {
    public static func encode(_ binding: WireBinding, _ message: [String: JSONValue], order: [String]) throws
        -> WireRequest
    {
        var wire = message
        let template = try WirePathTemplate(binding.template)
        var values: [String: String] = [:]
        for variable in template.variables {
            guard let value = take(&wire, variable.fieldPath) else {
                throw HttpEncodeError(message: "\(variable.fieldPath.joined(separator: ".")) is required in the path")
            }
            values[variable.fieldPath.joined(separator: ".")] = try text(value, variable.fieldPath.joined(separator: "."))
        }
        let path = try template.expand(values)
        var body: JSONValue?
        if binding.body == "*" {
            body = .object(wire)
        } else if !binding.body.isEmpty {
            var object = take(&wire, [binding.body])?.objectValue ?? [:]
            if let maskField = binding.updateMask, case .string(let mask)? = wire[maskField], !mask.isEmpty,
                mask != "*"
            {
                object = pick(object, mask.split(separator: ",").map(String.init))
            }
            body = .object(object)
        }
        var query: [WireQueryItem] = []
        if binding.body != "*" { try flatten(wire, order: order, prefix: "", into: &query) }
        return WireRequest(
            rpc: binding.rpc, method: binding.method, path: path, query: query, body: try body?.serialized())
    }

    static func take(_ wire: inout [String: JSONValue], _ path: [String]) -> JSONValue? {
        guard let first = path.first else { return nil }
        if path.count == 1 { return wire.removeValue(forKey: first) }
        guard var nested = wire[first]?.objectValue else { return nil }
        let value = take(&nested, Array(path.dropFirst()))
        wire[first] = .object(nested)
        return value
    }

    static func pick(_ object: [String: JSONValue], _ paths: [String]) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        for path in paths {
            let names = path.split(separator: ".").map(String.init)
            guard let head = names.first, let value = object[head] else { continue }
            if names.count == 1 {
                out[head] = value
            } else if let nested = value.objectValue {
                var merged = out[head]?.objectValue ?? [:]
                for (key, inner) in pick(nested, [names.dropFirst().joined(separator: ".")]) { merged[key] = inner }
                out[head] = .object(merged)
            }
        }
        return out
    }

    static func text(_ value: JSONValue, _ key: String) throws -> String {
        switch value {
        case .string(let text): return text
        case .bool(let flag): return flag ? "true" : "false"
        case .number(let number):
            return number.rounded() == number && abs(number) < 1e15 ? String(Int64(number)) : String(number)
        default: throw HttpEncodeError(message: "\(key) is not a text value")
        }
    }

    static func flatten(_ wire: [String: JSONValue], order: [String], prefix: String, into out: inout [WireQueryItem])
        throws
    {
        let known = order.filter { wire[$0] != nil }
        let rest = wire.keys.filter { !order.contains($0) }.sorted()
        for name in known + rest {
            guard let value = wire[name], value != .null else { continue }
            let key = prefix + name
            switch value {
            case .object(let nested):
                try flatten(nested, order: [], prefix: key + ".", into: &out)
            case .array(let values):
                for item in values { out.append(WireQueryItem(name: key, value: try text(item, key))) }
            default:
                out.append(WireQueryItem(name: key, value: try text(value, key)))
            }
        }
    }

    static func readError(_ status: Int, _ data: Data) -> Error {
        guard let json = try? JSONValue.parse(data), let error = json.objectValue?["error"]?.objectValue else {
            return HttpResponseError(httpStatus: status, message: "HTTP \(status) without a Status body")
        }
        var details: [[String: JSONValue]] = []
        if case .array(let values)? = error["details"] { details = values.compactMap(\.objectValue) }
        func detail(_ type: String) -> [String: JSONValue]? {
            details.first { $0["@type"]?.stringValue == "type.googleapis.com/google.rpc.\(type)" }
        }
        return RpcStatusError(
            httpStatus: status,
            status: error["status"]?.stringValue,
            message: error["message"]?.stringValue ?? "",
            reason: detail("ErrorInfo")?["reason"]?.stringValue,
            localizedMessage: detail("LocalizedMessage")?["message"]?.stringValue,
            requestId: detail("RequestInfo")?["request_id"]?.stringValue)
    }
}

/// A google.api.http path template: literal segments and variables `{field.path}` or `{field.path=pattern}`.
public struct WirePathTemplate: Sendable {
    public struct Variable: Sendable {
        public let fieldPath: [String]
        /// The variable's pattern segments: literals, "*" (one segment) or "**" (the rest).
        public let pattern: [String]
    }

    enum Segment: Sendable {
        case literal(String)
        case variable(Int)
    }

    public let variables: [Variable]
    let segments: [Segment]
    let verb: String

    public init(_ template: String) throws {
        guard template.hasPrefix("/") else { throw HttpEncodeError(message: "\(template): not a path template") }
        var path = String(template.dropFirst())
        var verb = ""
        if let colon = path.lastIndex(of: ":"), !path[colon...].contains("}"), !path[colon...].contains("/") {
            verb = String(path[path.index(after: colon)...])
            path = String(path[..<colon])
        }
        var segments: [Segment] = []
        var variables: [Variable] = []
        var rest = Substring(path)
        while !rest.isEmpty {
            if rest.hasPrefix("{") {
                guard let close = rest.firstIndex(of: "}") else { throw HttpEncodeError(message: "\(template): open {") }
                let inner = rest[rest.index(after: rest.startIndex)..<close]
                let parts = inner.split(separator: "=", maxSplits: 1).map(String.init)
                let pattern = parts.count == 2 ? parts[1].split(separator: "/").map(String.init) : ["*"]
                variables.append(Variable(fieldPath: parts[0].split(separator: ".").map(String.init), pattern: pattern))
                segments.append(.variable(variables.count - 1))
                rest = rest[rest.index(after: close)...]
                if rest.hasPrefix("/") { rest = rest.dropFirst() }
            } else {
                let end = rest.firstIndex(of: "/") ?? rest.endIndex
                segments.append(.literal(String(rest[..<end])))
                rest = end == rest.endIndex ? "" : rest[rest.index(after: end)...]
            }
        }
        self.segments = segments
        self.variables = variables
        self.verb = verb
    }

    /// The path with each variable's value checked against its pattern and percent-encoded per segment.
    public func expand(_ values: [String: String]) throws -> String {
        var out: [String] = []
        for segment in segments {
            switch segment {
            case .literal(let text):
                out.append(text)
            case .variable(let index):
                let variable = variables[index]
                let key = variable.fieldPath.joined(separator: ".")
                guard let value = values[key], !value.isEmpty else {
                    throw HttpEncodeError(message: "\(key) is required in the path")
                }
                out.append(try Self.match(value, variable.pattern, key))
            }
        }
        return "/" + out.joined(separator: "/") + (verb.isEmpty ? "" : ":" + verb)
    }

    static func match(_ value: String, _ pattern: [String], _ key: String) throws -> String {
        let parts = value.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        var out: [String] = []
        var index = 0
        for (position, piece) in pattern.enumerated() {
            if piece == "**" {
                let tail = parts[index...]
                guard position == pattern.count - 1, !tail.isEmpty, tail.allSatisfy({ !$0.isEmpty }) else {
                    throw HttpEncodeError(message: "\(key) does not match its path pattern")
                }
                out += tail.map(WirePath.segment)
                index = parts.count
                break
            }
            guard index < parts.count, !parts[index].isEmpty else {
                throw HttpEncodeError(message: "\(key) does not match its path pattern")
            }
            if piece != "*", parts[index] != piece {
                throw HttpEncodeError(message: "\(key) does not match its path pattern")
            }
            out.append(piece == "*" ? WirePath.segment(parts[index]) : piece)
            index += 1
        }
        guard index == parts.count else { throw HttpEncodeError(message: "\(key) does not match its path pattern") }
        return out.joined(separator: "/")
    }
}

/// Percent-encoding as http.proto and encodeURIComponent ask.
public enum WirePath {
    static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
    static let uriComponent = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

    /// One path segment: everything but [-_.~0-9A-Za-z] is percent-encoded.
    public static func segment(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: unreserved) ?? text
    }

    /// A query key or value, as JavaScript's encodeURIComponent writes it.
    public static func component(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: uriComponent) ?? text
    }
}
