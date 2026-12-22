import Foundation
import XCTest

@testable import TasksKit

/// A typed time that is or is not kept: the shared cases of tasks/parity/fixtures/typed-time.json, which the web's
/// task-date-actions.test.ts runs too.
final class TypedTimeTests: XCTestCase {
    private let zone = "America/Los_Angeles"

    private func fixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/typed-time.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private var typed: TasksApi.PreviewDateResponse {
        .with {
            $0.dueDate = "2030-01-02"
            $0.dueDatetime = "2030-01-02T23:00:00.000Z"
            $0.dueTimezone = zone
            $0.recurrence = "every day"
        }
    }

    func testWhichTasksKeepATime() throws {
        for item in try XCTUnwrap(fixture()["keeps"] as? [[String: Any]]) {
            let task = TaskItem.with {
                $0.kind = item["kind"] as? String ?? ""
                $0.planningFlags = item["flags"] as? [String] ?? []
            }
            XCTAssertEqual(PlanLogic.isSchedulable(task), item["expect"] as? Bool, item["name"] as? String ?? "")
        }
    }

    func testWords() throws {
        let text = try XCTUnwrap(fixture()["text"] as? [String: String])
        let time = try XCTUnwrap(text["time"])
        XCTAssertEqual(TypedTime.note(time), text["one"])
        XCTAssertEqual(TypedTime.note(time, several: true), text["several"])
        XCTAssertEqual(TypedTime.keepLabel(time), text["keep"])
        XCTAssertEqual(TypedTime.dateOnly, text["dateOnly"])
        XCTAssertEqual(TypedTime.clock(typed, timeZone: "UTC"), time)
        XCTAssertEqual(TypedTime.clock(.with { $0.dueDate = "2030-01-02" }, timeZone: zone), "")
    }

    func testAFormTakesTheDateAndKeepsTheTimeOnlyAsAnAction() {
        let task = TaskItem.with {
            $0.kind = "task"
            $0.stage = "week"
            $0.planningFlags = ["active"]
        }
        var form = TaskForm(task: task, timeZone: zone)
        form.apply(typed, timeZone: zone)
        XCTAssertEqual(form.draft.dueDate, "2030-01-02")
        XCTAssertEqual(form.draft.recurrence, "every day")
        XCTAssertEqual(form.time, "")
        XCTAssertFalse(form.executable)

        form.apply(typed, timeZone: zone, standalone: PlanningDraft(task))
        XCTAssertEqual(form.time, "15:00")
        XCTAssertEqual(form.draft.dueTimezone, zone)
        XCTAssertEqual(form.planning.flags, ["task", "active"])
        XCTAssertEqual(form.planning.stage, "week")
    }

    func testAStepKeepsTheTypedTime() {
        var form = TaskForm(task: .with { $0.kind = "step" }, timeZone: zone)
        form.apply(typed, timeZone: zone)
        XCTAssertEqual(form.time, "15:00")
        // A date typed without a time replaces both.
        form.apply(.with { $0.dueDate = "2030-01-03" }, timeZone: zone)
        XCTAssertEqual(form.time, "")
        XCTAssertEqual(form.draft.dueDate, "2030-01-03")
    }
}
