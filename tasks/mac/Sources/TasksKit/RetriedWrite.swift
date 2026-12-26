import Foundation

/// The request IDs of writes whose answer has not come yet, or was lost: the same action again within `retryFor` is a
/// retry under its first ID, so it is not done twice. Later it is the owner's next one, such as a daily task's tick on
/// the next day (the web's RETRY_MS in useTaskActions.ts and planning-ui's api.ts).
public struct KeptRequests: Sendable {
    public static let retryFor: TimeInterval = 5 * 60

    public struct Request: Equatable, Sendable {
        public let requestId: String
        /// The task's etag when it was first sent; a retry sends the same one.
        public let etag: String
        let at: Date
    }

    private var kept: [String: Request] = [:]

    public init() {}

    /// What to send `key` under now; it is kept until `done`. With `whileUnchanged` it stays a retry for as long as the
    /// etag is the same, however late.
    public mutating func next(_ key: String, etag: String = "", whileUnchanged: Bool = false, now: Date = Date()) -> Request {
        if let request = kept[key], now.timeIntervalSince(request.at) < Self.retryFor || (whileUnchanged && request.etag == etag) {
            return request
        }
        let request = Request(requestId: TasksConnection.requestId(), etag: etag, at: now)
        kept[key] = request
        return request
    }

    /// The same for an action that brings its own request ID: a retry is one with the same ID.
    public mutating func next(_ key: String, etag: String, requestId: String, now: Date = Date()) -> Request {
        if let request = kept[key], request.requestId == requestId { return request }
        let request = Request(requestId: requestId, etag: etag, at: now)
        kept[key] = request
        return request
    }

    /// The write was answered: the same action is a new one from now on.
    public mutating func done(_ key: String) { kept[key] = nil }
}

/// What a form sent under `requestId`, over `original` (or as something new), until its answer comes.
public struct WriteAttempt<Form: Equatable & Sendable, Saved: Equatable & Sendable>: Equatable, Sendable {
    public var form: Form
    public var original: Saved?
    public var requestId: String
}

/// A form's write that survives a lost answer (the web's useRetriedWrite). The same form is sent again under its first
/// request ID, so Tasks does it once. A form that changed since is not sent under that ID, which Tasks would refuse:
/// what was sent is sent again first, and the form then goes over its answer. A refusal wrote nothing, so the next save
/// starts over.
@MainActor
public final class RetriedWrite<Form: Equatable & Sendable, Saved: Equatable & Sendable> {
    public typealias Send = @MainActor (_ form: Form, _ original: Saved?, _ requestId: String) async throws -> Saved

    /// The write whose answer was lost, if there is one.
    public private(set) var lost: WriteAttempt<Form, Saved>?
    /// What a lost write turned out to have saved, while the form's own changes are not written over it yet.
    private(set) var landed: Saved?

    /// An explicit refusal after replay may leave a confirmed intermediate version. The caller has now read a newer one.
    func replacedBase() {
        precondition(lost == nil)
        landed = nil
    }

    /// `lost` is what was lost when the same form was closed.
    public init(lost: WriteAttempt<Form, Saved>? = nil) { self.lost = lost }

    public func write(_ form: Form, over original: Saved?, _ send: Send) async throws -> Saved {
        if let before = lost, before.form != form { landed = try await deliver(before, send) }
        let attempt = lost ?? WriteAttempt(form: form, original: landed ?? original, requestId: TasksConnection.requestId())
        let saved = try await deliver(attempt, send)
        landed = nil
        return saved
    }

    private func deliver(_ attempt: WriteAttempt<Form, Saved>, _ send: Send) async throws -> Saved {
        lost = attempt
        do {
            let saved = try await send(attempt.form, attempt.original, attempt.requestId)
            lost = nil
            return saved
        } catch {
            if let refusal = error as? RpcStatusError, refusal.httpStatus < 500 { lost = nil }
            throw error
        }
    }
}
