import SwiftUI
import TasksKit

/// A date, its clock time and its repeat rule, as the date panel edits them.
struct DateChoice: Equatable {
    var date = ""
    var time = ""
    var rule = ""
}

// feature: task.field.typed-time
/// What the date panel does with a typed time (the web's TypedTime): the task keeps it, or the panel says that it does
/// not and offers the ways on.
struct TypedTimeRule {
    var kept = true
    /// Makes the task Standalone, which keeps the time; nil for several tasks.
    var keep: ((TasksApi.PreviewDateResponse) -> Void)?
    /// The panel's choice is written at once, so it waits for one of the buttons; a form has taken the date already.
    var asks = false
}

// feature: task.field.schedule
/// A date property (SchedulePicker): its value as a coloured label, opening the date panel below itself. Typed text is
/// only this field's input ("tomorrow", "next fri", "YYYY-MM-DD", read by the server's PreviewDate); titles are never
/// parsed.
struct DateField: View {
    @Environment(AppModel.self) private var model
    @Binding var date: String
    var time: Binding<String>?
    /// The time beside the date where the panel has no time row (quick edit).
    var clock = ""
    var recurrence: Binding<String>?
    var deadline = false
    var typedTime = TypedTimeRule()
    var onParsed: ((TasksApi.PreviewDateResponse) -> Void)?
    @Environment(\.overlayLevel) private var level
    @Environment(\.propertyColumn) private var column
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        Button {
            open()
        } label: {
            // ui: date.panel/field
            // As the web's ScheduleTrigger: Add date or Add deadline in the text colour and a chevron after the value;
            // in the details' right column its icon always and the chevron at the far end.
            HStack(spacing: column ? 8 : 6) {
                if column || !date.isEmpty {
                    Image(systemName: icon).font(.system(size: column ? 14 : 12))
                }
                if date.isEmpty {
                    Text(deadline ? "Add deadline" : "Add date").foregroundStyle(Palette.fg2)
                } else if let rule = recurrence?.wrappedValue, !rule.isEmpty {
                    repeating(rule)
                } else {
                    Text(summary).lineLimit(1)
                }
                if column {
                    Spacer(minLength: 0)
                    PropertyChevron()
                } else {
                    Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(Palette.tick)
                }
            }
            .font(.type(column ? .detailsText : .kitS))
            .foregroundStyle(date.isEmpty ? Palette.fg2 : color)
            .padding(.horizontal, column ? 7 : 8)
            .padding(.vertical, 4)
            .frame(minHeight: column ? 34 : 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(KitHoverFill())
        .kitAnchor(anchor)
        .auditControl("picker", label: deadline ? "Deadline" : "Date")
        .accessibilityLabel(deadline ? "Deadline" : "Date")
        .accessibilityValue(date.isEmpty ? "None" : summary)
    }

    /// A repeating date: the next date matters most and is never cut. Its rule stands beside it, or under it where the
    /// field has no room for both, and wraps there if it must.
    private func repeating(_ rule: String) -> some View {
        let label = HStack(alignment: .firstTextBaseline, spacing: 3) {
            Image(systemName: "repeat").font(.system(size: 10.5))
            Text(Recurrence.label(rule)).fixedSize(horizontal: false, vertical: true)
        }
        .font(.system(size: column ? 12 : 13))
        .foregroundStyle(Palette.subtle)
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(summary).lineLimit(1)
                label
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(summary).lineLimit(1)
                label
            }
        }
        .multilineTextAlignment(.leading)
    }

    /// The web's CalendarDays for a date and CalendarRange for a deadline.
    private var icon: String {
        if deadline { return column ? "calendar.badge.exclamationmark" : "flag" }
        return "calendar"
    }

    private var summary: String {
        let text = TaskDates.label(date, today: model.today)
        let clock = time?.wrappedValue ?? clock
        return clock.isEmpty ? text : "\(text) \(clock)"
    }

    /// The web's dateColor, for a date and a deadline alike: overdue red, today green, tomorrow violet, later purple.
    /// Days ahead take cool colours, so none of them looks like an overdue one.
    private var color: Color {
        // ui: date.panel/tones
        Theme.tone(UiSpec.dateTone(date, today: model.today, place: .field))
    }

    private func open() {
        let overlays = Overlays.shared
        let date = $date
        let time = time
        let recurrence = recurrence
        let level = level
        let value = DateChoice(date: date.wrappedValue, time: time?.wrappedValue ?? "", rule: recurrence?.wrappedValue ?? "")
        // surface: date.panel
        overlays.open(key, from: level, at: overlays.rect(of: anchor.view)) {
            DatePanel(value: value, deadline: deadline, showsTime: time != nil, showsRepeat: recurrence != nil, formField: true,
                      typedTime: typedTime, onParsed: onParsed) { choice, done in
                date.wrappedValue = choice.date
                time?.wrappedValue = choice.time
                recurrence?.wrappedValue = choice.rule
                if done { overlays.dismiss(from: level) }
            }
        }
    }
}

