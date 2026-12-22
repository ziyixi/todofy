import Foundation
import XCTest

@testable import TasksKit

/// tasks/parity/fixtures/ui.json, which the web's ui-spec.test.ts reads too (rule TASKS-UI-PARITY): the screens'
/// shared facts fail here until both clients agree.
final class UiSpecTests: XCTestCase {
    private func fixture() throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/ui.json")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func size(_ value: Any?) throws -> UiSpec.Size {
        let box = try XCTUnwrap(value as? [String: Double])
        return UiSpec.Size(width: try XCTUnwrap(box["width"] ?? box["x"]), height: try XCTUnwrap(box["height"] ?? box["y"]))
    }

    func testNoticesDialogsAndOrders() throws {
        let ui = try fixture()
        let notice = try XCTUnwrap(ui["notice"] as? [String: Any])
        XCTAssertEqual(UiSpec.undoSeconds, notice["undoSeconds"] as? Double)
        XCTAssertEqual(UiSpec.noticeSeconds, notice["plainSeconds"] as? Double)
        let dialog = try XCTUnwrap(ui["dialog"] as? [String: Any])
        XCTAssertEqual(UiSpec.taskDialog, try size(dialog["task"]))
        XCTAssertEqual(UiSpec.stepDialog, try size(dialog["step"]))
        XCTAssertEqual(UiSpec.dialogMargin, try size(dialog["margin"]))
        XCTAssertEqual(UiSpec.twoColumnsFrom, dialog["twoColumnsFrom"] as? Double)
        let menu = try XCTUnwrap(ui["taskMenu"] as? [String: Any])
        XCTAssertEqual(UiSpec.taskMenuDates, menu["dates"] as? [String])
        XCTAssertEqual(UiSpec.taskMenuItems, menu["items"] as? [String])
        let details = try XCTUnwrap(ui["details"] as? [String: Any])
        XCTAssertEqual(UiSpec.detailsProperties, details["properties"] as? [String])
        XCTAssertEqual(UiSpec.planningRows, details["planning"] as? [String])
        XCTAssertEqual(UiSpec.stepRows, details["step"] as? [String])
        let panel = try XCTUnwrap(ui["datePanel"] as? [String: Any])
        XCTAssertEqual(UiSpec.datePanelShortcuts, panel["shortcuts"] as? [String])
        XCTAssertEqual(UiSpec.datePanelTimes, panel["times"] as? [String])
    }

    /// Each text role's size is the fixture's, and the app draws every role somewhere (`.type(.role`), so a role
    /// whose text went back to a size of its own shows up here.
    func testTypeRoles() throws {
        let type = try XCTUnwrap(try fixture()["type"] as? [String: Any])
        XCTAssertEqual(UiSpec.bodyText, type["body"] as? Double)
        let roles = try XCTUnwrap(type["roles"] as? [String: Double])
        XCTAssertEqual(Set(roles.keys), Set(TypeRole.allCases.map(\.rawValue)))
        for role in TypeRole.allCases { XCTAssertEqual(role.size, roles[role.rawValue], role.rawValue) }
        let app = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/TasksApp")
        var source = ""
        let files = try XCTUnwrap(FileManager.default.enumerator(at: app, includingPropertiesForKeys: nil))
        for case let file as URL in files where file.pathExtension == "swift" {
            source += try String(contentsOf: file, encoding: .utf8)
        }
        // The cases named after each `.type(` on its line (a choice between roles included).
        var used = Set<String>()
        for line in source.split(separator: "\n") {
            guard let start = line.range(of: ".type(") else { continue }
            for word in line[start.upperBound...].split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "." })
            where word.hasPrefix(".") {
                used.insert(String(word.dropFirst()))
            }
        }
        for role in TypeRole.allCases {
            XCTAssertTrue(used.contains(String(describing: role)), "no text is drawn as .type(.\(role))")
        }
    }

    /// The GTD and Goals pages size their text only through roles, as their web stylesheets do (ui-spec.test.ts): a
    /// point size there sizes an icon, on the line that draws it.
    func testRolePagesSizeTextByRole() throws {
        let planning = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/TasksApp/Planning")
        for name in ["GtdPage", "GtdTime", "GoalsPage", "GoalSupport", "GoalEditor"] {
            let source = try String(contentsOf: planning.appendingPathComponent("\(name).swift"), encoding: .utf8)
            for (index, line) in source.split(separator: "\n", omittingEmptySubsequences: false).enumerated()
            where line.contains(".system(size:") || line.contains("Theme.sectionFont") {
                XCTAssertTrue(line.contains("Image("), "\(name).swift:\(index + 1) sizes text outside the type roles")
            }
        }
    }

    func testPlanCardSteps() throws {
        let card = try XCTUnwrap(try fixture()["planCard"] as? [String: Any])
        for item in try XCTUnwrap(card["cases"] as? [[String: Any]]) {
            let line = UiSpec.planCardSteps(try XCTUnwrap(item["steps"] as? Int), planned: try XCTUnwrap(item["planned"] as? Int),
                                            noArea: try XCTUnwrap(item["noArea"] as? Bool))
            XCTAssertEqual(line, item["expect"] as? String)
        }
    }

    func testSessionRing() throws {
        let ring = try XCTUnwrap(try fixture()["sessionRing"] as? [String: Any])
        for item in try XCTUnwrap(ring["cases"] as? [[String: Any]]) {
            let progress = UiSpec.ringProgress(elapsed: try XCTUnwrap(item["elapsed"] as? Int),
                                               target: try XCTUnwrap(item["target"] as? Int),
                                               minutes: try XCTUnwrap(item["minutes"] as? Int))
            XCTAssertEqual(progress, try XCTUnwrap(item["expect"] as? Double), accuracy: 0.0001, "\(item)")
        }
    }

    func testDateTonesAndClock() throws {
        let ui = try fixture()
        let tones = try XCTUnwrap(ui["dateTones"] as? [String: Any])
        let today = try XCTUnwrap(tones["today"] as? String)
        for item in try XCTUnwrap(tones["cases"] as? [[String: Any]]) {
            let date = try XCTUnwrap(item["date"] as? String)
            let completed = item["completed"] as? Bool ?? false
            XCTAssertEqual(UiSpec.dateTone(date, today: today, place: .row, completed: completed).rawValue,
                           item["row"] as? String, "row \(date)")
            XCTAssertEqual(UiSpec.dateTone(date, today: today, place: .field, completed: completed).rawValue,
                           item["field"] as? String, "field \(date)")
        }
        let clock = try XCTUnwrap(ui["clock"] as? [String: Any])
        for item in try XCTUnwrap(clock["cases"] as? [[String: Any]]) {
            XCTAssertEqual(TaskDates.clock(try XCTUnwrap(item["datetime"] as? String), try XCTUnwrap(item["zone"] as? String)),
                           item["expect"] as? String)
        }
        let estimate = try XCTUnwrap(ui["estimate"] as? [String: Any])
        XCTAssertEqual(UiSpec.estimateMinutes, estimate["options"] as? [Int])
        for item in try XCTUnwrap(estimate["cases"] as? [[String: Any]]) {
            XCTAssertEqual(UiSpec.estimateOptions(try XCTUnwrap(item["minutes"] as? Int)), item["expect"] as? [Int])
        }
        let minutes = try XCTUnwrap(ui["minutes"] as? [String: Any])
        for item in try XCTUnwrap(minutes["cases"] as? [[String: Any]]) {
            XCTAssertEqual(TaskDates.minutes(try XCTUnwrap(item["minutes"] as? Int)), item["expect"] as? String)
        }
    }

    func testMailReceived() throws {
        let ui = try fixture()
        let mail = try XCTUnwrap(ui["mailReceived"] as? [String: Any])
        let parse = ISO8601DateFormatter()
        let now = try XCTUnwrap(parse.date(from: try XCTUnwrap(mail["now"] as? String)))
        let zone = try XCTUnwrap(TimeZone(identifier: try XCTUnwrap(mail["zone"] as? String)))
        for item in try XCTUnwrap(mail["cases"] as? [[String: Any]]) {
            let received = try XCTUnwrap(parse.date(from: try XCTUnwrap(item["received"] as? String)))
            XCTAssertEqual(UiSpec.mailReceived(received, now: now, zone: zone), item["expect"] as? String)
        }
    }

    func testGtdMetrics() throws {
        let ui = try fixture()
        let gtd = try XCTUnwrap(ui["gtdMetrics"] as? [String: Any])
        for view in ["overview", "completion", "time"] {
            XCTAssertEqual(UiSpec.gtdMetrics[view], gtd[view] as? [String], view)
        }
        XCTAssertEqual(UiSpec.gtdMetricTitles, gtd["titles"] as? [String: String])
    }
}
