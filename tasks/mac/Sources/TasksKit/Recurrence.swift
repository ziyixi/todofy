import Foundation

// Full RFC 5545 recurrence model, serializer, natural-language parser, deterministic calendar stepper, and 0ms local
// preview — the Swift twin of packages/task-dates/src/recurrence.ts + recurrence-parse.ts. Both read the same shared
// parity cases (tasks/parity/fixtures/recurrence.json).
// feature: task.field.recurrence

public enum RepeatFrequency: String, CaseIterable, Sendable {
    case none, daily, weekdays, weekly, monthly, yearly
}

public enum RepeatMonthlyMode: String, CaseIterable, Sendable {
    case day, weekday
}

public enum RepeatEndMode: String, CaseIterable, Sendable {
    case never, until, count
}

public struct RepeatOptions: Equatable, Sendable {
    public var frequency: RepeatFrequency
    public var interval: Int
    public var days: [String]
    public var monthlyMode: RepeatMonthlyMode
    public var monthDay: Int
    public var monthDays: [Int]
    public var weekdayOrdinal: Int
    public var weekdayTarget: String
    public var month: Int
    public var months: [Int]
    public var afterCompletion: Bool
    public var endMode: RepeatEndMode
    public var until: String
    public var count: Int
    public var preserved: String?

    public init(
        frequency: RepeatFrequency,
        interval: Int,
        days: [String],
        monthlyMode: RepeatMonthlyMode = .day,
        monthDay: Int,
        monthDays: [Int]? = nil,
        weekdayOrdinal: Int = 1,
        weekdayTarget: String = "MO",
        month: Int,
        months: [Int]? = nil,
        afterCompletion: Bool,
        endMode: RepeatEndMode = .never,
        until: String = "",
        count: Int = 5,
        preserved: String? = nil
    ) {
        self.frequency = frequency
        self.interval = interval
        self.days = days
        self.monthlyMode = monthlyMode
        self.monthDay = monthDay
        self.monthDays = monthDays ?? [monthDay]
        self.weekdayOrdinal = weekdayOrdinal
        self.weekdayTarget = weekdayTarget
        self.month = month
        self.months = months ?? [month]
        self.afterCompletion = afterCompletion
        self.endMode = endMode
        self.until = until
        self.count = count
        self.preserved = preserved
    }
}

public struct LocalSchedulePreview: Equatable, Sendable {
    public let dueDate: String
    public let rule: String
    public let label: String
}

public enum Recurrence {
    public static let days = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
    public static let weekdayCodes = ["MO", "TU", "WE", "TH", "FR"]
    public static let weekendCodes = ["SA", "SU"]
    public static let monthShort = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let dayShort = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    private static let dayMap: [String: String] = [
        "mon": "MO", "monday": "MO", "tue": "TU", "tues": "TU", "tuesday": "TU",
        "wed": "WE", "wednesday": "WE", "thu": "TH", "thur": "TH", "thurs": "TH", "thursday": "TH",
        "fri": "FR", "friday": "FR", "sat": "SA", "saturday": "SA", "sun": "SU", "sunday": "SU",
    ]
    private static let monthMap: [String: Int] = [
        "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
        "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
        "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9,
        "oct": 10, "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12,
    ]
    private static let ordMap: [String: Int] = [
        "1st": 1, "first": 1, "2nd": 2, "second": 2, "3rd": 3, "third": 3, "4th": 4, "fourth": 4, "last": -1,
    ]
    private static let ordLabel: [Int: String] = [1: "1st", 2: "2nd", 3: "3rd", 4: "4th", -1: "Last"]

    public static func validCalendarDay(_ value: String) -> Bool {
        guard value.count == 10 else { return false }
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, parts[1] >= 1, parts[1] <= 12, parts[2] >= 1 else { return false }
        return parts[2] <= daysInMonth(year: parts[0], month: parts[1])
    }

    public static func daysInMonth(year: Int, month: Int) -> Int {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        guard let date = calendar.date(from: DateComponents(year: year, month: month, day: 1, hour: 12)),
            let range = calendar.range(of: .day, in: .month, for: date)
        else { return 31 }
        return range.count
    }

    private static func formatDay(_ year: Int, _ month: Int, _ day: Int) -> String {
        String(format: "%04d-%02d-%02d", year, month, day)
    }

    private static func mondayIndex(_ date: String) -> Int {
        (TaskDates.weekday(date) + 6) % 7
    }

    public static func ordinalWeekday(of date: String) -> (ordinal: Int, target: String) {
        let safe = validCalendarDay(date) ? date : "2026-01-01"
        let day = Int(safe.suffix(2)) ?? 1
        let nth = (day - 1) / 7 + 1
        return (nth <= 4 ? nth : -1, days[mondayIndex(safe)])
    }

    public static func sortMonthDays(_ raw: [Int]) -> [Int] {
        let set = Set(raw)
        let pos = set.filter { $0 >= 1 && $0 <= 31 }.sorted()
        return set.contains(-1) ? pos + [-1] : pos
    }

