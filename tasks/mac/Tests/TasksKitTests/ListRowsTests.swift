import Foundation
import XCTest

@testable import TasksKit

/// What rows leave out, a search's completed matches, a filter's count and the order of siblings: the shared cases of
/// tasks/parity/fixtures/list-rows.json, which the web's task-rows.test.ts and task-order.test.ts run too.
final class ListRowsTests: XCTestCase {
    private func fixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/list-rows.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func cases(_ name: String) throws -> [[String: Any]] {
        try XCTUnwrap(fixture()[name] as? [[String: Any]])
    }

    func testARowLeavesOutWhatItsListSays() throws {
        let today = try XCTUnwrap(fixture()["today"] as? String)
        for row in try cases("rows") {
            let page = row["page"] as? String ?? ""
            let project = row["project_id"] as? String ?? ""
            let due = row["due"] as? String ?? ""
            XCTAssertEqual(ListRows.namesProject(project, page: page, id: row["id"] as? String ?? ""), row["project"] as? Bool, "\(row)")
            XCTAssertEqual(ListRows.namesDate(due, today: today, page: page), row["date"] as? Bool, "\(row)")
        }
    }

    func testWhenATaskWasCompleted() throws {
        let zone = try XCTUnwrap(fixture()["zone"] as? String)
        let today = try XCTUnwrap(fixture()["today"] as? String)
        for item in try cases("completed") {
            let time = TaskDates.parseInstant(item["time"] as? String ?? "")
            // The date is written in this machine's locale, so it is the label of the day, not the web's text.
            let day = TaskDates.label(item["day"] as? String ?? "", today: today)
            XCTAssertEqual(ListRows.completed(time, timeZone: zone, today: today), "\(day) \(item["clock"] as? String ?? "")")
        }
        XCTAssertEqual(ListRows.completed(nil, timeZone: zone, today: today), "")
    }

    func testCounts() throws {
        for item in try cases("matches") {
            XCTAssertEqual(ListRows.completedMatches(item["count"] as? Int ?? 0), item["expect"] as? String)
        }
        for item in try cases("filterMatches") {
            let more = item["more"] as? Bool ?? false
            XCTAssertEqual(ListRows.filterMatches(item["count"] as? Int ?? 0, more: more), item["expect"] as? String)
        }
        XCTAssertEqual(ListRows.filterExamples, try fixture()["filterExamples"] as? String)
    }

    func testAnItemLandsBetweenItsNewNeighbours() throws {
        let siblings = try cases("siblings").map { (id: $0["id"] as? String ?? "", order: $0["order"] as? Double ?? 0) }
        for item in try cases("drops") {
            let moving = item["moving"] as? String ?? ""
            let target = item["target"] as? String ?? ""
            let after = item["after"] as? Bool ?? false
            XCTAssertEqual(SiblingOrder.drop(siblings, moving: moving, target: target, after: after), item["order"] as? Double, "\(item)")
            XCTAssertEqual(SiblingOrder.staysInPlace(siblings, moving: moving, target: target, after: after),
                           item["stays"] as? Bool ?? false, "\(item)")
        }
    }

    func testAPlaceForTasksKnowsAProject() {
        let payload = CatalogDrag.payload("project", "synthetic")
        XCTAssertEqual(CatalogDrag.id(payload, kind: "project"), "synthetic")
        XCTAssertNil(CatalogDrag.id(payload, kind: "section"))
        XCTAssertFalse(CatalogDrag.isTask(payload))
        XCTAssertTrue(CatalogDrag.isTask("5f64d932-080e-4b97-85cd-bb9c3dff240b"))
    }
}
