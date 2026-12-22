import Foundation

// feature: focus.timer
/// When a pomodoro whose time is up is finished (NativeSurfaces ticks every second). Each session is finished once. A
/// request that failed, as the first one after the lid opens does before the network is back, goes again after
/// `retryAfter` while the same session still runs, under the same request ID.
public struct PomodoroFinish: Sendable {
    public static let retryAfter: TimeInterval = 15

    private var session = ""
    private var requestId = ""
    /// When the last request failed; nil while one is on its way or once it was answered.
    private var failedAt: Date?

    public init() {}

    /// The request ID to finish `session` (its etag and task) under now, or nil while nothing is to be sent.
    public mutating func next(_ session: String, now: Date) -> String? {
        if session == self.session {
            guard let failedAt, now.timeIntervalSince(failedAt) >= Self.retryAfter else { return nil }
        } else {
            self.session = session
            requestId = TasksConnection.requestId()
        }
        failedAt = nil
        return requestId
    }

    /// The request for `session` failed.
    public mutating func failed(_ session: String, now: Date) {
        if session == self.session { failedAt = now }
    }
}