    public static func sortMonths(_ raw: [Int]) -> [Int] {
        Array(Set(raw.filter { $0 >= 1 && $0 <= 12 })).sorted()
    }

    static func defaultOptions(_ value: String, date: String) -> RepeatOptions {
        let safe = validCalendarDay(date) ? date : "2026-01-01"
        let parts = safe.split(separator: "-").compactMap { Int($0) }
        let month = parts.count == 3 ? parts[1] : 1
        let day = parts.count == 3 ? parts[2] : 1
        let ord = ordinalWeekday(of: safe)
        return RepeatOptions(
            frequency: value.isEmpty ? .none : .daily,
            interval: 1,
            days: [ord.target],
            monthlyMode: .day,
            monthDay: day,
            monthDays: [day],
            weekdayOrdinal: ord.ordinal,
            weekdayTarget: ord.target,
            month: month,
            months: [month],
            afterCompletion: false
        )
    }

    /// The editor's options for a stored rule or natural phrase; an unsupported rule is kept as `preserved`.
    public static func read(_ value: String, date: String) -> RepeatOptions {
        let base = defaultOptions(value, date: date)
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return base }
        if let parsed = trimmed.lowercased().hasPrefix("rrule:")
            ? readRule(trimmed, base: base)
            : readPhrase(trimmed, base: base)
        {
            return parsed
        }
        var preserved = base
        preserved.preserved = value
        return preserved
    }

    private struct EndSpec {
        var endMode: RepeatEndMode = .never
        var until = ""
        var count = 5
    }

    private static func parseRuleEnd(_ fields: [String: String]) -> EndSpec? {
        let hasUntil = fields["UNTIL"] != nil
        let hasCount = fields["COUNT"] != nil
        if hasUntil && hasCount { return nil }
        if let raw = fields["UNTIL"] {
            guard raw.count == 8, raw.allSatisfy(\.isNumber) else { return nil }
            let iso = "\(raw.prefix(4))-\(raw.dropFirst(4).prefix(2))-\(raw.suffix(2))"
            guard validCalendarDay(iso) else { return nil }
            return EndSpec(endMode: .until, until: iso, count: 5)
        }
        if let raw = fields["COUNT"] {
            guard raw.count <= 3, let n = Int(raw), n >= 1, n <= 999 else { return nil }
            return EndSpec(endMode: .count, until: "", count: n)
        }
        return EndSpec()
    }

    private static func parseRuleByDay(_ byDay: String, bySetPos: String?) -> (ordinal: Int, target: String)? {
        let parts = byDay.split(separator: ",").map(String.init)
        if parts.count > 1 {
            guard let pos = bySetPos, pos == "1" || pos == "-1", let ord = Int(pos) else { return nil }
            let set = Set(parts)
            if parts.count == 5, weekdayCodes.allSatisfy({ set.contains($0) }) { return (ord, "weekday") }
            if parts.count == 2, weekendCodes.allSatisfy({ set.contains($0) }) { return (ord, "weekend") }
            return nil
        }
        guard let single = parts.first else { return nil }
        if let match = single.firstMatch(of: #/^([+-]?[1-4]|-1)(MO|TU|WE|TH|FR|SA|SU)$/#) {
            if bySetPos != nil { return nil }
            guard let ord = Int(match.1) else { return nil }
            return (ord, String(match.2))
        }
        if days.contains(single), let pos = bySetPos, ["1", "2", "3", "4", "-1"].contains(pos), let ord = Int(pos) {
            return (ord, single)
        }
        return nil
    }

    private static func readRule(_ value: String, base: RepeatOptions) -> RepeatOptions? {
        let allowed: Set<String> = ["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYSETPOS", "BYMONTH", "UNTIL", "COUNT"]
        var fields: [String: String] = [:]
        for part in value.dropFirst(6).uppercased().split(separator: ";", omittingEmptySubsequences: false) {
            let pair = part.split(separator: "=", maxSplits: 1).map(String.init)
            guard pair.count == 2, !pair[0].isEmpty, allowed.contains(pair[0]), fields[pair[0]] == nil else { return nil }
            fields[pair[0]] = pair[1]
        }
        guard let frequency = fields["FREQ"]?.lowercased(), ["daily", "weekly", "monthly", "yearly"].contains(frequency)
        else { return nil }
        let intervalRaw = fields["INTERVAL"] ?? "1"
        guard intervalRaw.count <= 3, let interval = Int(intervalRaw), interval >= 1, interval <= 365 else { return nil }
        guard let end = parseRuleEnd(fields) else { return nil }

        var out = base
        out.frequency = RepeatFrequency(rawValue: frequency)!
        out.interval = interval
        out.endMode = end.endMode
        out.until = end.until
        out.count = end.count

        if frequency == "daily" {
            if fields["BYDAY"] != nil || fields["BYMONTHDAY"] != nil || fields["BYMONTH"] != nil || fields["BYSETPOS"] != nil {
                return nil
            }
            return out
        }
        if frequency == "weekly" {
            if fields["BYMONTHDAY"] != nil || fields["BYMONTH"] != nil || fields["BYSETPOS"] != nil { return nil }
            if let raw = fields["BYDAY"] {
                let items = raw.split(separator: ",").map(String.init)
                if items.isEmpty || items.contains(where: { !days.contains($0) }) { return nil }
                out.days = days.filter { items.contains($0) }
            }
            return out
        }
        if frequency == "monthly" {
            if fields["BYMONTH"] != nil { return nil }
        } else if let rawMonths = fields["BYMONTH"] {
            let parsed = rawMonths.split(separator: ",").compactMap { Int($0) }
            if parsed.count != rawMonths.split(separator: ",").count || parsed.contains(where: { $0 < 1 || $0 > 12 }) {
                return nil
            }
            out.months = sortMonths(parsed)
            out.month = out.months.first ?? base.month
        } else if fields["BYDAY"] != nil || fields["BYMONTHDAY"] != nil {
            // Without BYMONTH these count through the whole year (RFC 5545), which RepeatOptions cannot say.
            return nil
        }
        if fields["BYDAY"] != nil && fields["BYMONTHDAY"] != nil { return nil }
        if let byDay = fields["BYDAY"] {
            guard let parsed = parseRuleByDay(byDay, bySetPos: fields["BYSETPOS"]) else { return nil }
            out.monthlyMode = .weekday
            out.weekdayOrdinal = parsed.ordinal
            out.weekdayTarget = parsed.target
            return out
        }
        if let rawDays = fields["BYMONTHDAY"] {
            let tokens = rawDays.split(separator: ",").map(String.init)
            let nums = tokens.compactMap { Int($0) }
            if nums.count != tokens.count || nums.contains(where: { $0 != -1 && ($0 < 1 || $0 > 31) }) { return nil }
            if let pos = fields["BYSETPOS"] {
                guard pos == "1", nums.count == 2, nums[1] == -1, nums[0] >= 1 else { return nil }
                out.monthDays = [nums[0]]
                out.monthDay = nums[0]
            } else {
                let sorted = sortMonthDays(nums)
                guard let first = sorted.first else { return nil }
                out.monthDays = sorted
                out.monthDay = first
            }
            out.monthlyMode = .day
            return out
        }
        if fields["BYSETPOS"] != nil { return nil }
        out.monthlyMode = .day
        return out
    }

    private static func stripEndSuffix(_ text: String) -> (core: String, end: EndSpec)? {
        let collapsed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        let untilMatch = collapsed.firstMatch(of: #/(?i)\s+until\s+(\S+)$/#)
        let countMatch = collapsed.firstMatch(of: #/(?i)\s+(?:for\s+)?(\d+)\s+(?:times?|occurrences?)$/#)
        if untilMatch != nil && countMatch != nil { return nil }
        if let m = untilMatch {
            let iso = String(m.1)
            guard validCalendarDay(iso) else { return nil }
            let core = String(collapsed[..<m.range.lowerBound]).trimmingCharacters(in: .whitespaces)
            if core.firstMatch(of: #/(?i)\s+(?:for\s+)?\d+\s+(?:times?|occurrences?)$/#) != nil { return nil }
            return (core, EndSpec(endMode: .until, until: iso, count: 5))
        }
        if let m = countMatch {
            guard let n = Int(m.1), n >= 1, n <= 999 else { return nil }
            let core = String(collapsed[..<m.range.lowerBound]).trimmingCharacters(in: .whitespaces)
            if core.firstMatch(of: #/(?i)\s+until\s+\S+$/#) != nil { return nil }
            return (core, EndSpec(endMode: .count, until: "", count: n))
        }
        return (collapsed, EndSpec())
    }

    private static func splitList(_ raw: String) -> [String] {
        let replaced = raw.replacingOccurrences(of: #"(?i)\s*(?:,\s*and\s+|,\s*|\s+and\s+)\s*"#, with: "|", options: .regularExpression)
        return replaced.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }.filter { !$0.isEmpty }
    }

    private static func parseWeekdayList(_ raw: String) -> [String]? {
        let tokens = splitList(raw)
        guard !tokens.isEmpty else { return nil }
        var set: Set<String> = []
        for token in tokens {
            guard let code = dayMap[token] else { return nil }
            set.insert(code)
        }
        return days.filter { set.contains($0) }
    }

    private static func parseMonthList(_ raw: String) -> [Int]? {
        let tokens = splitList(raw)
        guard !tokens.isEmpty else { return nil }
        var out: [Int] = []
        for token in tokens {
            guard let m = monthMap[token] else { return nil }
            out.append(m)
        }
        return sortMonths(out)
    }

    private static func parseMonthDayList(_ raw: String) -> [Int]? {
        let tokens = splitList(raw)
        guard !tokens.isEmpty else { return nil }
        var out: [Int] = []
        for token in tokens {
            let clean = token.hasPrefix("the ") ? String(token.dropFirst(4)) : token
            if clean == "last day" || clean == "last" {
                out.append(-1)
                continue
            }
            guard let m = clean.firstMatch(of: #/^(\d{1,2})(?:st|nd|rd|th)$/#),
                let d = Int(m.1), d >= 1, d <= 31
            else { return nil }
            out.append(d)
        }
        return sortMonthDays(out)
    }

    private static func parseOrdinalTarget(_ raw: String) -> (ordinal: Int, target: String)? {
        guard let m = raw.trimmingCharacters(in: .whitespaces)
            .firstMatch(of: #/(?i)^(?:the\s+)?(1st|first|2nd|second|3rd|third|4th|fourth|last)\s+(.+)$/#),
            let ord = ordMap[String(m.1).lowercased()]
        else { return nil }
        let rest = String(m.2).trimmingCharacters(in: .whitespaces).lowercased()
        if ["weekday", "workday", "business day"].contains(rest) {
            return (ord == 1 || ord == -1) ? (ord, "weekday") : nil
        }
        if ["weekend", "weekend day"].contains(rest) {
            return (ord == 1 || ord == -1) ? (ord, "weekend") : nil
        }
        guard let code = dayMap[rest] else { return nil }
        return (ord, code)
    }

    private static func validAnnualDate(months: [Int], days: [Int]) -> Bool {
        guard months.count == 1, let only = months.first else { return true }
        let max = daysInMonth(year: 2000, month: only)
        return days.allSatisfy { $0 == -1 || ($0 >= 1 && $0 <= max) }
    }

    private static func readPhrase(_ value: String, base: RepeatOptions) -> RepeatOptions? {
        guard let stripped = stripEndSuffix(value) else { return nil }
        let aliases = [
            "daily": "every day", "everyday": "every day", "weekly": "every week", "monthly": "every month",
            "yearly": "every year", "annually": "every year", "quarterly": "every 3 months",
            "weekdays": "every weekday", "weekends": "every weekend",
        ]
        let raw = stripped.core.lowercased()
        let normalized = aliases[raw] ?? raw
        let explicitBang = normalized.hasPrefix("every!")
        let afterCompletion = explicitBang || normalized == "every day" || normalized == "every week"
        let plain = normalized.replacingOccurrences(of: #"^every!\s*"#, with: "every ", options: .regularExpression)

        var out = base
        out.endMode = stripped.end.endMode
        out.until = stripped.end.until
        out.count = stripped.end.count

        if plain == "every weekday" || plain == "every workday" {
            if explicitBang { return nil }
            out.frequency = out.endMode == .never ? .weekdays : .weekly
            out.interval = 1
            out.days = weekdayCodes
            return out
        }
        if plain == "every weekend" {
            if explicitBang { return nil }
            out.frequency = .weekly
            out.interval = 1
            out.days = weekendCodes
            return out
        }
        if let m = plain.firstMatch(of: #/^every (?:(\d{1,3}) )?(day|week|month|year)s?$/#) {
            guard let n = Int(m.1 ?? "1"), n >= 1, n <= 365 else { return nil }
            out.frequency = ["day": .daily, "week": .weekly, "month": .monthly, "year": .yearly][String(m.2)]!
            out.interval = n
            out.afterCompletion = afterCompletion
            return out
        }
        if let m = plain.firstMatch(of: #/^every (?:(\d{1,3}) weeks? (?:on )?|weeks? (?:on )?)?(.+)$/#),
            let n = Int(m.1 ?? "1"), n >= 1, n <= 365,
            let list = parseWeekdayList(String(m.2))
        {
            if explicitBang { return nil }
            out.frequency = .weekly
            out.interval = n
            out.days = list
            return out
        }
        if explicitBang { return nil }
        if let yearly = readYearlyPhrase(plain, base: out) { return yearly }
        return readMonthlyPhrase(plain, base: out)
    }

    private static func readYearlyPhrase(_ plain: String, base: RepeatOptions) -> RepeatOptions? {
        if let m = plain.firstMatch(of: #/^every (?:(\d{1,3}) years? |years? )?(?:on )?(?:the )?(.+?)\s+(?:of|in)\s+(.+)$/#),
            let interval = Int(m.1 ?? "1"), interval >= 1, interval <= 365,
            let months = parseMonthList(String(m.3))
        {
            return buildYearly(base, interval: interval, months: months, body: String(m.2))
        }
        if let m = plain.firstMatch(of: #/^every (\d{1,2})(?:st|nd|rd|th) ([a-z]+)$/#),
            let day = Int(m.1), let month = monthMap[String(m.2)],
            validAnnualDate(months: [month], days: [day])
        {
            var out = base
            out.frequency = .yearly
            out.interval = 1
            out.monthlyMode = .day
            out.monthDay = day
            out.monthDays = [day]
            out.month = month
            out.months = [month]
            return out
        }
        if let m = plain.firstMatch(of: #/^every (?:(\d{1,3}) years? (?:in |on )?)?(.+?)\s+on\s+(?:the\s+)?(.+)$/#),
            let interval = Int(m.1 ?? "1"), interval >= 1, interval <= 365,
            let months = parseMonthList(String(m.2))
        {
            return buildYearly(base, interval: interval, months: months, body: String(m.3))
        }
        return nil
    }

    private static func buildYearly(_ base: RepeatOptions, interval: Int, months: [Int], body: String) -> RepeatOptions? {
        guard let firstMonth = months.first else { return nil }
        var out = base
        out.frequency = .yearly
        out.interval = interval
        out.month = firstMonth
        out.months = months
        if let ord = parseOrdinalTarget(body) {
            out.monthlyMode = .weekday
            out.weekdayOrdinal = ord.ordinal
            out.weekdayTarget = ord.target
            return out
        }
        if let parsedDays = parseMonthDayList(body), let firstDay = parsedDays.first,
            validAnnualDate(months: months, days: parsedDays)
        {
            out.monthlyMode = .day
            out.monthDay = firstDay
            out.monthDays = parsedDays
            return out
        }
        return nil
    }

    private static func readMonthlyPhrase(_ plain: String, base: RepeatOptions) -> RepeatOptions? {
        guard let m = plain.firstMatch(of: #/^every (?:(\d{1,3}) months? |months? )?(?:on )?(?:the )?(.+)$/#),
            let interval = Int(m.1 ?? "1"), interval >= 1, interval <= 365
        else { return nil }
        let body = String(m.2).trimmingCharacters(in: .whitespaces)
        var out = base
        out.frequency = .monthly
        out.interval = interval
        if let ord = parseOrdinalTarget(body) {
            out.monthlyMode = .weekday
            out.weekdayOrdinal = ord.ordinal
            out.weekdayTarget = ord.target
            return out
        }
        if let parsedDays = parseMonthDayList(body), let firstDay = parsedDays.first {
            out.monthlyMode = .day
            out.monthDay = firstDay
            out.monthDays = parsedDays
            return out
        }
        return nil
    }

    private static func writeEndSuffix(_ value: RepeatOptions, rrule: Bool) -> String {
        if value.endMode == .until, validCalendarDay(value.until) {
            return rrule ? ";UNTIL=\(value.until.replacingOccurrences(of: "-", with: ""))" : " until \(value.until)"
        }
        if value.endMode == .count, value.count >= 1, value.count <= 999 {
            return rrule ? ";COUNT=\(value.count)" : " for \(value.count) \(value.count == 1 ? "time" : "times")"
        }
        return ""
    }

    private static func writeMonthlyClause(_ value: RepeatOptions, yearly: Bool) -> String {
        if value.monthlyMode == .weekday {
            let ord = value.weekdayOrdinal
            if value.weekdayTarget == "weekday" { return ";BYDAY=MO,TU,WE,TH,FR;BYSETPOS=\(ord == -1 ? -1 : 1)" }
            if value.weekdayTarget == "weekend" { return ";BYDAY=SA,SU;BYSETPOS=\(ord == -1 ? -1 : 1)" }
            let prefix = ord > 0 ? "+\(ord)" : "\(ord)"
            return ";BYDAY=\(prefix)\(value.weekdayTarget)"
        }
        let sorted = sortMonthDays(value.monthDays.isEmpty ? [value.monthDay] : value.monthDays)
        if sorted.count == 1, let only = sorted.first {
            if only == -1 { return ";BYMONTHDAY=-1" }
            if !yearly { return ";BYMONTHDAY=\(only),-1;BYSETPOS=1" }
            let singleMonth = (value.months.isEmpty ? [value.month] : value.months).count == 1
            return ";BYMONTHDAY=\(only)\(singleMonth && only > 28 ? ",-1;BYSETPOS=1" : "")"
        }
        return ";BYMONTHDAY=\(sorted.map(String.init).joined(separator: ","))"
    }

    /// The canonical RFC 5545 RRULE (or `every! ...` completion rule) for the editor's options.
    public static func write(_ value: RepeatOptions) -> String {
        if let preserved = value.preserved { return preserved }
        if value.frequency == .none { return "" }
        if value.frequency == .weekdays && value.endMode == .never { return "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }
        let freq: RepeatFrequency = value.frequency == .weekdays ? .weekly : value.frequency
        let chosenDays = value.frequency == .weekdays ? weekdayCodes : value.days
        let interval = max(1, min(365, value.interval))
        let unit = [RepeatFrequency.daily: "day", .weekly: "week", .monthly: "month", .yearly: "year"][freq]!
        if value.afterCompletion && supportsAfterCompletion(value) {
            return "every! \(interval) \(unit)\(interval == 1 ? "" : "s")\(writeEndSuffix(value, rrule: false))"
        }
        var result = "RRULE:FREQ=\(freq.rawValue.uppercased());INTERVAL=\(interval)"
        if freq == .weekly {
            let ordered = days.filter { chosenDays.contains($0) }.joined(separator: ",")
            result += ";BYDAY=\(ordered.isEmpty ? (chosenDays.first ?? "MO") : ordered)"
        } else if freq == .monthly {
            result += writeMonthlyClause(value, yearly: false)
        } else if freq == .yearly {
            let months = sortMonths(value.months.isEmpty ? [value.month] : value.months)
            var copy = value
            copy.months = months
            result += ";BYMONTH=\(months.map(String.init).joined(separator: ","))\(writeMonthlyClause(copy, yearly: true))"
        }
        return result + writeEndSuffix(value, rrule: true)
    }

    public static func isWeekdays(_ options: RepeatOptions) -> Bool {
        if options.preserved != nil || options.afterCompletion || options.interval != 1 || options.endMode != .never {
            return false
        }
        if options.frequency == .weekdays { return true }
        return options.frequency == .weekly && options.days.count == 5 && weekdayCodes.allSatisfy { options.days.contains($0) }
    }

    public static func isWeekends(_ options: RepeatOptions) -> Bool {
        if options.preserved != nil || options.afterCompletion || options.interval != 1 || options.endMode != .never {
            return false
        }
        return options.frequency == .weekly && options.days.count == 2 && weekendCodes.allSatisfy { options.days.contains($0) }
    }

    public static func supportsAfterCompletion(_ options: RepeatOptions) -> Bool {
        if options.preserved != nil || options.frequency == .none || options.frequency == .weekdays { return false }
        if options.frequency == .monthly {
            let list = options.monthDays.isEmpty ? [options.monthDay] : options.monthDays
            return options.monthlyMode == .day && list.count == 1 && list[0] != -1
        }
        if options.frequency == .yearly {
            let list = options.monthDays.isEmpty ? [options.monthDay] : options.monthDays
            let months = options.months.isEmpty ? [options.month] : options.months
            return options.monthlyMode == .day && months.count == 1 && list.count == 1 && list[0] != -1
        }
        return true
    }

    private static func daysForMonth(year: Int, month: Int, options: RepeatOptions) -> [Int] {
        let last = daysInMonth(year: year, month: month)
        if options.monthlyMode == .weekday {
            let allowed: [String] = options.weekdayTarget == "weekday" ? weekdayCodes
                : options.weekdayTarget == "weekend" ? weekendCodes : [options.weekdayTarget]
            var matching: [Int] = []
            for day in 1...last {
                let code = days[mondayIndex(formatDay(year, month, day))]
                if allowed.contains(code) { matching.append(day) }
            }
            guard !matching.isEmpty else { return [] }
            if options.weekdayOrdinal == -1 { return [matching.last!] }
            let idx = options.weekdayOrdinal - 1
            return idx >= 0 && idx < matching.count ? [matching[idx]] : []
        }
        let source = options.monthDays.isEmpty ? [options.monthDay] : options.monthDays
        var set: Set<Int> = []
        for d in source {
            if d == -1 { set.insert(last) }
            else if d >= 1 && d <= 31 { set.insert(min(d, last)) }
        }
        return set.sorted()
    }

    private static func diffDays(from: String, to: String) -> Int {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        let f = from.split(separator: "-").compactMap { Int($0) }
        let t = to.split(separator: "-").compactMap { Int($0) }
        guard f.count == 3, t.count == 3,
            let d1 = cal.date(from: DateComponents(year: f[0], month: f[1], day: f[2], hour: 12)),
            let d2 = cal.date(from: DateComponents(year: t[0], month: t[1], day: t[2], hour: 12))
        else { return 0 }
        return Int(round(d2.timeIntervalSince(d1) / 86_400))
    }

    private static func findMatchingDate(_ options: RepeatOptions, anchor: String, from: String, inclusive: Bool) -> String {
        if options.afterCompletion {
            if inclusive { return from }
            let p = from.split(separator: "-").compactMap { Int($0) }
            guard p.count == 3 else { return "" }
            switch options.frequency {
            case .daily: return TaskDates.shift(from, days: options.interval)
            case .weekly: return TaskDates.shift(from, days: options.interval * 7)
            case .monthly:
                let total = p[0] * 12 + (p[1] - 1) + options.interval
                let y = total / 12
                let m = total % 12 + 1
                return formatDay(y, m, min(p[2], daysInMonth(year: y, month: m)))
            case .yearly:
                let y = p[0] + options.interval
                return formatDay(y, p[1], min(p[2], daysInMonth(year: y, month: p[1])))
            default: return ""
            }
        }
        if options.frequency == .daily {
            if inclusive { return from }
            let start = TaskDates.shift(from, days: 1)
            let diff = diffDays(from: anchor, to: start)
            let rem = ((diff % options.interval) + options.interval) % options.interval
            return rem == 0 ? start : TaskDates.shift(start, days: options.interval - rem)
        }
        if options.frequency == .weekdays || options.frequency == .weekly {
            let allowed = options.frequency == .weekdays ? weekdayCodes : options.days
            let anchorMon = TaskDates.shift(anchor, days: -mondayIndex(anchor))
            let start = inclusive ? from : TaskDates.shift(from, days: 1)
            let startMon = TaskDates.shift(start, days: -mondayIndex(start))
            let weekDiff = Int(floor(Double(diffDays(from: anchorMon, to: startMon)) / 7.0))
            let step = inclusive ? 1 : options.interval
            let rem = ((weekDiff % step) + step) % step
            var blockMon = rem == 0 ? startMon : TaskDates.shift(startMon, days: (step - rem) * 7)
            for _ in 0..<3 {
                for offset in 0..<7 {
                    let candidate = TaskDates.shift(blockMon, days: offset)
                    if candidate >= start && allowed.contains(days[offset]) { return candidate }
                }
                blockMon = TaskDates.shift(blockMon, days: step * 7)
            }
            return ""
        }
        let start = inclusive ? from : TaskDates.shift(from, days: 1)
        let aParts = anchor.split(separator: "-").compactMap { Int($0) }
        let sParts = start.split(separator: "-").compactMap { Int($0) }
        guard aParts.count == 3, sParts.count == 3 else { return "" }
        let step = inclusive ? 1 : options.interval
        if options.frequency == .monthly {
            let anchorYM = aParts[0] * 12 + (aParts[1] - 1)
            let startYM = sParts[0] * 12 + (sParts[1] - 1)
            let diff = startYM - anchorYM
            let rem = ((diff % step) + step) % step
            var ym = rem == 0 ? startYM : startYM + (step - rem)
            for _ in 0..<60 {
                let y = ym / 12
                let m = ym % 12 + 1
                for d in daysForMonth(year: y, month: m, options: options) {
                    let candidate = formatDay(y, m, d)
                    if candidate >= start { return candidate }
                }
                ym += step
            }
            return ""
        }
        if options.frequency == .yearly {
            let diff = sParts[0] - aParts[0]
            let rem = ((diff % step) + step) % step
            var y = rem == 0 ? sParts[0] : sParts[0] + (step - rem)
            let months = sortMonths(options.months.isEmpty ? [options.month] : options.months)
            for _ in 0..<40 {
                for m in months {
                    for d in daysForMonth(year: y, month: m, options: options) {
                        let candidate = formatDay(y, m, d)
                        if candidate >= start { return candidate }
                    }
                }
                y += step
            }
        }
        return ""
    }

    /// The first calendar day on or after `from` (YYYY-MM-DD) matching `rule`, respecting `UNTIL`.
    public static func firstDate(_ rule: String, from: String) -> String {
        guard !rule.isEmpty, validCalendarDay(from) else { return "" }
        let options = read(rule, date: from)
        if options.frequency == .none { return "" }
        if options.preserved != nil { return from }
        let candidate = findMatchingDate(options, anchor: from, from: from, inclusive: true)
        if candidate.isEmpty { return "" }
        if options.endMode == .until, !options.until.isEmpty, candidate > options.until { return "" }
        return candidate
    }

    public static func nextDate(_ options: RepeatOptions, anchor: String, after: String) -> String {
        guard validCalendarDay(anchor), validCalendarDay(after) else { return "" }
        let candidate = findMatchingDate(options, anchor: anchor, from: after, inclusive: false)
        if candidate.isEmpty { return "" }
        if options.endMode == .until, !options.until.isEmpty, candidate > options.until { return "" }
        return candidate
    }

    private static func ordinalNumber(_ n: Int) -> String {
        let mod100 = n % 100
        if mod100 >= 11 && mod100 <= 13 { return "\(n)th" }
        switch n % 10 {
        case 1: return "\(n)st"
        case 2: return "\(n)nd"
        case 3: return "\(n)rd"
        default: return "\(n)th"
        }
    }

    private static func weekdayPatternLabel(_ options: RepeatOptions) -> String {
        let ord = ordLabel[options.weekdayOrdinal] ?? "1st"
        if options.weekdayTarget == "weekday" { return "\(ord) weekday" }
        if options.weekdayTarget == "weekend" { return "\(ord) weekend day" }
        let idx = days.firstIndex(of: options.weekdayTarget) ?? 0
        return "\(ord) \(dayShort[idx])"
    }

    private static func monthDaysSummary(_ raw: [Int]) -> String {
        sortMonthDays(raw).map { $0 == -1 ? "last day" : ordinalNumber($0) }.joined(separator: ", ")
    }

    private static func monthsSummary(_ raw: [Int]) -> String {
        sortMonths(raw).map { monthShort[$0 - 1] }.joined(separator: ", ")
    }

    /// Clear human-readable summary shown in task rows, picker trigger, and 0ms live preview.
    public static func label(_ rule: String) -> String {
        if rule.isEmpty { return "Repeat" }
        let options = read(rule, date: "")
        if options.preserved != nil { return "Custom repeat" }
        if isWeekdays(options) { return "Weekdays" }
        if isWeekends(options) { return "Weekends" }
        let summary: String
        if options.interval == 1 {
            summary = [
                RepeatFrequency.none: "Repeat", .daily: "Daily", .weekdays: "Weekdays", .weekly: "Weekly",
                .monthly: "Monthly", .yearly: "Yearly",
            ][options.frequency]!
        } else {
            let unit = [
                RepeatFrequency.none: "days", .daily: "days", .weekdays: "weekdays", .weekly: "weeks",
                .monthly: "months", .yearly: "years",
            ][options.frequency]!
            summary = "Every \(options.interval) \(unit)"
        }
        var detail = ""
        if options.frequency == .monthly {
            if options.monthlyMode == .weekday {
                detail = " · \(weekdayPatternLabel(options))"
            } else {
                let list = sortMonthDays(options.monthDays.isEmpty ? [options.monthDay] : options.monthDays)
                if list.count > 1 {
                    detail = " · \(monthDaysSummary(list))"
                } else if let only = list.first {
                    if only == -1 { detail = " on the last day" }
                    else if only > 28 { detail = " on the \(ordinalNumber(only)) (or last day)" }
                }
            }
        } else if options.frequency == .yearly {
            let months = sortMonths(options.months.isEmpty ? [options.month] : options.months)
            let monthText = monthsSummary(months)
            if options.monthlyMode == .weekday {
                detail = " · \(weekdayPatternLabel(options)) of \(monthText)"
            } else {
                let list = sortMonthDays(options.monthDays.isEmpty ? [options.monthDay] : options.monthDays)
                if months.count == 1 && list.count == 1 && list[0] != -1 {
                    detail = ""
                } else if list.count == 1 && list[0] == -1 {
                    detail = " · Last day of \(monthText)"
                } else {
                    detail = " · \(monthText) (\(monthDaysSummary(list)))"
                }
            }
        }
        let completion = options.afterCompletion ? " · after completion" : ""
        let end: String
        if options.endMode == .until, !options.until.isEmpty {
            end = " · until \(options.until)"
        } else if options.endMode == .count {
            end = " · \(options.count) \(options.count == 1 ? "time" : "times")"
        } else {
            end = ""
        }
        return summary + detail + completion + end
    }

    public static func shortStartDate(_ date: String, today: String) -> String {
        guard validCalendarDay(date) else { return date }
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return date }
        let weekday = dayShort[mondayIndex(date)]
        let month = monthShort[parts[1] - 1]
        let todayYear = validCalendarDay(today) ? (Int(today.prefix(4)) ?? parts[0]) : parts[0]
        let includeYear = parts[0] != todayYear && (!validCalendarDay(today) || abs(diffDays(from: today, to: date)) >= 300)
        return includeYear ? "\(weekday), \(month) \(parts[2]), \(parts[0])" : "\(weekday), \(month) \(parts[2])"
    }

    /// 0ms local live preview for typed recurrence phrases or RRULEs (web localSchedulePreview).
    public static func preview(_ text: String, from today: String) -> LocalSchedulePreview? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, validCalendarDay(today) else { return nil }
        let parsed = read(trimmed, date: today)
        guard parsed.preserved == nil, parsed.frequency != .none else { return nil }
        let rule = write(parsed)
        guard !rule.isEmpty else { return nil }
        let start = firstDate(rule, from: today)
        guard !start.isEmpty else { return nil }
        return LocalSchedulePreview(dueDate: start, rule: rule, label: "\(label(rule)) · Starts \(shortStartDate(start, today: today))")
    }

    public static func nextPreview(_ rule: String, anchorDate: String, today: String) -> String {
        guard !rule.isEmpty else { return "" }
        let ref = validCalendarDay(anchorDate) ? anchorDate : today
        guard validCalendarDay(ref) else { return "" }
        let options = read(rule, date: ref)
        guard options.preserved == nil, options.frequency != .none else { return "" }
        if options.endMode == .count && options.count == 1 { return "Final occurrence" }
        let base = validCalendarDay(anchorDate) ? anchorDate : firstDate(rule, from: today)
        guard !base.isEmpty else { return "No upcoming occurrence" }
        let day = validCalendarDay(today) ? today : base
        let afterDate = options.afterCompletion || day > base ? day : base
        let next = nextDate(options, anchor: base, after: afterDate)
        let label = afterDate < base ? "Next (if done today)" : "Next"
        return next.isEmpty ? "No further occurrences" : "\(label): \(shortStartDate(next, today: today))"
    }
}
