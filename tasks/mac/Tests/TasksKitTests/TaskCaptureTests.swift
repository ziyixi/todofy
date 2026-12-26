import Foundation
import XCTest
import ZiyixiProto

@testable import TasksKit

/// Adding and closing tasks: the shared cases of tasks/parity/fixtures/task-capture.json, which the web's
/// task-capture.test.ts runs too, and how the dialog saves (TaskEditing).
@MainActor
final class TaskCaptureTests: XCTestCase {
    private func fixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/task-capture.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    /// The wire object `value` as its message.
    private func message<Message: WireMessage>(_ value: Any?) throws -> Message {
        try Message(wireJSON: JSONSerialization.data(withJSONObject: try XCTUnwrap(value)))
    }

    private func list<Message: WireMessage>(_ value: Any?) throws -> [Message] {
        try XCTUnwrap(value as? [Any]).map { try message($0) }
    }

    func testPageDefaults() throws {
        let file = try fixture()
        for item in try XCTUnwrap(file["pageDefaults"] as? [[String: Any]]) {
            let page = try XCTUnwrap(item["page"] as? String)
            let defaults = NewTask.pageDefaults(page: page, id: try XCTUnwrap(item["id"] as? String),
                                                upcomingDate: try XCTUnwrap(item["upcoming_date"] as? String),
                                                today: try XCTUnwrap(file["today"] as? String))
            XCTAssertEqual(defaults, try message(item["expect"]), page)
        }
    }

    func testABoardDayDropsAKeptDraftsTime() throws {
        for item in try XCTUnwrap(fixture()["boardDay"] as? [[String: Any]]) {
            var form = TaskForm(task: nil, defaults: try message(item["draft"]), timeZone: "UTC")
            XCTAssertEqual(form.time, "15:00")
            form.place(on: try XCTUnwrap(item["date"] as? String))
            XCTAssertEqual(form, TaskForm(task: nil, defaults: try message(item["expect"]), timeZone: "UTC"), "\(item)")
        }
    }

    func testAddedNotice() throws {
        let file = try XCTUnwrap(fixture()["addedNotice"] as? [String: Any])
        for item in try XCTUnwrap(file["cases"] as? [[String: Any]]) {
            XCTAssertEqual(
                NewTask.addedNotice(try message(item["task"]), projects: try list(file["projects"]), sections: try list(file["sections"])),
                item["expect"] as? String)
        }
    }

    func testWorthKeeping() throws {
        for item in try XCTUnwrap(fixture()["worthKeeping"] as? [[String: Any]]) {
            let kept = KeptDraft(form: TaskForm(task: nil, defaults: try message(item["draft"]), timeZone: "UTC"))
            XCTAssertEqual(kept.worthKeeping, item["expect"] as? Bool, "\(item)")
        }
    }

    func testPathsToRestore() throws {
        for item in try XCTUnwrap(fixture()["restore"] as? [[String: Any]]) {
            let paths = TaskItem.pathsToRestore(try message(item["before"]), try message(item["after"]))
            XCTAssertEqual(Set(paths), Set(try XCTUnwrap(item["expect"] as? [String])), "\(item)")
        }
    }

    func testGroups() throws {
        let file = try fixture()
        for item in try XCTUnwrap(file["groups"] as? [[String: Any]]) {
            let groups = TaskGrouping.groups(try list(item["tasks"]), by: try XCTUnwrap(item["by"] as? String),
                                             today: try XCTUnwrap(file["today"] as? String), sections: try list(item["sections"]))
            let expect = try XCTUnwrap(item["expect"] as? [[Any]])
            XCTAssertEqual(groups.map(\.key), expect.map { $0[0] as? String })
            XCTAssertEqual(groups.map { $0.tasks.map(\.id) }, expect.map { $0[1] as? [String] })
        }
    }