/// The date panel (the web's SchedulePicker, drawn as frosted glass): a typed date, quick dates with their weekday,
/// the month calendar, and for a task's date its time and repeat rule.
struct DatePanel: View {
    @Environment(AppModel.self) private var model
    let deadline: Bool
    let showsTime: Bool
    let showsRepeat: Bool
    let formField: Bool
    var typedTime: TypedTimeRule
    var onParsed: ((TasksApi.PreviewDateResponse) -> Void)?
    /// Every change; `done` when the choice ends the panel (a quick date, a day, a typed date).
    let onChange: (DateChoice, Bool) -> Void
    @Environment(\.overlayLevel) private var level
    @State private var value: DateChoice
    @State private var month = ""
    @State private var text = ""
    @State private var error = ""
    @State private var parsing = false
    /// A typed date whose time the task does not keep.
    @State private var dropped: TasksApi.PreviewDateResponse?
    @State private var customTime = false
    /// After the time or repeat rule changed, picking a day keeps the panel open.
    @State private var adjusted = false
    /// Whether the current date was auto-filled from choosing Repeat on an undated task.
    @State private var autoDate = false

    init(value: DateChoice, deadline: Bool = false, showsTime: Bool = false, showsRepeat: Bool = false, formField: Bool = false,
         typedTime: TypedTimeRule = TypedTimeRule(), onParsed: ((TasksApi.PreviewDateResponse) -> Void)? = nil, onChange: @escaping (DateChoice, Bool) -> Void)
    {
        self.deadline = deadline
        self.showsTime = showsTime
        self.showsRepeat = showsRepeat
        self.formField = formField
        self.typedTime = typedTime
        self.onParsed = onParsed
        self.onChange = onChange
        _value = State(initialValue: value)
        _month = State(initialValue: value.date.isEmpty ? "" : String(value.date.prefix(7)) + "-01")
        _customTime = State(initialValue: !value.time.isEmpty && !DatePanel.presets.contains(value.time))
    }

    static let presets = UiSpec.datePanelTimes
    /// What the typed date accepts, under the field as on the web.
    private var help: String { deadline ? "Also in 3 days or 2030-04-15." : "Also in 3 days, every day or 2030-04-15." }

    var body: some View {
        // A short window gets the same panel with a scrolling body instead of one that runs off the bottom.
        ViewThatFits(in: .vertical) {
            panel.glass()
            ScrollView(.vertical, showsIndicators: false) { panel }.frame(width: 296).glass()
        }
        .auditSurface("date.panel")
    }

    private var panel: some View {
        let today = model.today
        let shown = month.isEmpty ? String(today.prefix(7)) + "-01" : month
        return VStack(alignment: .leading, spacing: 0) {
            // ui: date.panel/input
            KitTextField(prompt: "tomorrow, fri, jan 5", text: Binding(get: { text }, set: changeText),
                         icon: "calendar", height: 32, autofocus: false) { Task { _ = await parse() } }
                .padding(2)
                .accessibilityHint(help)
            Text(help).font(.system(size: 11)).foregroundStyle(Palette.muted)
                .padding(.horizontal, 11).padding(.top, 3).padding(.bottom, 5)
            answer
            // ui: date.panel/shortcuts
            // As the web's date panel: the shortcuts carry no check; the field and the calendar show the chosen day.
            ForEach(quickDates(today), id: \.title) { choice in
                KitMenuRow(title: choice.title, icon: choice.icon, iconColor: choice.color, detail: TaskDates.shortWeekday(choice.date)) {
                    pick(choice.date)
                }
            }
            KitMenuRow(title: deadline ? "No deadline" : "No date", icon: "xmark", iconColor: Palette.muted) {
                autoDate = false
                value = DateChoice()
                onChange(value, true)
            }
            if showsRepeat {
                KitMenuDivider()
                RepeatEditor(rule: Binding(get: { value.rule }, set: { rule in
                    value.rule = rule
                    adjusted = true
                    if !rule.isEmpty, value.date.isEmpty || autoDate {
                        let start = Recurrence.firstDate(rule, from: today)
                        if !start.isEmpty {
                            value.date = start
                            month = String(start.prefix(7)) + "-01"
                            autoDate = true
                        }
                    } else if rule.isEmpty {
                        autoDate = false
                    }
                    onChange(value, false)
                }), date: value.date.isEmpty ? today : value.date, today: today)
            }
            KitMenuDivider()
            MonthHeader(month: shown) { month = $0 }
            MonthGrid(month: shown, today: today, selected: value.date) { pick($0) }
                .padding(.horizontal, 4)
            if showsTime {
                KitMenuDivider().padding(.top, 4)
                timeRow
            }
        }
        .padding(6)
        .frame(width: 296)
    }

