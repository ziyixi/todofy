import XCTest

@testable import TasksKit

final class CredentialStoreTests: XCTestCase {
    private func json(_ object: [String: String]) throws -> Data { try JSONSerialization.data(withJSONObject: object) }

    func testDecodesAServiceToken() throws {
        let data = try json(["client_id": "synthetic.access", "client_secret": "synthetic-secret"])
        XCTAssertEqual(CredentialStore.decode(data), .serviceToken(clientId: "synthetic.access", clientSecret: "synthetic-secret"))
    }

    func testDecodesASessionCookie() throws {
        XCTAssertEqual(CredentialStore.decode(try json(["session": "synthetic-cookie"])), .session(cookie: "synthetic-cookie"))
    }

    func testIncompleteOrUnreadableValuesAreNoCredential() throws {
        XCTAssertEqual(CredentialStore.decode(try json(["client_id": "synthetic.access", "client_secret": ""])), .none)
        XCTAssertEqual(CredentialStore.decode(Data("not json".utf8)), .none)
    }

    /// The tool carries the value as one word: base64 of the JSON, which never holds a space, quote or newline.
    func testStoredValueIsOnePlainWord() throws {
        let data = try json(["client_id": "synthetic.access", "client_secret": "a b\"c\nd"])
        let value = data.base64EncodedString()
        XCTAssertNil(value.rangeOfCharacter(from: CharacterSet(charactersIn: " \"'\n\\")))
        XCTAssertEqual(Data(base64Encoded: value), data)
    }

    /// Writes, reads back and deletes a throwaway item through the real `security` tool. It touches the login
    /// keychain, so it runs only when TASKS_KEYCHAIN_TEST=1 (by hand on a Mac, never on CI).
    func testToolRoundTripInTheLoginKeychain() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["TASKS_KEYCHAIN_TEST"] == "1", "touches the login keychain")
        let service = "science.ziyixi.tasks.test"
        let data = try json(["client_id": "synthetic.access", "client_secret": "synthetic-secret"])
        defer { CredentialStore.toolDelete(service: service) }
        try CredentialStore.toolWrite(data, service: service)
        XCTAssertEqual(CredentialStore.toolRead(service: service), data)
        CredentialStore.toolDelete(service: service)
        XCTAssertNil(CredentialStore.toolRead(service: service))
    }
}
