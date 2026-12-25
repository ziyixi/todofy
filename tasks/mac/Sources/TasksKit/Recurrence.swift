import Foundation

// The repeat editor's model, the Swift twin of tasks/web/src/recurrence-controls.ts. Both read the same cases
// (tasks/parity/fixtures/recurrence.json), so a rule reads and writes the same on the web and on the Mac.
// feature: task.field.recurrence

public enum RepeatFrequency: String, CaseIterable, Sendable {
    case none, daily, weekdays, weekly, monthly, yearly
}

public struct RepeatOptions: Equatable, Sendable {
    public var frequency: RepeatFrequency
    public var interval: Int
    public var days: [String]
    public var monthDay: Int
    public var month: Int
    public var afterCompletion: Bool
    public var preserved: String?

    public init(
        frequency: RepeatFrequency, interval: Int, days: [String], monthDay: Int, month: Int, afterCompletion: Bool,
        preserved: String? = nil
    ) {
        self.frequency = frequency
        self.interval = interval
        self.days = days
        self.monthDay = monthDay
        self.month = month
        self.afterCompletion = afterCompletion
        self.preserved = preserved
    }
}

public enum Recurrence {
    public static let days = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
    static let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

    static func reference(_ date: String) -> (weekday: Int, day: Int, month: Int) {
        let text = date.isEmpty ? "2026-01-01" : String(date.prefix(10))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let parts = text.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3,
            let value = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12))
        else { return (0, 1, 1) }
        // Monday-first index, as REPEAT_DAYS.
        let weekday = (calendar.component(.weekday, from: value) + 5) % 7
        return (weekday, parts[2], parts[1])
    }

    /// The editor's options for a stored rule; a rule it cannot edit is kept as `preserved`.
    public static func read(_ value: String, date: String) -> RepeatOptions {
        let ref = reference(date)
        let base = RepeatOptions(
            frequency: value.isEmpty ? .none : .daily, interval: 1, days: [days[ref.weekday]], monthDay: ref.day,
            month: ref.month, afterCompletion: false)
        if value.isEmpty { return base }
        var preserved = base
        preserved.preserved = value
        if value.lowercased().hasPrefix("rrule:") { return readRule(value, base: base) ?? preserved }
        let normalized = value.trimmingCharacters(in: .whitespaces).lowercased()
        if ["every weekday", "every workday"].contains(normalized) {
            var out = base
            out.frequency = .weekdays
            return out
        }
        let aliases = [
            "daily": "every day", "weekly": "every week", "monthly": "every month", "yearly": "every year",
            "quarterly": "every 3 months",
        ]
        let text = aliases[normalized] ?? normalized
        if let match = text.firstMatch(of: #/^every(!)? (?:(\d+) )?(day|week|month|year)s?$/#) {
            var out = base
            out.frequency = ["day": .daily, "week": .weekly, "month": .monthly, "year": .yearly][String(match.3)]!
            out.interval = Int(match.2 ?? "1") ?? 1
            out.afterCompletion = match.1 != nil || text == "every day" || text == "every week"
            return out
        }
        if let match = text.firstMatch(of: #/^every (?:(\d+) weeks? )?(mon|tue|wed|thu|fri|sat|sun)[a-z]*$/#) {
            var out = base
            out.frequency = .weekly
            out.interval = Int(match.1 ?? "1") ?? 1
            out.days = [String(match.2.prefix(2)).uppercased()]
            return out
        }
        if text == "every 30th" {
            var out = base
            out.frequency = .monthly
            out.monthDay = 30
            return out
        }
        if let match = text.firstMatch(of: #/^every (\d+)(?:st|nd|rd|th) ([a-z]+)$/#) {
            var out = base
            out.frequency = .yearly
            out.monthDay = Int(match.1) ?? 1
            out.month = (months.firstIndex(of: String(match.2.prefix(3))) ?? -1) + 1
            return out
        }
        return preserved
    }

    static func readRule(_ value: String, base: RepeatOptions) -> RepeatOptions? {
        var fields: [String: String] = [:]
        for part in value.dropFirst(6).uppercased().split(separator: ";") {
            let pair = part.split(separator: "=", maxSplits: 1).map(String.init)
            fields[pair[0]] = pair.count > 1 ? pair[1] : ""
        }
        guard let frequency = fields["FREQ"]?.lowercased(), ["daily", "weekly", "monthly", "yearly"].contains(frequency)
        else { return nil }
        let allowed: Set<String> = ["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYSETPOS", "BYMONTH"]
        if fields.keys.contains(where: { !allowed.contains($0) }) { return nil }
        let byDay = fields["BYDAY"].map { $0.split(separator: ",").map(String.init) }
        if let byDay, byDay.contains(where: { !days.contains($0) }) { return nil }
        let monthDays = fields["BYMONTHDAY"].map { $0.split(separator: ",").map { Int($0) ?? 0 } }
        let hasDay = fields["BYDAY"] != nil
        let hasMonthDay = fields["BYMONTHDAY"] != nil
        let hasMonth = fields["BYMONTH"] != nil
        switch frequency {
        case "daily" where hasDay || hasMonthDay || hasMonth: return nil
        case "weekly" where hasMonthDay || hasMonth: return nil
        case "monthly" where hasDay || hasMonth: return nil
        case "yearly":
            if hasDay || (fields["BYMONTH"]?.contains(",") ?? false) { return nil }
            if let monthDays, monthDays.count != 1,
                !(monthDays.count == 2 && monthDays[1] == -1 && fields["BYSETPOS"] != nil)
            {
                return nil
            }
        default: break
        }
        if let position = fields["BYSETPOS"], position != "1" || !(monthDays?.contains(-1) ?? false) { return nil }
        var out = base
        out.frequency = RepeatFrequency(rawValue: frequency)!
        out.interval = Int(fields["INTERVAL"] ?? "1") ?? 1
        out.days = byDay ?? base.days
        out.month = Int(fields["BYMONTH"] ?? "") ?? base.month
        if let first = monthDays?.first(where: { $0 > 0 }) {
            out.monthDay = first
        } else if monthDays?.contains(-1) ?? false {
            out.monthDay = -1
        }
        return out
    }

    /// The stored rule for the editor's options.
    public static func write(_ value: RepeatOptions) -> String {
        if let preserved = value.preserved { return preserved }
        switch value.frequency {
        case .none: return ""
        case .weekdays: return "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"
        default: break
        }
        let unit = [RepeatFrequency.daily: "day", .weekly: "week", .monthly: "month", .yearly: "year"][value.frequency]!
        if value.afterCompletion { return "every! \(value.interval) \(unit)\(value.interval == 1 ? "" : "s")" }
        var result = "RRULE:FREQ=\(value.frequency.rawValue.uppercased());INTERVAL=\(value.interval)"
        if value.frequency == .weekly {
            let chosen = days.filter { value.days.contains($0) }.joined(separator: ",")
            result += ";BYDAY=\(chosen.isEmpty ? (value.days.first ?? "MO") : chosen)"
        }
        if value.frequency == .monthly {
            result += value.monthDay == -1 ? ";BYMONTHDAY=-1" : ";BYMONTHDAY=\(value.monthDay),-1;BYSETPOS=1"
        }
        if value.frequency == .yearly {
            result += ";BYMONTH=\(value.month);BYMONTHDAY=\(value.monthDay)\(value.monthDay > 28 ? ",-1;BYSETPOS=1" : "")"
        }
        return result
    }

    /// Whether `options` is the standard Mon–Fri weekday repeat (frequency .weekdays or weekly MO..FR interval 1).
    public static func isWeekdays(_ options: RepeatOptions) -> Bool {
        if options.preserved != nil || options.afterCompletion || options.interval != 1 { return false }
        if options.frequency == .weekdays { return true }
        return options.frequency == .weekly && options.days.count == 5 && days.prefix(5).allSatisfy { options.days.contains($0) }
    }

    private static func daysInMonth(year: Int, month: Int) -> Int {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        guard let date = calendar.date(from: DateComponents(year: year, month: month, day: 1, hour: 12)),
            let range = calendar.range(of: .day, in: .month, for: date)
        else { return 31 }
        return range.count
    }

    /// The first calendar day on or after `from` (YYYY-MM-DD) that matches `rule` (web recurrence-controls firstOccurrence).
    public static func firstDate(_ rule: String, from: String) -> String {
        let parts = from.split(separator: "-").compactMap { Int($0) }
        guard !rule.isEmpty, from.count == 10, parts.count == 3 else { return "" }
        let options = read(rule, date: from)
        if options.frequency == .none { return "" }
        if options.preserved != nil || options.afterCompletion || options.frequency == .daily { return from }
        let year = parts[0]
        let month = parts[1]
        if options.frequency == .weekdays || options.frequency == .weekly {
            let allowed = options.frequency == .weekdays ? Array(days.prefix(5)) : options.days
            for offset in 0..<7 {
                let candidate = TaskDates.shift(from, days: offset)
                let code = days[(TaskDates.weekday(candidate) + 6) % 7]
                if allowed.contains(code) { return candidate }
            }
            return from
        }
        if options.frequency == .monthly {
            for offset in 0..<2 {
                let total = year * 12 + (month - 1) + offset
                let y = total / 12
                let m = total % 12 + 1
                let last = daysInMonth(year: y, month: m)
                let d = options.monthDay == -1 ? last : min(options.monthDay, last)
                let candidate = String(format: "%04d-%02d-%02d", y, m, d)
                if candidate >= from { return candidate }
            }
            return from
        }
        for offset in 0..<2 {
            let y = year + offset
            let last = daysInMonth(year: y, month: options.month)
            let d = options.monthDay == -1 ? last : min(options.monthDay, last)
            let candidate = String(format: "%04d-%02d-%02d", y, options.month, d)
            if candidate >= from { return candidate }
        }
        return from
    }

    /// The short summary rows and the date picker show.
    public static func label(_ rule: String) -> String {
        if rule.isEmpty { return "Repeat" }
        let repeatOptions = read(rule, date: "")
        if repeatOptions.preserved != nil { return "Custom repeat" }
        if isWeekdays(repeatOptions) { return "Weekdays" }
        let summary: String
        if repeatOptions.interval == 1 {
            summary = [
                RepeatFrequency.none: "Repeat", .daily: "Daily", .weekdays: "Weekdays", .weekly: "Weekly",
                .monthly: "Monthly", .yearly: "Yearly",
            ][repeatOptions.frequency]!
        } else {
            let unit = [
                RepeatFrequency.none: "days", .daily: "days", .weekdays: "weekdays", .weekly: "weeks",
                .monthly: "months", .yearly: "years",
            ][repeatOptions.frequency]!
            summary = "Every \(repeatOptions.interval) \(unit)"
        }
        var day = ""
        if repeatOptions.frequency == .monthly {
            if repeatOptions.monthDay == -1 {
                day = " on the last day"
            } else if repeatOptions.monthDay > 28 {
                day = " on the \(repeatOptions.monthDay)\(repeatOptions.monthDay == 31 ? "st" : "th") (or last day)"
            }
        }
        return summary + day + (repeatOptions.afterCompletion ? " · after completion" : "")
    }
}