    /// What came of the typed text when it was not simply taken, plus 0ms local recurrence preview while typing.
    @ViewBuilder private var answer: some View {
        if !deadline, showsRepeat, let local = Recurrence.preview(text, from: model.today) {
            Text(local.label).font(.system(size: 11.5)).foregroundStyle(Palette.accentFg)
                .padding(.horizontal, 10).padding(.bottom, 4)
                .fixedSize(horizontal: false, vertical: true)
        }
        if !error.isEmpty {
            Text(error).font(.system(size: 11.5)).foregroundStyle(Palette.danger).padding(.horizontal, 8).padding(.bottom, 4)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let dropped { typedTimeNote(dropped) }
    }

    // ui: date.panel/typed-time
    /// Why the typed time is not kept, and the ways on: keep it on a Standalone task, or use the date alone.
    private func typedTimeNote(_ typed: TasksApi.PreviewDateResponse) -> some View {
        let time = TypedTime.clock(typed, timeZone: model.timeZone)
        return VStack(alignment: .leading, spacing: 4) {
            Text(TypedTime.note(time, several: typedTime.keep == nil)).font(.system(size: 11.5)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            if let keep = typedTime.keep {
                Button(TypedTime.keepLabel(time)) {
                    keep(typed)
                    dismiss()
                }
                .buttonStyle(.kitLink)
            }
            if typedTime.asks {
                Button(TypedTime.dateOnly) { accept(typed) }.buttonStyle(.kitLink)
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
    }

    private struct Quick {
        var title: String
        var date: String
        var icon: String
        var color: Color
    }

    private func quickDates(_ today: String) -> [Quick] {
        [
            Quick(title: "Today", date: today, icon: "sun.max", color: Palette.tasksGreen),
            Quick(title: "Tomorrow", date: TaskDates.shift(today, days: 1), icon: "sunrise", color: Palette.tasksViolet),
            Quick(title: "This weekend", date: Vocabulary.thisWeekend(today), icon: "sofa", color: Palette.tasksBlue),
            Quick(title: "Next week", date: Vocabulary.nextWeek(today), icon: "calendar.badge.plus", color: Palette.tasksPurple),
        ]
    }

    // ui: date.panel/time
    private var timeRow: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Image(systemName: "clock").font(.system(size: 12)).foregroundStyle(Palette.muted).frame(width: 16)
                Text("Time").font(.system(size: 13)).foregroundStyle(Palette.fg)
                Spacer(minLength: 4)
                Text(value.time.isEmpty ? "No time" : value.time)
                    .font(.system(size: 12.5)).monospacedDigit()
                    .foregroundStyle(value.time.isEmpty ? Palette.subtle : Palette.accentFg)
            }
            HStack(spacing: 5) {
                ForEach(Self.presets, id: \.self) { preset in
                    timeChip(preset, on: value.time == preset && !customTime) { setTime(preset) }
                }
                timeChip("Other", on: customTime) { customTime.toggle() }
            }
            if customTime {
                HStack(spacing: 8) {
                    KitTextField(prompt: "HH:mm", text: Binding(get: { value.time }, set: { setTime($0) }), height: 28)
                        .frame(width: 86)
                    Text(model.timeZone.replacingOccurrences(of: "_", with: " ")).font(.system(size: 11.5)).foregroundStyle(Palette.subtle)
                        .lineLimit(1)
                    Spacer()
                }
            }
            if !value.time.isEmpty {
                Button("Clear time") {
                    customTime = false
                    setTime("")
                }
                .buttonStyle(.kitLink)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .disabled(value.date.isEmpty)
        .opacity(value.date.isEmpty ? 0.5 : 1)
    }

    private func timeChip(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: on ? .semibold : .regular))
                .monospacedDigit()
                .foregroundStyle(on ? Palette.accentFg : Palette.muted)
                .lineLimit(1)
                .fixedSize()
                .frame(maxWidth: .infinity, minHeight: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(on ? Palette.accentBg : .clear))
                .overlay { if !on { RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.border) } }
                .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
    }

    private func setTime(_ time: String) {
        value.time = time
        adjusted = true
        onChange(value, false)
    }

    private func pick(_ date: String) {
        changeText("")
        autoDate = false
        value.date = date
        if date.isEmpty {
            value.time = ""
            value.rule = ""
        }
        month = String(date.prefix(7)) + "-01"
        let stayOpen = !date.isEmpty && (adjusted || !value.rule.isEmpty)
        onChange(value, !stayOpen)
    }