    func testOverdueGroups() throws {
        let file = try fixture()
        let today = try XCTUnwrap(file["today"] as? String)
        for item in try XCTUnwrap(file["overdueGroups"] as? [[String: Any]]) {
            let overdue = TaskGrouping.isOverdue(try XCTUnwrap(item["key"] as? String), by: try XCTUnwrap(item["by"] as? String),
                                                 today: today)
            XCTAssertEqual(overdue, item["expect"] as? Bool, "\(item)")
        }
        for item in try XCTUnwrap(file["rescheduledNotice"] as? [[String: Any]]) {
            XCTAssertEqual(TaskGrouping.rescheduledNotice(try XCTUnwrap(item["count"] as? Int)), item["expect"] as? String)
        }
    }

    // MARK: How the dialog saves

    private struct Refused: LocalizedError { var errorDescription: String? { "Changed elsewhere." } }

    /// Answers each write as the Worker does, or refuses it, and records what was sent and kept.
    @MainActor
    private final class Host {
        var sent: [(title: String, requestId: String)] = []
        /// The children added, with the title of the parent they went under and of the child they were written over.
        var children: [(title: String, parent: String, landed: String?, requestId: String)] = []
        var kept: [KeptDraft] = []
        var refuse = false
        /// Holds the next write until `release`.
        var held = false
        private var waiting: CheckedContinuation<Void, Never>?

        func write(_ form: TaskForm, _ original: TaskItem?, _ requestId: String) async throws -> TaskItem {
            sent.append((form.draft.title, requestId))
            if held { await withCheckedContinuation { waiting = $0 } }
            if refuse { throw Refused() }
            var saved = form.draft
            saved.id = original?.id ?? "new\(sent.count)"
            saved.etag = "etag\(sent.count)"
            form.planning.changes(from: PlanningDraft(original)).apply(&saved)
            return saved
        }

        func writeChild(_ form: ChildForm, _ parent: TaskItem, _ landed: TaskItem?, _ requestId: String) async throws -> TaskItem {
            children.append((form.title, parent.title, landed?.title, requestId))
            if held { await withCheckedContinuation { waiting = $0 } }
            if refuse { throw Refused() }
            var child = landed ?? .with { $0.id = requestId }
            form.apply(to: &child)
            return child
        }

        func release() {
            held = false
            waiting?.resume()
            waiting = nil
        }

        func editing(_ task: TaskItem?, form: TaskForm? = nil, lost: WriteAttempt<TaskForm, TaskItem>? = nil) -> TaskEditing {
            TaskEditing(task: task, form: form, lost: lost, timeZone: "UTC", read: { _ in throw Refused() },
                        write: { try await self.write($0, $1, $2) },
                        writeChild: { try await self.writeChild($0, $1, $2, $3) }, keep: { self.kept.append($0) })
        }
    }

    private func task(_ title: String) -> TaskItem { .with { $0.id = "t1"; $0.title = title; $0.priority = 4 } }

    /// Lets the tasks a test started run up to where they wait.
    private func settle() async { for _ in 0..<20 { await Task.yield() } }

