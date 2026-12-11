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

/// The Keychain item that holds the credential, in the login keychain.
///
/// The app reads and writes it through Apple's `security` tool, which creates the item and so is the program on its
/// access list. The app is signed with its own certificate rather than a Developer ID, so an item the app opened
/// itself was tied to each build's code hash, and macOS asked for the login password after every update.
public enum CredentialStore {
    static let service = "science.ziyixi.tasks.credential"
    static let account = "credential"
    static let label = "Tasks (Personal Cloud) access"
    /// The item earlier builds opened with the Security framework; moved to `service` on first read.
    static let legacyService = "science.ziyixi.tasks.access"
    static let tool = URL(fileURLWithPath: "/usr/bin/security")

    public static func load() -> TasksCredential {
        if let data = toolRead() { return decode(data) }
        // An item an earlier build wrote itself: read it once (macOS may ask this one last time), move it, drop it.
        guard let data = legacyRead() else { return .none }
        let credential = decode(data)
        if credential != .none, (try? toolWrite(data)) != nil { legacyDelete() }
        return credential
    }

    public static func save(_ credential: TasksCredential) throws {
        let object: [String: String]
        switch credential {
        case .serviceToken(let id, let secret): object = ["client_id": id, "client_secret": secret]
        case .session(let cookie): object = ["session": cookie]
        case .none:
            toolDelete()
            legacyDelete()
            return
        }
        try toolWrite(JSONSerialization.data(withJSONObject: object))
        legacyDelete()
    }

    static func decode(_ data: Data) -> TasksCredential {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: String] else { return .none }
        if let id = object["client_id"], let secret = object["client_secret"], !id.isEmpty, !secret.isEmpty {
            return .serviceToken(clientId: id, clientSecret: secret)
        }
        if let cookie = object["session"], !cookie.isEmpty { return .session(cookie: cookie) }
        return .none
    }

    /// The stored value is the credential JSON in base64, so it passes through the tool as one plain word.
    static func toolRead(service: String = service) -> Data? {
        let result = run(["find-generic-password", "-s", service, "-a", account, "-w"])
        guard result.status == 0 else { return nil }
        return Data(base64Encoded: result.output.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// Writes through the tool's interactive mode, so the value goes over a pipe and never into a process's arguments.
    static func toolWrite(_ data: Data, service: String = service) throws {
        let value = data.base64EncodedString()
        let command = "add-generic-password -U -s \(service) -a \(account) -l \"\(label)\" -w \(value)\n"
        run(["-i"], input: command)
        guard toolRead(service: service) == data else { throw CredentialStoreError() }
    }

    static func toolDelete(service: String = service) {
        run(["delete-generic-password", "-s", service, "-a", account])
    }

    @discardableResult
    static func run(_ arguments: [String], input: String? = nil) -> (status: Int32, output: String) {
        let process = Process()
        process.executableURL = tool
        process.arguments = arguments
        let output = Pipe()
        let stdin = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.standardInput = input == nil ? FileHandle.nullDevice : stdin
        do { try process.run() } catch { return (-1, "") }
        if let input {
            stdin.fileHandleForWriting.write(Data(input.utf8))
            try? stdin.fileHandleForWriting.close()
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: data, as: UTF8.self))
    }

    static func legacyQuery() -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: legacyService,
         kSecAttrAccount as String: account]
    }

    static func legacyRead() -> Data? {
        var query = legacyQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }

    static func legacyDelete() { SecItemDelete(legacyQuery() as CFDictionary) }
}

public struct CredentialStoreError: Error, LocalizedError {
    public var errorDescription: String? { "Could not save the credential in the Keychain." }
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