    private func changeText(_ next: String) {
        text = next
        error = ""
        dropped = nil
        guard formField else { return }
        let pending = !next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        Overlays.shared.typedDate(at: level, take: pending ? { await parse() } : nil)
    }

    private func parse() async -> Bool {
        let typed = text.trimmingCharacters(in: .whitespaces)
        guard !typed.isEmpty, !parsing else { return false }
        if dropped != nil, !typedTime.asks {
            dismiss()
            return true
        }
        if !deadline, showsRepeat, let local = Recurrence.preview(typed, from: model.today) {
            error = ""
            dropped = nil
            autoDate = false
            text = ""
            value.date = local.dueDate
            value.time = ""
            value.rule = local.rule
            month = String(local.dueDate.prefix(7)) + "-01"
            onChange(value, onParsed == nil)
            if let onParsed {
                onParsed(.with {
                    $0.dueDate = local.dueDate
                    $0.recurrence = local.rule
                })
                dismiss()
            }
            return true
        }
        parsing = true
        error = ""
        dropped = nil
        let popup = Overlays.shared.popups.last?.id
        defer { parsing = false }
        do {
            let result = try await model.api.previewDate(.with {
                $0.text = typed
                $0.referenceDate = model.today
                $0.timeZone = model.timeZone
            })
            guard popup == Overlays.shared.popups.last?.id, typed == text.trimmingCharacters(in: .whitespaces) else {
                return false
            }
            if deadline, !result.recurrence.isEmpty || !result.dueDatetime.isEmpty {
                error = "A deadline uses a single date. Add a time or repeat rule under Date."
                return false
            }
            guard !result.dueDate.isEmpty || !result.dueDatetime.isEmpty else {
                error = "That date could not be read."
                return false
            }
            if typedTime.kept || result.dueDatetime.isEmpty {
                accept(result)
                return true
            } else {
                // The panel stays and says that the time is not kept; a form has the date meanwhile.
                if !typedTime.asks { take(result) }
                dropped = result
            }
        } catch {
            self.error = describeError(error)
        }
        return false
    }

    /// The typed date goes to the field, the form or the task, and the panel stays.
    private func take(_ typed: TasksApi.PreviewDateResponse, done: Bool = false) {
        value.date = typed.dueDate.isEmpty ? String(typed.dueDatetime.prefix(10)) : typed.dueDate
        if showsTime { value.time = TypedTime.clock(typed, timeZone: model.timeZone) }
        if showsRepeat, !typed.recurrence.isEmpty { value.rule = typed.recurrence }
        onChange(value, done && onParsed == nil)
        onParsed?(typed)
    }

    private func accept(_ typed: TasksApi.PreviewDateResponse) {
        text = ""
        take(typed, done: true)
        if onParsed != nil { dismiss() }
    }

    private func dismiss() { Overlays.shared.dismiss(from: level.map { $0 - 1 }) }
}

/// The month's name over its days, and the arrows that turn it.
struct MonthHeader: View {
    let month: String
    let turn: (String) -> Void

    var body: some View {
        HStack(spacing: 2) {
            Text(TaskDates.monthYear(month)).font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
            Spacer()
            Button {
                turn(MonthGrid.add(month, months: -1))
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.kitIcon(size: 26))
            .accessibilityLabel("Previous month")
            Button {
                turn(MonthGrid.add(month, months: 1))
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.kitIcon(size: 26))
            .accessibilityLabel("Next month")
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .padding(.top, 2)
        .padding(.bottom, 6)
    }
}

// ui: date.panel/month
/// A month of days, Sunday first: the chosen day filled with the accent, today ringed, other months' days faint.
struct MonthGrid: View {
    let month: String
    let today: String
    let selected: String
    /// The days that can be chosen; the others are faint and do nothing. Every day when nil.
    var allowed: ClosedRange<String>?
    let pick: (String) -> Void

    var body: some View {
        let days = Self.days(month)
        VStack(spacing: 2) {
            HStack(spacing: 0) {
                ForEach(["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"], id: \.self) { name in
                    Text(name).font(.system(size: 11)).foregroundStyle(Palette.subtle).frame(maxWidth: .infinity)
                }
            }
            .padding(.bottom, 2)
            ForEach(0..<(days.count / 7), id: \.self) { week in
                HStack(spacing: 0) {
                    ForEach(days[(week * 7)..<(week * 7 + 7)], id: \.self) { day in
                        DayCell(day: day, inMonth: day.prefix(7) == month.prefix(7), today: day == today, selected: day == selected) {
                            pick(day)
                        }
                        .disabled(allowed.map { !$0.contains(day) } ?? false)
                        .frame(maxWidth: .infinity)
                    }
                }
            }
        }
    }

