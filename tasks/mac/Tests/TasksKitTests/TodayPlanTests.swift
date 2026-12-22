import Foundation
import XCTest

@testable import TasksKit

/// "Do today in Focus" and Focus' empty day: the shared cases of tasks/parity/fixtures/today.json, which the web's
/// task-today.test.ts runs too.
final class TodayPlanTests: XCTestCase {
    private func fixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/today.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func task(_ value: Any?) throws -> TaskItem {
        let item = try XCTUnwrap(value as? [String: Any])
        return .with {
            $0.id = item["id"] as? String ?? ""
            $0.kind = item["kind"] as? String ?? ""
            $0.planningFlags = item["flags"] as? [String] ?? []
            $0.completed = item["completed"] as? Bool ?? false
            $0.parentId = item["parentId"] as? String ?? ""
            $0.dueDate = item["due"] as? String ?? ""
            $0.priority = item["priority"] as? Int ?? 0
        }
    }

    func testPick() throws {
        let file = try fixture()
        let today = try XCTUnwrap(file["today"] as? String)
        for item in try XCTUnwrap(file["pick"] as? [[String: Any]]) {
            let days = try XCTUnwrap(item["days"] as? [[String: Any]]).map { day in
                TasksApi.FocusDay.with {
                    $0.day = day["day"] as? String ?? ""
                    $0.taskIds = day["taskIds"] as? [String] ?? []
                    $0.doneTaskIds = day["doneTaskIds"] as? [String] ?? []
                }
            }
            let pick = TodayPlan.pick(try task(item["task"]), children: try XCTUnwrap(item["steps"] as? [Any]).map(task),
                                      days: days, today: today)
            let expected = (item["expect"] as? [String: Any]).map {
                TodayPlan.Pick(id: $0["id"] as? String ?? "", standalone: $0["standalone"] as? Bool ?? false,
                               from: $0["from"] as? String ?? "")
            }
            XCTAssertEqual(pick, expected, item["name"] as? String ?? "")
        }
    }

    func testNotice() throws {
        let notice = try XCTUnwrap(fixture()["notice"] as? [String: Any])
        XCTAssertEqual(TodayPlan.notice(), notice["planned"] as? String)
        XCTAssertEqual(TodayPlan.already, notice["already"] as? String)
        let step = try XCTUnwrap(notice["plannedStep"] as? [String: String])
        XCTAssertEqual(TodayPlan.notice(step: try XCTUnwrap(step["title"])), step["expect"])
    }

    func testDue() throws {
        let file = try fixture()
        let due = try XCTUnwrap(file["due"] as? [String: Any])
        let offered = TodayPlan.due(try XCTUnwrap(due["tasks"] as? [Any]).map(task), today: try XCTUnwrap(file["today"] as? String))
        XCTAssertEqual(offered.map(\.id), due["expect"] as? [String])
    }
}
