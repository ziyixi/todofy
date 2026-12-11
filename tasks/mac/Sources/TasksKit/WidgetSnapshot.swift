import Foundation

/// What the widget shows: the app writes it after each refresh of Today, the widget only reads it. Titles and dates
/// only, never descriptions; it lives in the owner's Application Support, which the sandboxed widget may read.
// feature: mac.widget
public struct WidgetSnapshot: Codable, Equatable, Sendable {
    public struct Row: Codable, Equatable, Sendable, Identifiable {
        public var id: String
        public var title: String
        public var priority: Int
        public var overdue: Bool
        public var time: String
        public var project: String

        public init(id: String, title: String, priority: Int, overdue: Bool, time: String, project: String) {
            self.id = id
            self.title = title
            self.priority = priority
            self.overdue = overdue
            self.time = time
            self.project = project
        }
    }

    public var updated: Date
    public var today: String
    public var count: Int
    public var rows: [Row]

    public init(updated: Date, today: String, count: Int, rows: [Row]) {
        self.updated = updated
        self.today = today
        self.count = count
        self.rows = rows
    }

    public static let empty = WidgetSnapshot(updated: .distantPast, today: "", count: 0, rows: [])

    /// The widget's kind, for WidgetCenter reloads.
    public static let kind = "science.ziyixi.tasks.today"

    /// ~/Library/Application Support/science.ziyixi.tasks/widget/today.json, by the real home directory (the
    /// widget's sandbox would otherwise point inside its container).
    public static var url: URL {
        let home: URL
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir {
            home = URL(fileURLWithPath: String(cString: dir), isDirectory: true)
        } else {
            home = FileManager.default.homeDirectoryForCurrentUser
        }
        return home.appendingPathComponent("Library/Application Support/science.ziyixi.tasks/widget/today.json")
    }

    public static func load() -> WidgetSnapshot {
        guard let data = try? Data(contentsOf: url) else { return .empty }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? decoder.decode(WidgetSnapshot.self, from: data)) ?? .empty
    }

    public func save() throws {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(self)
        try FileManager.default.createDirectory(
            at: Self.url.deletingLastPathComponent(), withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        try data.write(to: Self.url, options: [.atomic])
    }
}