    /// Six whole weeks from the week of the month's first day, as the web's calendar, so the panel keeps its height.
    static func days(_ month: String) -> [String] {
        let first = String(month.prefix(7)) + "-01"
        let start = TaskDates.shift(first, days: -TaskDates.weekday(first))
        return (0..<42).map { TaskDates.shift(start, days: $0) }
    }

    /// The first day of the month `months` away.
    static func add(_ month: String, months: Int) -> String {
        let parts = month.prefix(7).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 2 else { return month }
        let index = parts[0] * 12 + (parts[1] - 1) + months
        return String(format: "%04d-%02d-01", index / 12, index % 12 + 1)
    }
}

private struct DayCell: View {
    let day: String
    let inMonth: Bool
    let today: Bool
    let selected: Bool
    let action: () -> Void
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(String(Int(day.suffix(2)) ?? 0))
                .font(.system(size: 12.5, weight: selected || today ? .semibold : .regular))
                .monospacedDigit()
                .foregroundStyle(selected ? Palette.onAccent : (today ? Palette.accentFg : (inMonth && enabled ? Palette.fg : Palette.tick)))
                .frame(width: 30, height: 30)
                .background {
                    if selected {
                        Circle().fill(Palette.accent)
                    } else if today {
                        Circle().strokeBorder(Palette.accent, lineWidth: 1.5)
                    } else if hover, enabled {
                        Circle().fill(Palette.hover)
                    }
                }
                .contentShape(Circle())
        }
        .buttonStyle(.kitBare)
        .onHover { hover = $0 }
        .accessibilityLabel(TaskDates.longDate(day))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// ui: date.panel/repeat
/// The repeat rule (RecurrencePicker) over Recurrence.read/write, the model the web uses: a frequency select, quick
/// one-click presets, the interval, weekdays/months/day-or-weekday patterns, compatible completion anchor, collapsible
/// Ends (Never / On date / After), and live next-occurrence preview.
struct RepeatEditor: View {
    @Binding var rule: String
    let date: String
    let today: String
    @State private var multiOpen = false
    @State private var untilDraft: String?
    @State private var keepWeeklyOpen = false

    private static let presets: [(RepeatFrequency, String)] = [
        (.daily, "Daily"), (.weekdays, "Weekdays"), (.weekly, "Weekly"), (.monthly, "Monthly"),
    ]
    private static let allOrdinals: [KitOption<Int>] = [
        KitOption(value: 1, title: "1st"), KitOption(value: 2, title: "2nd"), KitOption(value: 3, title: "3rd"),
        KitOption(value: 4, title: "4th"), KitOption(value: -1, title: "Last"),
    ]
    private static let edgeOrdinals: [KitOption<Int>] = [
        KitOption(value: 1, title: "1st"), KitOption(value: -1, title: "Last"),
    ]
    private static let weekdayTargets: [KitOption<String>] = [
        KitOption(value: "MO", title: "Monday"), KitOption(value: "TU", title: "Tuesday"),
        KitOption(value: "WE", title: "Wednesday"), KitOption(value: "TH", title: "Thursday"),
        KitOption(value: "FR", title: "Friday"), KitOption(value: "SA", title: "Saturday"),
        KitOption(value: "SU", title: "Sunday"), KitOption(value: "weekday", title: "Weekday"),
        KitOption(value: "weekend", title: "Weekend day"),
    ]
    private static let endModes: [KitOption<String>] = [
        KitOption(value: "never", title: "Never"), KitOption(value: "until", title: "On date"),
        KitOption(value: "count", title: "After"),
    ]

