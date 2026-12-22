import Foundation
import XCTest
import ZiyixiProto

@testable import TasksKit

/// Writes whose answer was lost: what is a retry of them, and what a form that changed since sends (the web's
/// useRetriedWrite.test.ts and useTaskActions.writes.test.tsx).
@MainActor
final class RetriedWriteTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_766_400_000)

    func testTheSameActionIsARetryForFiveMinutes() {
        var requests = KeptRequests()
        let first = requests.next("add:t1", now: start)
        XCTAssertEqual(requests.next("add:t1", now: start.addingTimeInterval(299)), first)
        XCTAssertNotEqual(requests.next("add:t2", now: start).requestId, first.requestId)
        let later = requests.next("add:t1", now: start.addingTimeInterval(300))
        XCTAssertNotEqual(later.requestId, first.requestId)
        requests.done("add:t1")
        XCTAssertNotEqual(requests.next("add:t1", now: start.addingTimeInterval(301)).requestId, later.requestId)
    }

    /// Yesterday's tick of a daily task lost its answer: today's, over the next occurrence, is its own.
    func testATickIsRetriedWhileTheTaskIsUnchanged() {
        var requests = KeptRequests()
        let first = requests.next("complete:t1", etag: "1", whileUnchanged: true, now: start)
        let tomorrow = start.addingTimeInterval(86_400)
        XCTAssertEqual(requests.next("complete:t1", etag: "1", whileUnchanged: true, now: tomorrow), first)
        // At once over a newer etag it is still the first tick, which may have landed.
        XCTAssertEqual(requests.next("complete:t1", etag: "2", whileUnchanged: true, now: start.addingTimeInterval(10)), first)
        let next = requests.next("complete:t1", etag: "2", whileUnchanged: true, now: tomorrow)
        XCTAssertNotEqual(next.requestId, first.requestId)
        XCTAssertEqual(next.etag, "2")
    }

    func testAnActionWithItsOwnIDIsRetriedUnderIt() {
        var requests = KeptRequests()
        let first = requests.next("queued:t1", etag: "1", requestId: "a", now: start)
        XCTAssertEqual(requests.next("queued:t1", etag: "2", requestId: "a", now: start), first)
        XCTAssertEqual(requests.next("queued:t1", etag: "2", requestId: "b", now: start).etag, "2")
    }

    /// Answers like Tasks: each new thing once per request ID, and `failure` instead of an answer when it is set.
    @MainActor
    private final class Server {
        var sent: [(form: String, original: String?, requestId: String)] = []
        var failure: (any Error)?

        func write(_ form: String, _ original: String?, _ requestId: String) async throws -> String {
            sent.append((form, original, requestId))
            if let failure { throw failure }
            return "saved \(form)"
        }
    }

    private struct Offline: Error {}

    private struct Refusing: WireTransport {
        let status: Int
        func send(_ request: WireRequest) async throws -> (status: Int, body: Data) {
            (status, Data(#"{"error":{"code":\#(status),"message":"no","status":"ABORTED"}}"#.utf8))
        }
    }

    /// The error the client throws for a google.rpc.Status under `status`.
    private func refusal(_ status: Int) async -> any Error {
        do {
            _ = try await TasksApi.TasksUiClient(transport: Refusing(status: status)).getTask(.with { $0.name = "tasks/t1" })
            return Offline()
        } catch {
            XCTAssertTrue(error is RpcStatusError)
            return error
        }
    }

    func testTheSameFormIsSentAgainUnderItsID() async throws {
        let server = Server()
        let write = RetriedWrite<String, String>()
        for failure in [Offline(), await refusal(503)] {
            server.failure = failure
            let saved = try? await write.write("a", over: "old", server.write)
            XCTAssertNil(saved)
            XCTAssertEqual(write.lost?.form, "a")
        }
        server.failure = nil
        let saved = try await write.write("a", over: "old", server.write)
        XCTAssertEqual(saved, "saved a")
        XCTAssertNil(write.lost)
        XCTAssertEqual(Set(server.sent.map(\.requestId)).count, 1)
        _ = try await write.write("a", over: "old", server.write)
        XCTAssertEqual(Set(server.sent.map(\.requestId)).count, 2)
    }

    func testAChangedFormGoesOverWhatLanded() async throws {
        let server = Server()
        let write = RetriedWrite<String, String>()
        server.failure = Offline()
        _ = try? await write.write("a", over: nil, server.write)
        server.failure = nil
        let saved = try await write.write("b", over: nil, server.write)
        XCTAssertEqual(saved, "saved b")
        XCTAssertEqual(server.sent.map(\.form), ["a", "a", "b"])
        XCTAssertEqual(server.sent.map(\.original), [nil, nil, "saved a"])
        XCTAssertEqual(server.sent[0].requestId, server.sent[1].requestId)
        XCTAssertNotEqual(server.sent[1].requestId, server.sent[2].requestId)
    }

    func testARefusalWroteNothingAndStartsOver() async throws {
        let server = Server()
        let write = RetriedWrite<String, String>()
        server.failure = await refusal(409)
        _ = try? await write.write("a", over: "old", server.write)
        XCTAssertNil(write.lost)
        server.failure = nil
        _ = try await write.write("b", over: "new", server.write)
        XCTAssertEqual(server.sent.map(\.form), ["a", "b"])
        XCTAssertEqual(server.sent.map(\.original), ["old", "new"])
    }
}
