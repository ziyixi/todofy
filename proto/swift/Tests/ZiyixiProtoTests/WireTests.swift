import Foundation
import XCTest

@testable import ZiyixiProto

final class WireTests: XCTestCase {
    func testTimestampsRoundTripAsTheProfileWritesThem() {
        let whole = Date(timeIntervalSince1970: 1_796_966_400)
        XCTAssertEqual(WireTimestamp.format(whole), "2026-12-11T05:20:00Z")
        XCTAssertEqual(WireTimestamp.format(whole.addingTimeInterval(0.25)), "2026-12-11T05:20:00.250Z")
        XCTAssertEqual(WireTimestamp.parse("2026-12-11T05:20:00.250Z"), whole.addingTimeInterval(0.25))
        XCTAssertEqual(WireTimestamp.parse("2026-12-11T05:20:00Z"), whole)
        XCTAssertNil(WireTimestamp.parse("not a time"))
    }

    func testPathVariablesLeaveTheBodyAndTheRestGoesToTheQuery() throws {
        let get = WireBinding(rpc: "GetTask", method: "GET", template: "/v1/{name=tasks/*}", body: "", updateMask: nil)
        let request = try WireLayout.encode(
            get, ["name": .string("tasks/a1"), "view": .string("full"), "page_size": .number(20)],
            order: ["name", "page_size", "view"])
        XCTAssertEqual(request.path, "/v1/tasks/a1")
        XCTAssertEqual(request.query.map(\.name), ["page_size", "view"])
        XCTAssertEqual(request.query.map(\.value), ["20", "full"])
        XCTAssertNil(request.body)
    }

    func testAnUpdateSendsOnlyTheMaskedFields() throws {
        let update = WireBinding(
            rpc: "UpdateTask", method: "PATCH", template: "/v1/{task.name=tasks/*}", body: "task",
            updateMask: "update_mask")
        let request = try WireLayout.encode(
            update,
            [
                "task": .object(["name": .string("tasks/a1"), "title": .string("Synthetic"), "priority": .number(2)]),
                "update_mask": .string("title"),
            ],
            order: ["task", "update_mask"])
        XCTAssertEqual(request.path, "/v1/tasks/a1")
        let body = try JSONValue.parse(try XCTUnwrap(request.body)).objectValue
        XCTAssertEqual(body, ["title": .string("Synthetic")])
        XCTAssertEqual(request.query, [WireQueryItem(name: "update_mask", value: "title")])
    }

    func testAStatusBodyBecomesATypedError() {
        let data = Data(
            """
            {"error":{"code":10,"status":"ABORTED","message":"etag mismatch","details":[
              {"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"ETAG_MISMATCH"},
              {"@type":"type.googleapis.com/google.rpc.RequestInfo","request_id":"r1"}]}}
            """.utf8)
        let error = WireLayout.readError(409, data) as? RpcStatusError
        XCTAssertEqual(error?.status, "ABORTED")
        XCTAssertEqual(error?.reason, "ETAG_MISMATCH")
        XCTAssertEqual(error?.requestId, "r1")
        XCTAssertTrue(WireLayout.readError(502, Data("<html>".utf8)) is HttpResponseError)
    }
}