    var body: some View {
        let options = Recurrence.read(rule, date: date)
        let custom = options.preserved != nil
        let weekdays = Recurrence.isWeekdays(options)
        let weeklyOpen = keepWeeklyOpen && (options.frequency == .weekly || options.frequency == .weekdays)
        let shownFrequency: RepeatFrequency = (weekdays && !weeklyOpen) ? .weekdays : options.frequency
        let singleDayWeekly = options.frequency == .weekly && options.days.count == 1
        let singleDayMonthly = options.frequency == .monthly && options.monthlyMode == .day
            && options.monthDays.count == 1 && options.monthDays.first != -1
        let activePreset: RepeatFrequency? = custom ? nil
            : weekdays ? .weekdays
            : (options.interval == 1 && !options.afterCompletion && options.endMode == .never
                && (options.frequency == .daily || singleDayWeekly || singleDayMonthly)
                ? options.frequency : nil)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "repeat").font(.system(size: 12)).foregroundStyle(Palette.muted).frame(width: 16)
                Text("Repeat").font(.system(size: 13)).foregroundStyle(Palette.fg)
                Spacer(minLength: 4)
                KitSelect(selection: Binding(
                    get: { custom ? "custom" : shownFrequency.rawValue },
                    set: { value in
                        guard let frequency = RepeatFrequency(rawValue: value) else { return }
                        keepWeeklyOpen = (frequency == .weekly)
                        var next = (custom || (frequency == .weekly && weekdays)) ? Recurrence.read("", date: date) : options
                        next.frequency = frequency
                        next.preserved = nil
                        rule = Recurrence.write(next)
                    }
                ), options: frequencies(custom: custom), plain: true, width: 220, valueColor: Palette.accentFg)
                .auditLabel("Repeat")
            }
            HStack(spacing: 5) {
                ForEach(Self.presets, id: \.0) { frequency, title in
                    repeatChip(title, on: activePreset == frequency) {
                        keepWeeklyOpen = false
                        var next = Recurrence.read("", date: date)
                        next.frequency = frequency
                        next.interval = 1
                        next.afterCompletion = false
                        next.endMode = .never
                        next.preserved = nil
                        rule = Recurrence.write(next)
                    }
                }
            }
            .auditControl("segmented", label: "Repeat presets")
            if custom {
                Text("Your existing schedule is unchanged. Choose a frequency to replace it.")
                    .font(.system(size: 11.5)).foregroundStyle(Palette.subtle)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 24)
            } else if shownFrequency == .weekdays {
                weekdaysDetails(options)
            } else if shownFrequency != .none {
                details(options)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
    }

    private func repeatChip(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 11.5, weight: on ? .semibold : .regular))
                .foregroundStyle(on ? Palette.accentFg : Palette.muted)
                .lineLimit(1)
                .fixedSize()
                .frame(maxWidth: .infinity, minHeight: 24)
                .background(RoundedRectangle(cornerRadius: 6).fill(on ? Palette.accentBg : .clear))
                .overlay { if !on { RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.border) } }
                .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func frequencies(custom: Bool) -> [KitOption<String>] {
        var list: [KitOption<String>] = [
            KitOption(value: "none", title: "Does not repeat"), KitOption(value: "daily", title: "Daily"),
            KitOption(value: "weekdays", title: "Weekdays"), KitOption(value: "weekly", title: "Weekly"),
            KitOption(value: "monthly", title: "Monthly"), KitOption(value: "yearly", title: "Yearly"),
        ]
        if custom { list.append(KitOption(value: "custom", title: "Existing custom schedule")) }
        return list
    }

    private func defaultUntil(_ base: String) -> String {
        let safe = Recurrence.validCalendarDay(base) ? base : "2026-01-01"
        let parts = safe.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return "2027-01-01" }
        let y = parts[0] + 1
        let d = min(parts[2], Recurrence.daysInMonth(year: y, month: parts[1]))
        return String(format: "%04d-%02d-%02d", y, parts[1], d)
    }

    @ViewBuilder
    private func weekdaysDetails(_ options: RepeatOptions) -> some View {
        let preview = Recurrence.nextPreview(rule, anchorDate: date, today: today)
        VStack(alignment: .leading, spacing: 6) {
            endsEditor(options)
            if !preview.isEmpty {
                Text(preview).font(.system(size: 11.5)).foregroundStyle(Palette.subtle)
            }
        }
        .padding(.leading, 24)
    }

    @ViewBuilder
    private func details(_ options: RepeatOptions) -> some View {
        let preview = Recurrence.nextPreview(rule, anchorDate: date, today: today)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("Every").font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                KitNumberField(value: Binding(get: { options.interval }, set: { value in
                    var next = Recurrence.read(rule, date: date)
                    next.interval = max(1, min(365, value))
                    rule = Recurrence.write(next)
                }), width: 44, range: 1...365,
                suffix: ["daily": "days", "weekly": "weeks", "monthly": "months", "yearly": "years"][options.frequency.rawValue] ?? "")
                .auditLabel("Repeat interval")
            }
            if !options.afterCompletion, options.frequency == .weekly {
                weeklyDays(options)
            }
            if !options.afterCompletion, options.frequency == .yearly {
                yearlyMonths(options)
            }
            if !options.afterCompletion, options.frequency == .monthly || options.frequency == .yearly {
                patternEditor(options)
            }
            if Recurrence.supportsAfterCompletion(options) {
                KitSwitch(isOn: Binding(get: { options.afterCompletion }, set: { value in
                    var next = options
                    next.afterCompletion = value
                    rule = Recurrence.write(next)
                }), label: "Count from completion")
            }
            endsEditor(options)
            if !preview.isEmpty {
                Text(preview).font(.system(size: 11.5)).foregroundStyle(Palette.subtle)
            }
        }
        .padding(.leading, 24)
    }

    @ViewBuilder
    private func weeklyDays(_ options: RepeatOptions) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                ForEach(Array(Recurrence.days.enumerated()), id: \.offset) { index, day in
                    let on = options.days.contains(day)
                    Button {
                        var next = options
                        next.days = on ? next.days.filter { $0 != day } : Recurrence.days.filter { next.days.contains($0) || $0 == day }
                        if next.days.isEmpty { return }
                        keepWeeklyOpen = true
                        rule = Recurrence.write(next)
                    } label: {
                        Text(["M", "T", "W", "T", "F", "S", "S"][index])
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(on ? Palette.onAccent : Palette.muted)
                            .frame(width: 26, height: 26)
                            .background(Circle().fill(on ? Palette.accent : Palette.line))
                            .contentShape(Circle())
                    }
                    .buttonStyle(.kitBare)
                    .accessibilityLabel(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][index])
                    .accessibilityAddTraits(on ? .isSelected : [])
                }
            }
            HStack(spacing: 10) {
                Button("Weekdays") {
                    keepWeeklyOpen = true
                    var next = options
                    next.days = Recurrence.weekdayCodes
                    rule = Recurrence.write(next)
                }
                .buttonStyle(.kitLink)
                Button("Weekends") {
                    keepWeeklyOpen = true
                    var next = options
                    next.days = Recurrence.weekendCodes
                    rule = Recurrence.write(next)
                }
                .buttonStyle(.kitLink)
            }
        }
    }

    @ViewBuilder
    private func yearlyMonths(_ options: RepeatOptions) -> some View {
        let selected = options.months.isEmpty ? [options.month] : options.months
        let rows = [Array(1...6), Array(7...12)]
        VStack(spacing: 4) {
            ForEach(rows, id: \.self) { row in
                HStack(spacing: 4) {
                    ForEach(row, id: \.self) { m in
                        let on = selected.contains(m)
                        Button {
                            var next = options
                            let updated = on ? selected.filter { $0 != m } : Recurrence.sortMonths(selected + [m])
                            if updated.isEmpty { return }
                            next.months = updated
                            next.month = updated[0]
                            let maxDay = updated.count == 1 ? Recurrence.daysInMonth(year: 2000, month: updated[0]) : 31
                            let clamped = Recurrence.sortMonthDays((options.monthDays.isEmpty ? [options.monthDay] : options.monthDays).map {
                                $0 == -1 ? -1 : min($0, maxDay)
                            })
                            next.monthDays = clamped
                            next.monthDay = clamped[0]
                            if updated.count > 1 { next.afterCompletion = false }
                            rule = Recurrence.write(next)
                        } label: {
                            Text(Recurrence.monthShort[m - 1])
                                .font(.system(size: 11, weight: on ? .semibold : .regular))
                                .foregroundStyle(on ? Palette.accentFg : Palette.muted)
                                .frame(maxWidth: .infinity, minHeight: 22)
                                .background(RoundedRectangle(cornerRadius: 5).fill(on ? Palette.accentBg : .clear))
                                .overlay { if !on { RoundedRectangle(cornerRadius: 5).strokeBorder(Palette.border) } }
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.kitBare)
                        .accessibilityAddTraits(on ? .isSelected : [])
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func patternEditor(_ options: RepeatOptions) -> some View {
        let currentDays = Recurrence.sortMonthDays(options.monthDays.isEmpty ? [options.monthDay] : options.monthDays)
        let maxDay = (options.frequency == .yearly && (options.months.isEmpty ? [options.month] : options.months).count == 1)
            ? Recurrence.daysInMonth(year: 2000, month: options.months.first ?? options.month) : 31
        let edgeTarget = options.weekdayTarget == "weekday" || options.weekdayTarget == "weekend"
        HStack(spacing: 5) {
            repeatChip("On day", on: options.monthlyMode == .day) {
                var next = options
                next.monthlyMode = .day
                rule = Recurrence.write(next)
            }
            repeatChip("On weekday", on: options.monthlyMode == .weekday) {
                var next = options
                let prefill = Recurrence.ordinalWeekday(of: date)
                next.monthlyMode = .weekday
                next.weekdayOrdinal = prefill.ordinal
                next.weekdayTarget = prefill.target
                next.afterCompletion = false
                rule = Recurrence.write(next)
            }
        }
        .auditControl("segmented", label: "Repeat by")
        if options.monthlyMode == .day {
            HStack(spacing: 8) {
                KitSelect(selection: Binding(get: { currentDays.count > 1 ? 0 : (currentDays.first ?? 1) }, set: { value in
                    if value == 0 { return }
                    multiOpen = false
                    var next = options
                    next.monthDay = value
                    next.monthDays = [value]
                    if value == -1 { next.afterCompletion = false }
                    rule = Recurrence.write(next)
                }), options: (currentDays.count > 1
                    ? [KitOption(value: 0, title: currentDays.map { $0 == -1 ? "Last" : "\($0)" }.joined(separator: ", "))] : [])
                    + (1...maxDay).map { KitOption(value: $0, title: "Day \($0)") }
                    + [KitOption(value: -1, title: "Last day")], width: 150)
                .frame(maxWidth: 145)
                .auditLabel("Day of month")
                Button(multiOpen ? "Done" : (currentDays.count > 1 ? "Edit days" : "Multiple days")) {
                    multiOpen.toggle()
                }
                .buttonStyle(.kitLink)
                .lineLimit(1)
                .fixedSize()
            }
            if multiOpen {
                dayGrid(options, currentDays: currentDays, maxDay: maxDay)
            }
        } else {
            HStack(spacing: 6) {
                KitSelect(selection: Binding(
                    get: { edgeTarget && options.weekdayOrdinal != -1 ? 1 : options.weekdayOrdinal },
                    set: { value in
                        var next = options
                        next.weekdayOrdinal = value
                        next.afterCompletion = false
                        rule = Recurrence.write(next)
                    }
                ), options: edgeTarget ? Self.edgeOrdinals : Self.allOrdinals, width: 78)
                .frame(width: 74)
                .auditLabel("Weekday position")
                KitSelect(selection: Binding(
                    get: { options.weekdayTarget },
                    set: { value in
                        var next = options
                        next.weekdayTarget = value
                        if (value == "weekday" || value == "weekend") && next.weekdayOrdinal != -1 {
                            next.weekdayOrdinal = 1
                        }
                        next.afterCompletion = false
                        rule = Recurrence.write(next)
                    }
                ), options: Self.weekdayTargets, width: 140)
                .auditLabel("Weekday")
            }
        }
    }

    @ViewBuilder
    private func dayGrid(_ options: RepeatOptions, currentDays: [Int], maxDay: Int) -> some View {
        let cells: [Int] = Array(1...maxDay) + [-1]
        let rows = stride(from: 0, to: cells.count, by: 7).map { Array(cells[$0..<min($0 + 7, cells.count)]) }
        VStack(spacing: 3) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: 3) {
                    ForEach(row, id: \.self) { day in
                        let on = currentDays.contains(day)
                        Button {
                            let nextDays = on ? currentDays.filter { $0 != day } : Recurrence.sortMonthDays(currentDays + [day])
                            if nextDays.isEmpty { return }
                            var next = options
                            next.monthDays = nextDays
                            next.monthDay = nextDays[0]
                            if nextDays.count > 1 || nextDays[0] == -1 { next.afterCompletion = false }
                            rule = Recurrence.write(next)
                        } label: {
                            Text(day == -1 ? "Last" : "\(day)")
                                .font(.system(size: 11, weight: on ? .semibold : .regular))
                                .monospacedDigit()
                                .foregroundStyle(on ? Palette.accentFg : Palette.fg)
                                .frame(maxWidth: .infinity, minHeight: 22)
                                .background(RoundedRectangle(cornerRadius: 5).fill(on ? Palette.accentBg : .clear))
                                .overlay { RoundedRectangle(cornerRadius: 5).strokeBorder(on ? Palette.accent : Palette.border) }
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.kitBare)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func endsEditor(_ options: RepeatOptions) -> some View {
        HStack(spacing: 8) {
            Text("Ends").font(.system(size: 12)).foregroundStyle(Palette.muted)
            Spacer(minLength: 4)
            KitSelect(selection: Binding(
                get: { options.endMode.rawValue },
                set: { raw in
                    guard let mode = RepeatEndMode(rawValue: raw) else { return }
                    untilDraft = nil
                    var next = options
                    next.endMode = mode
                    if mode == .until {
                        next.until = options.until.isEmpty ? defaultUntil(date) : options.until
                    } else if mode == .count {
                        next.count = max(1, min(999, options.count))
                    } else {
                        next.until = ""
                    }
                    rule = Recurrence.write(next)
                }
            ), options: Self.endModes, plain: true, width: 120, valueColor: Palette.accentFg)
            .auditLabel("Ends")
        }
        if options.endMode == .until {
            KitTextField(prompt: "YYYY-MM-DD", text: Binding(
                get: { untilDraft ?? options.until },
                set: { raw in
                    untilDraft = raw
                    guard Recurrence.validCalendarDay(raw) else { return }
                    var next = options
                    next.endMode = .until
                    next.until = raw
                    rule = Recurrence.write(next)
                    untilDraft = nil
                }
            ), height: 26)
            .frame(width: 130)
        } else if options.endMode == .count {
            KitNumberField(value: Binding(
                get: { options.count },
                set: { value in
                    var next = options
                    next.endMode = .count
                    next.count = max(1, min(999, value))
                    rule = Recurrence.write(next)
                }
            ), width: 52, range: 1...999, suffix: options.count == 1 ? "time" : "times")
            .auditLabel("Repeat count")
        }
    }
}
