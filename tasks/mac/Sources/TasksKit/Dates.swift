import Foundation

/// Calendar dates as the web app handles them (tasks/web/src/dates.ts): `YYYY-MM-DD` strings in the account's zone.
public enum TaskDates {
    static let posix = Locale(identifier: "en_US_POSIX")
    /// Tasks is in English, whatever the Mac's language and region are (web LOCALE).
    public static let english = Locale(identifier: "en_US")

    public static func calendar(_ timeZone: String = "") -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: timeZone) ?? .current
        calendar.locale = posix
        return calendar
    }

    /// Today in `timeZone` (the device's zone when empty).
    public static func today(_ timeZone: String = "", now: Date = Date()) -> String {
        format(now, timeZone)
    }

    public static func format(_ date: Date, _ timeZone: String = "") -> String {
        let parts = calendar(timeZone).dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// Noon of a calendar date, so no zone shift moves it to another day.
    public static func noon(_ value: String) -> Date? {
        let parts = value.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar("UTC").date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12))
    }

    public static func shift(_ value: String, days: Int) -> String {
        guard let date = noon(value), let moved = calendar("UTC").date(byAdding: .day, value: days, to: date) else {
            return value
        }
        return format(moved, "UTC")
    }

    /// 0 = Sunday … 6 = Saturday, as JavaScript's getDay.
    public static func weekday(_ value: String) -> Int {
        guard let date = noon(value) else { return 0 }
        return calendar("UTC").component(.weekday, from: date) - 1
    }

    static func display(_ value: String, _ template: String) -> String {
        guard let date = noon(value) else { return value }
        let formatter = DateFormatter()
        formatter.timeZone = TimeZone(identifier: "UTC")
        formatter.locale = english
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter.string(from: date)
    }

    /// "Today", "Dec 12", or "Dec 12, 2027" in another year (dateLabel).
    public static func label(_ value: String, today: String) -> String {
        if value.isEmpty { return "" }
        if value == today { return "Today" }
        return display(value, value.prefix(4) == today.prefix(4) ? "MMMd" : "yMMMd")
    }

    /// "Fri, Dec 11", or "Fri, Dec 11, 2027" in another year than today's (planning-ui readableDate).
    public static func shortDate(_ value: String, today: String) -> String {
        display(value, value.prefix(4) == today.prefix(4) ? "EEEMMMd" : "EEEyMMMd")
    }

    /// "Week 50 · from Dec 6" (planning-ui weekLabel): the Sunday that starts the planning week holding `value`, and
    /// the ISO week number of its Monday, the week's stable ID.
    public static func planWeekLabel(_ value: String, today: String) -> String {
        let sunday = shift(value, days: -weekday(value))
        var iso = Calendar(identifier: .iso8601)
        iso.timeZone = TimeZone(identifier: "UTC") ?? .current
        let week = noon(shift(sunday, days: 1)).map { iso.component(.weekOfYear, from: $0) } ?? 0
        let from = display(sunday, sunday.prefix(4) == today.prefix(4) ? "MMMd" : "yMMMd")
        return "Week \(week) · from \(from)"
    }

    public static func weekdayName(_ value: String) -> String { display(value, "EEEE") }
    public static func longDate(_ value: String) -> String { display(value, "EEEEMMMMd") }
    public static func monthYear(_ value: String) -> String { display(value, "MMMMy") }
    /// "Dec 6" (the web's month short, day numeric).
    public static func monthDay(_ value: String) -> String { display(value, "MMMd") }
    public static func shortWeekday(_ value: String) -> String { display(value, "EEE") }
    public static func dayNumber(_ value: String) -> String { display(value, "d") }

    /// A seven-day span from `start`: "Dec 11 – 17", or "Dec 29 – Jan 4" across a month.
    public static func weekRange(_ start: String) -> String {
        let end = shift(start, days: 6)
        let sameMonth = start.prefix(7) == end.prefix(7)
        return "\(display(start, "MMMd")) – \(display(end, sameMonth ? "d" : "MMMd"))"
    }

    /// The clock time of an RFC 3339 instant in `timeZone`, "HH:mm" (scheduledTime).
    public static func clock(_ datetime: String, _ timeZone: String) -> String {
        guard !datetime.isEmpty, let date = parseInstant(datetime) else { return "" }
        return clock(date, timeZone)
    }

    public static func clock(_ date: Date, _ timeZone: String) -> String {
        let parts = calendar(timeZone).dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    /// A localized short time of an instant ("3:30 PM").
    public static func shortTime(_ datetime: String, _ timeZone: String) -> String {
        guard let date = parseInstant(datetime) else { return "" }
        let formatter = DateFormatter()
        formatter.timeZone = TimeZone(identifier: timeZone) ?? .current
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }

    public static func parseInstant(_ text: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = fractional.date(from: text) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: text)
    }

    /// The task's day: its date, or its timed date's day.
    public static func due(_ task: TaskItem) -> String {
        task.dueDate.isEmpty ? String(task.dueDatetime.prefix(10)) : task.dueDate
    }

    /// The Monday on or before `value`.
    public static func weekStart(_ value: String) -> String {
        shift(value, days: -((weekday(value) + 6) % 7))
    }

    /// Minutes as "1h 30m" / "45m".
    public static func minutes(_ value: Int) -> String {
        if value < 60 { return "\(value)m" }
        let hours = value / 60
        let rest = value % 60
        return rest == 0 ? "\(hours)h" : "\(hours)h \(rest)m"
    }
}
