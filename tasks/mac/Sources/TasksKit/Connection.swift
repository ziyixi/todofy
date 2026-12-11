import Foundation
import Security
import ZiyixiProto

/// How the app reaches Tasks: the Worker's origin and the Access credential it presents.
public enum TasksCredential: Equatable, Sendable {
    /// An Access service token: the app's own machine identity, which never expires (the normal case).
    case serviceToken(clientId: String, clientSecret: String)
    /// The owner's Access session cookie from signing in in the app (a fallback; it lasts the session length).
    case session(cookie: String)
    /// No credential: only a local development Worker with its loopback bypass answers.
    case none
}

/// The Keychain item that holds the credential. Only this app reads it.
public enum CredentialStore {
    static let service = "science.ziyixi.tasks.access"

    public static func load() -> TasksCredential {
        guard let data = read("credential"), let object = try? JSONSerialization.jsonObject(with: data) as? [String: String]
        else { return .none }
        if let id = object["client_id"], let secret = object["client_secret"], !id.isEmpty, !secret.isEmpty {
            return .serviceToken(clientId: id, clientSecret: secret)
        }
        if let cookie = object["session"], !cookie.isEmpty { return .session(cookie: cookie) }
        return .none
    }

    public static func save(_ credential: TasksCredential) throws {
        let object: [String: String]
        switch credential {
        case .serviceToken(let id, let secret): object = ["client_id": id, "client_secret": secret]
        case .session(let cookie): object = ["session": cookie]
        case .none:
            delete("credential")
            return
        }
        try write("credential", JSONSerialization.data(withJSONObject: object))
    }

    static func base(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    static func read(_ account: String) -> Data? {
        var query = base(account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    static func write(_ account: String, _ data: Data) throws {
        let status = SecItemUpdate(base(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var item = base(account)
            item[kSecValueData as String] = data
            item[kSecAttrLabel as String] = "Tasks (Personal Cloud) access"
            let added = SecItemAdd(item as CFDictionary, nil)
            guard added == errSecSuccess else { throw KeychainError(status: added) }
        } else if status != errSecSuccess {
            throw KeychainError(status: status)
        }
    }

    static func delete(_ account: String) { SecItemDelete(base(account) as CFDictionary) }
}

public struct KeychainError: Error, LocalizedError {
    public let status: OSStatus
    public var errorDescription: String? {
        "Keychain error \(status): \(SecCopyErrorMessageString(status, nil) as String? ?? "unknown")"
    }
}

/// Where Tasks answers. A local Worker (`TASKS_API_URL` or the `apiURL` default) is for development only.
public enum TasksServer {
    public static let production = URL(string: "https://tasks.ziyixi.science")!

    public static var url: URL {
        if let text = ProcessInfo.processInfo.environment["TASKS_API_URL"], let url = URL(string: text) { return url }
        if let text = UserDefaults.standard.string(forKey: "apiURL"), let url = URL(string: text) { return url }
        return production
    }

    /// A development origin: it never gets the Keychain credential, and the app leaves the widget and this Mac's
    /// notifications alone while it reads one.
    public static var isDevelopment: Bool { url.host != production.host }
}

/// Access refused the request (an expired session or a missing credential): sign in again.
public struct SignInRequired: Error, LocalizedError {
    public var errorDescription: String? { "Tasks needs you to sign in again." }
}

/// The transport of the generated client: the API's origin, the Access credential, the CSRF header on writes, and no
/// redirects (Access answers an unauthenticated request with a redirect to its login page).
public final class AccessTransport: NSObject, WireTransport, URLSessionTaskDelegate, @unchecked Sendable {
    public let origin: URL
    let credential: @Sendable () -> TasksCredential
    let session: URLSession

    public init(origin: URL = TasksServer.url, credential: @escaping @Sendable () -> TasksCredential) {
        self.origin = origin
        self.credential = credential
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 30
        configuration.waitsForConnectivity = false
        self.session = URLSession(configuration: configuration)
        super.init()
    }

    public func send(_ request: WireRequest) async throws -> (status: Int, body: Data) {
        guard let url = URL(string: request.relativeURL, relativeTo: origin) else {
            throw HttpEncodeError(message: "bad URL \(request.relativeURL)")
        }
        var http = URLRequest(url: url)
        http.httpMethod = request.method
        http.setValue("application/json", forHTTPHeaderField: "Accept")
        let mutation = !["GET", "HEAD"].contains(request.method)
        if mutation || request.body != nil { http.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if mutation {
            http.setValue("1", forHTTPHeaderField: "X-CSRF-Token")
            // A native client has no page; it names the Worker's own origin, which the CSRF check admits.
            http.setValue(originHeader, forHTTPHeaderField: "Origin")
        }
        http.setValue("Tasks-Mac/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "dev")", forHTTPHeaderField: "User-Agent")
        switch credential() {
        case .serviceToken(let id, let secret):
            http.setValue(id, forHTTPHeaderField: "CF-Access-Client-Id")
            http.setValue(secret, forHTTPHeaderField: "CF-Access-Client-Secret")
        case .session(let cookie):
            http.setValue("CF_Authorization=\(cookie)", forHTTPHeaderField: "Cookie")
        case .none:
            break
        }
        http.httpBody = request.body
        let (data, response) = try await session.data(for: http, delegate: self)
        guard let response = response as? HTTPURLResponse else { throw SignInRequired() }
        if (300..<400).contains(response.statusCode) { throw SignInRequired() }
        if [401, 403].contains(response.statusCode), !(response.mimeType ?? "").contains("json") { throw SignInRequired() }
        return (response.statusCode, data)
    }

    var originHeader: String {
        var components = URLComponents()
        components.scheme = origin.scheme
        components.host = origin.host
        components.port = origin.port
        return components.string ?? origin.absoluteString
    }

    public func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// The credential in memory, read from the Keychain once.
final class CredentialCache: @unchecked Sendable {
    static let shared = CredentialCache()
    private let lock = NSLock()
    private var value: TasksCredential?

    func get() -> TasksCredential {
        lock.lock()
        defer { lock.unlock() }
        if let value { return value }
        let loaded = TasksServer.isDevelopment ? .none : CredentialStore.load()
        value = loaded
        return loaded
    }

    func set(_ credential: TasksCredential) {
        lock.lock()
        value = credential
        lock.unlock()
    }
}

/// The client every part of the app uses.
public enum TasksConnection {
    static let transport = AccessTransport(credential: { CredentialCache.shared.get() })
    public static let shared = TasksApi.TasksUiClient(transport: transport)
    /// Todofy's mail entries, which the Tasks Worker serves under /api/mail/v1 (Mail page).
    public static let mail = MailApi.MailClient(transport: transport)

    public static var credential: TasksCredential { CredentialCache.shared.get() }

    /// Stores a new credential in the Keychain and uses it from the next request on.
    public static func update(_ credential: TasksCredential) throws {
        try CredentialStore.save(credential)
        CredentialCache.shared.set(credential)
    }

    /// A new request ID (crypto.randomUUID()).
    public static func requestId() -> String { UUID().uuidString.lowercased() }
}

/// A short message for an error, as the web app's describeError.
public func describeError(_ error: Error) -> String {
    if let status = error as? RpcStatusError { return status.localizedMessage ?? status.errorDescription ?? "Request failed" }
    if error is SignInRequired { return "Your session needs attention. Sign in again in Settings." }
    if let urlError = error as? URLError {
        return urlError.code == .notConnectedToInternet ? "You are offline." : urlError.localizedDescription
    }
    return (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
}