    func testLeavingAnUnchangedTaskWritesNothing() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertTrue(host.sent.isEmpty)
        XCTAssertTrue(host.kept.isEmpty)
    }

    func testLeavingSavesChangesInOneWrite() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "  Final report "
        edit.form.draft.deadline = "2026-12-30"
        edit.form.planning.set(\.waiting, true)
        XCTAssertTrue(edit.changed)
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertEqual(host.sent.map(\.title), ["Final report"])
        XCTAssertFalse(edit.changed)
        XCTAssertEqual(edit.current?.planningFlags, ["waiting"])
    }

    func testAClearedNameStaysAsItWasSaved() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = " "
        XCTAssertFalse(edit.changed)
        edit.form.draft.priority = 1
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertEqual(host.sent.map(\.title), ["Draft report"])
    }

    func testARefusedSaveKeepsTheDialogAndItsRequest() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        host.refuse = true
        let left = await edit.leave()
        XCTAssertFalse(left)
        XCTAssertEqual(edit.error, "Changed elsewhere.")
        XCTAssertEqual(edit.form.draft.title, "Final report")
        host.refuse = false
        let again = await edit.leave()
        XCTAssertTrue(again)
        XCTAssertEqual(edit.error, "")
        XCTAssertEqual(host.sent.count, 2)
        XCTAssertEqual(host.sent[0].requestId, host.sent[1].requestId)
    }

    func testLeavingWaitsForTheWriteOnItsWay() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        host.held = true
        let saving = Task { await edit.save() }
        await settle()
        XCTAssertTrue(edit.busy)
        // What is changed while the write is on its way goes with a second one.
        edit.form.draft.priority = 2
        let leaving = Task { await edit.leave() }
        await settle()
        let second = await edit.leave()
        XCTAssertFalse(second, "a second way out does nothing while one runs")
        host.release()
        let saved = await saving.value
        let left = await leaving.value
        XCTAssertTrue(saved)
        XCTAssertTrue(left)
        XCTAssertEqual(host.sent.count, 2)
        XCTAssertEqual(edit.current?.priority, 2)
    }

    func testEnterSavesAndStays() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        await edit.save()
        XCTAssertTrue(edit.saved)
        XCTAssertEqual(edit.added, 0)
        let closes = await edit.saveToClose()
        XCTAssertTrue(closes)
        XCTAssertEqual(host.sent.count, 1, "nothing changed since the last save")
        edit.form.draft.priority = 1
        XCTAssertFalse(edit.saved)
    }

    func testEnterAddsAndLeavesTheRestForTheNextTask() async {
        let host = Host()
        var defaults = TaskItem()
        defaults.projectId = "p1"
        let edit = host.editing(nil, form: TaskForm(task: nil, defaults: defaults, timeZone: "UTC"))
        let empty = await edit.save()
        XCTAssertFalse(empty)
        for title in ["Buy milk", "Buy bread"] {
            edit.form.draft.title = title
            edit.form.draft.description = "From the corner shop"
            await edit.save()
            XCTAssertEqual(edit.form.draft.title, "")
            XCTAssertEqual(edit.form.draft.description, "")
            XCTAssertEqual(edit.form.draft.projectId, "p1")
        }
        XCTAssertTrue(edit.isNew)
        XCTAssertEqual(edit.added, 2)
        XCTAssertEqual(host.sent.map(\.title), ["Buy milk", "Buy bread"])
        XCTAssertNotEqual(host.sent[0].requestId, host.sent[1].requestId)
    }

    func testANewTasksFormIsKept() async {
        let host = Host()
        let edit = host.editing(nil)
        edit.form.draft.title = "Call the plumber"
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertTrue(host.sent.isEmpty)
        XCTAssertEqual(host.kept.map(\.form.draft.title), ["Call the plumber"])
    }

    func testANewTasksFormIsNotKeptWhileAnotherTaskIsRead() async {
        let host = Host()
        let new = host.editing(nil)
        new.form.draft.title = "Call the plumber"
        let reads = await new.saveBeforeReading()
        XCTAssertTrue(reads)
        XCTAssertTrue(host.kept.isEmpty, "the read can still fail, and the dialog stays")
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        let saved = await edit.saveBeforeReading()
        XCTAssertTrue(saved)
        XCTAssertEqual(host.sent.map(\.title), ["Final report"])
    }

    // MARK: A subtask or step typed in its line and not entered

    func testEveryWayOutAddsATypedStep() async {
        for way in ["save", "leave", "complete"] {
            let host = Host()
            let edit = host.editing(task("Plan the trip"))
            edit.child.open("step")
            XCTAssertFalse(edit.changed, "an open line without a name is nothing to lose")
            edit.child.title = " Book the room "
            edit.child.minutes = 60
            XCTAssertTrue(edit.changed)
            switch way {
            case "save":
                let closes = await edit.saveToClose()
                XCTAssertTrue(closes)
            case "leave":
                let left = await edit.leave()
                XCTAssertTrue(left)
            default:
                var completed = false
                await edit.after {
                    completed = true
                    return nil
                }
                XCTAssertTrue(completed)
            }
            XCTAssertEqual(host.children.map(\.title), ["Book the room"], way)
            XCTAssertEqual(edit.newChild?.kind, "step")
            XCTAssertEqual(edit.newChild?.durationMinutes, 60)
            XCTAssertEqual(edit.child.title, "")
            XCTAssertFalse(edit.changed)
        }
    }

    func testAStepThatCannotBeAddedKeepsTheDialog() async {
        let host = Host()
        host.refuse = true
        let edit = host.editing(task("Plan the trip"))
        edit.child.open("step")
        edit.child.title = "Book the room"
        let left = await edit.leave()
        XCTAssertFalse(left)
        let closes = await edit.saveToClose()
        XCTAssertFalse(closes)
        await edit.after {
            XCTFail("the step could not be added")
            return nil
        }
        XCTAssertTrue(host.sent.isEmpty, "the form waits for the step")
        XCTAssertEqual(edit.error, "Changed elsewhere.")
        XCTAssertEqual(edit.child.title, "Book the room")
        host.refuse = false
        let again = await edit.leave()
        XCTAssertTrue(again)
        XCTAssertEqual(Set(host.children.map(\.requestId)).count, 1, "each try is the same request")
    }

    func testAClosedLineIsGivenUp() async {
        let host = Host()
        let edit = host.editing(task("Plan the trip"))
        edit.child.open("task")
        edit.child.title = "Book the room"
        edit.child.close()
        XCTAssertFalse(edit.changed)
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertTrue(host.children.isEmpty)
    }

    func testLeavingWaitsForTheStepOnItsWay() async {
        let host = Host()
        let edit = host.editing(task("Plan the trip"))
        edit.form.draft.title = "Plan the winter trip"
        edit.child.open("step")
        edit.child.title = "Book the room"
        host.held = true
        let adding = Task { await edit.addChild() }
        await settle()
        XCTAssertTrue(edit.busy)
        let leaving = Task { await edit.leave() }
        await settle()
        XCTAssertTrue(host.sent.isEmpty)
        host.release()
        await adding.value
        let left = await leaving.value
        XCTAssertTrue(left)
        XCTAssertEqual(host.children.count, 1)
        XCTAssertEqual(host.sent.map(\.title), ["Plan the winter trip"])
    }

    // MARK: A form that changed after a lost answer

    func testALostSaveGoesAgainBeforeWhatWasTypedSince() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        host.refuse = true
        _ = await edit.save()
        host.refuse = false
        edit.form.draft.title = "Final report, signed"
        let left = await edit.leave()
        XCTAssertTrue(left)
        XCTAssertEqual(host.sent.map(\.title), ["Final report", "Final report", "Final report, signed"])
        XCTAssertEqual(host.sent[0].requestId, host.sent[1].requestId)
        XCTAssertNotEqual(host.sent[1].requestId, host.sent[2].requestId)
        XCTAssertEqual(edit.current?.title, "Final report, signed")
    }

    func testAKeptDraftKnowsItsLostAdd() async throws {
        let host = Host()
        let first = host.editing(nil)
        first.form.draft.title = "Buy milk"
        host.refuse = true
        _ = await first.save()
        host.refuse = false
        _ = await first.leave()
        let kept = try XCTUnwrap(host.kept.first)
        XCTAssertEqual(kept.lost?.form.draft.title, "Buy milk")
        let again = host.editing(nil, form: kept.form, lost: kept.lost)
        again.form.draft.title = "Buy oat milk"
        let closes = await again.saveToClose()
        XCTAssertTrue(closes)
        XCTAssertEqual(host.sent.map(\.title), ["Buy milk", "Buy milk", "Buy oat milk"])
        XCTAssertEqual(host.sent[0].requestId, host.sent[1].requestId)
    }

    func testCompletingSavesTheChangesFirst() async {
        let host = Host()
        let edit = host.editing(task("Draft report"))
        edit.form.draft.title = "Final report"
        await edit.after {
            XCTAssertEqual(edit.current?.title, "Final report")
            var done = edit.current ?? TaskItem()
            done.completed = true
            return done
        }
        XCTAssertEqual(edit.form.draft.completed, true)
        XCTAssertFalse(edit.changed)
        host.refuse = true
        edit.form.draft.title = "Other"
        await edit.after {
            XCTFail("the changes could not be saved")
            return nil
        }
    }
}
