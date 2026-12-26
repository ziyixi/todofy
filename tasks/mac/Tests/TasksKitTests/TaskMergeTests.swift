import Foundation
import XCTest
import ZiyixiProto

@testable import TasksKit

@MainActor
final class TaskMergeTests: XCTestCase {
    private struct Conflict: WireTransport {
        func send(_ request: WireRequest) async throws -> (status: Int, body: Data) {
            let payload = #"{"error":{"message":"changed","status":"ABORTED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"ETAG_MISMATCH"}]}}"#
            return (409, Data(payload.utf8))
        }
    }

    @MainActor
    private final class Server {
        var sent: [(String, String)] = []
        var reads = 0
        var loseFirst = false
        var conflicts = 1
        var version = TaskItem.with {
            $0.name = "tasks/t1"
            $0.id = "t1"
            $0.etag = "1"
            $0.title = "Draft"
            $0.priority = 4
        }

        func editor() -> TaskEditing {
            TaskEditing(task: version, timeZone: "UTC", read: { original in
                self.reads += 1
                return self.version
            }, write: { form, original, id in
                self.sent.append((original?.etag ?? "", id))
                if self.loseFirst && self.sent.count == 1 {
                    self.version = form.draft
                    self.version.etag = "2"
                    throw URLError(.timedOut)
                }
                if self.loseFirst && self.sent.count == 2 {
                    let landed = self.version
                    self.version.etag = "3"
                    self.version.priority = 1
                    return landed
                }
                if self.conflicts > 0 {
                    self.conflicts -= 1
                    return try await TasksApi.TasksUiClient(transport: Conflict()).getTask(.with { $0.name = "tasks/t1" })
                }
                var saved = form.draft
                saved.etag = "4"
                return saved
            }, writeChild: { _, _, _, _ in throw CancellationError() }, keep: { _ in })
        }
    }

    func testIndependentChangesUseTheNewVersionAndANewRequest() async {
        let server = Server()
        let edit = server.editor()
        edit.form.draft.title = "Mine"
        server.version.etag = "2"
        server.version.priority = 1
        let saved = await edit.save()
        XCTAssertTrue(saved)
        XCTAssertEqual(server.reads, 1)
        XCTAssertEqual(server.sent.map { $0.0 }, ["1", "2"])
        XCTAssertEqual(Set(server.sent.map { $0.1 }).count, 2)
        XCTAssertEqual(edit.current?.priority, 1)
        XCTAssertEqual(edit.current?.title, "Mine")
    }

    func testSharedEditCannotBeAcceptedByClosing() async {
        let server = Server()
        let edit = server.editor()
        edit.form.draft.title = "Mine"
        server.version.title = "Theirs"
        server.version.etag = "2"
        let saved = await edit.save()
        XCTAssertFalse(saved)
        XCTAssertTrue(edit.error.contains("name"))
        XCTAssertEqual(edit.form.draft.title, "Mine")
        XCTAssertEqual(edit.current?.title, "Theirs")
        let closed = await edit.leave()
        XCTAssertFalse(closed)
        XCTAssertEqual(server.sent.count, 1)
        let kept = await edit.saveToClose()
        XCTAssertTrue(kept)
        XCTAssertEqual(server.sent.map { $0.0 }, ["1", "2"])
    }

    func testLostReplyThenConflictUsesTheLandedVersion() async {
        let server = Server()
        server.loseFirst = true
        let edit = server.editor()
        edit.form.draft.title = "Delivered"
        let first = await edit.save()
        XCTAssertFalse(first)
        XCTAssertEqual(server.reads, 0)
        edit.form.draft.title = "Later"
        let second = await edit.save()
        XCTAssertTrue(second)
        XCTAssertEqual(server.sent.map { $0.0 }, ["1", "1", "2", "3"])
        XCTAssertEqual(Set(server.sent.map { $0.1 }).count, 3)
        XCTAssertEqual(server.reads, 1)
        XCTAssertEqual(edit.current?.priority, 1)
        XCTAssertEqual(edit.current?.title, "Later")
    }

    func testConcurrentWritesCannotStartAnUnboundedRetryLoop() async {
        let server = Server()
        server.conflicts = 3
        let edit = server.editor()
        edit.form.draft.title = "Mine"
        server.version.etag = "2"
        let saved = await edit.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(server.sent.count, 2)
        XCTAssertEqual(server.reads, 1)
        XCTAssertEqual(edit.form.draft.title, "Mine")
    }

    func testSchedulePlacementAndPlanningMergeAsGroups() {
        let base = TaskForm(task: Server().version, timeZone: "UTC")
        var local = base
        local.draft.projectId = "home"
        local.time = "13:00"
        local.planning.stage = "monthly"
        var other = base
        other.draft.sectionId = "there"
        other.draft.recurrence = "RRULE:FREQ=DAILY"
        other.planning.waiting = true
        other.planning.area = "work"
        let result = local.merging(from: base, onto: other)
        XCTAssertEqual(result.conflicts, ["project", "date", "planning"])
        XCTAssertEqual(result.form.draft.sectionId, "")
        XCTAssertEqual(result.form.draft.recurrence, "")
        XCTAssertFalse(result.form.planning.waiting)
        XCTAssertEqual(result.form.planning.area, "work")
        XCTAssertTrue(local.merging(from: base, onto: local).conflicts.isEmpty)
    }
}
