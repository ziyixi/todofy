import SwiftUI
import TasksKit

// feature: task.field.schedule
/// Date choice (SchedulePicker): Today, Tomorrow, This weekend, Next week, No date, a typed date ("tomorrow",
/// "next fri", "YYYY-MM-DD") read by the server's PreviewDate, a calendar, and for a task's date the time and repeat
/// rule. The typed text is only a date field's input; titles are never parsed.
struct ScheduleField: View {
    @Environment(AppModel.self) private var model
    let label: String
    @Binding var date: String
    var time: Binding<String>?
    var recurrence: Binding<String>?
    var deadline = false
    var onParsed: ((TasksApi.PreviewDateResponse) -> Void)?
    @State private var text = ""
    @State private var error = ""
    @State private var parsing = false
    @State private var open = false

    var body: some View {
        LabeledContent(label) {
            Button {
                open.toggle()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "calendar")
                    Text(summary).lineLimit(1)
                    if let recurrence, !recurrence.wrappedValue.isEmpty { Image(systemName: "repeat") }
                }
            }
            .popover(isPresented: $open, arrowEdge: .bottom) { panel.padding(14).frame(width: 300) }
        }
    }

    private var summary: String {
        if date.isEmpty { return deadline ? "No deadline" : "No date" }
        var text = TaskDates.label(date, today: model.today)
        if let time, !time.wrappedValue.isEmpty { text += " · \(time.wrappedValue)" }
        return text
    }

    private var panel: some View {
        let today = model.today
        let weekday = TaskDates.weekday(today)
        let choices: [(String, String, String, Color)] = [
            ("Today", today, "sun.max", Palette.tasksGreen),
            ("Tomorrow", TaskDates.shift(today, days: 1), "sunrise", Palette.tasksAmber),
            ("This weekend", TaskDates.shift(today, days: (6 - weekday + 7) % 7), "sofa", Palette.tasksBlue),
            ("Next week", TaskDates.shift(today, days: (7 - weekday) % 7 == 0 ? 7 : (7 - weekday) % 7), "calendar.badge.plus",
             Palette.tasksViolet),
        ]
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField(deadline ? "Deadline text" : "Schedule", text: $text, prompt: Text("YYYY-MM-DD or tomorrow"))
                    .onSubmit { parse() }
                Button("Set") { parse() }.disabled(parsing || text.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(Palette.danger) }
            ForEach(choices, id: \.0) { choice in
                Button {
                    date = choice.1
                    open = false
                } label: {
                    HStack {
                        Image(systemName: choice.2).foregroundStyle(choice.3).frame(width: 18)
                        Text(choice.0)
                        Spacer()
                        Text(TaskDates.shortWeekday(choice.1)).foregroundStyle(Palette.muted).font(.caption)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Button {
                date = ""
                time?.wrappedValue = ""
                open = false
            } label: {
                HStack {
                    Image(systemName: "xmark").frame(width: 18)
                    Text(deadline ? "No deadline" : "No date")
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            DatePicker("", selection: Binding(
                get: { TaskDates.noon(date.isEmpty ? today : date) ?? Date() },
                set: { date = TaskDates.format($0, model.timeZone) }
            ), displayedComponents: .date)
                .datePickerStyle(.graphical)
                .labelsHidden()
            if let time {
                HStack {
                    Image(systemName: "clock")
                    TextField("Time", text: time, prompt: Text("HH:mm")).frame(width: 70).disabled(date.isEmpty)
                    if !time.wrappedValue.isEmpty { Button("Clear") { time.wrappedValue = "" }.buttonStyle(.link) }
                    Spacer()
                    Text(model.timeZone.replacingOccurrences(of: "_", with: " ")).font(.caption).foregroundStyle(Palette.muted)
                }
            }
            if let recurrence {
                Divider()
                RecurrenceEditor(rule: recurrence, date: date.isEmpty ? today : date)
            }
        }
    }

    private func parse() {
        let value = text.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty else { return }
        parsing = true
        error = ""
        Task {
            defer { parsing = false }
            do {
                let result = try await model.api.previewDate(.with {
                    $0.text = value
                    $0.referenceDate = model.today
                    $0.timeZone = model.timeZone
                })
                if deadline, !result.recurrence.isEmpty || !result.dueDatetime.isEmpty {
                    error = "A deadline uses a single date. Add a time or repeat rule under Date."
                    return
                }
                guard !result.dueDate.isEmpty || !result.dueDatetime.isEmpty else {
                    error = "That date could not be read."
                    return
                }
                date = result.dueDate.isEmpty ? String(result.dueDatetime.prefix(10)) : result.dueDate
                if let time {
                    time.wrappedValue = result.dueDatetime.isEmpty ? "" :
                        TaskDates.clock(result.dueDatetime, result.dueTimezone.isEmpty ? model.timeZone : result.dueTimezone)
                }
                if let recurrence, !result.recurrence.isEmpty { recurrence.wrappedValue = result.recurrence }
                onParsed?(result)
                text = ""
                open = false
            } catch {
                self.error = describeError(error)
            }
        }
    }
}

/// The repeat editor (RecurrencePicker) over Recurrence.read/write, the same model the web uses.
struct RecurrenceEditor: View {
    @Binding var rule: String
    let date: String

    var body: some View {
        let options = Recurrence.read(rule, date: date)
        let custom = options.preserved != nil
        VStack(alignment: .leading, spacing: 8) {
            Picker("Repeat", selection: Binding(
                get: { custom ? "custom" : options.frequency.rawValue },
                set: { value in
                    guard let frequency = RepeatFrequency(rawValue: value) else { return }
                    var next = custom ? Recurrence.read("", date: date) : options
                    next.frequency = frequency
                    next.preserved = nil
                    rule = Recurrence.write(next)
                }
            )) {
                Text("Does not repeat").tag("none")
                Text("Daily").tag("daily")
                Text("Weekdays").tag("weekdays")
                Text("Weekly").tag("weekly")
                Text("Monthly").tag("monthly")
                Text("Yearly").tag("yearly")
                if custom { Text("Existing custom schedule").tag("custom") }
            }
            if custom {
                Text("Your existing schedule is unchanged. Choose a frequency to replace it.")
                    .font(.caption).foregroundStyle(Palette.muted)
            } else if ![.none, .weekdays].contains(options.frequency) {
                HStack {
                    Text("Every")
                    TextField("", value: Binding(get: { options.interval }, set: { value in
                        var next = Recurrence.read(rule, date: date)
                        next.interval = max(1, min(365, value))
                        rule = Recurrence.write(next)
                    }), format: .number)
                        .frame(width: 50)
                    Text(["daily": "days", "weekly": "weeks", "monthly": "months", "yearly": "years"][options.frequency.rawValue] ?? "")
                }
                if !options.afterCompletion, options.frequency == .weekly {
                    HStack(spacing: 4) {
                        ForEach(Array(Recurrence.days.enumerated()), id: \.offset) { index, day in
                            let on = options.days.contains(day)
                            Button(String(["M", "T", "W", "T", "F", "S", "S"][index])) {
                                var next = options
                                next.days = on ? next.days.filter { $0 != day } : Recurrence.days.filter { next.days.contains($0) || $0 == day }
                                if next.days.isEmpty { return }
                                rule = Recurrence.write(next)
                            }
                            .buttonStyle(.bordered)
                            .tint(on ? Palette.accent : nil)
                            .accessibilityLabel(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][index])
                        }
                    }
                }
                if !options.afterCompletion, options.frequency == .yearly {
                    Picker("Month", selection: Binding(get: { options.month }, set: { value in
                        var next = options; next.month = value; rule = Recurrence.write(next)
                    })) {
                        ForEach(1...12, id: \.self) { Text(Calendar.current.monthSymbols[$0 - 1]).tag($0) }
                    }
                }
                if !options.afterCompletion, options.frequency == .monthly || options.frequency == .yearly {
                    Picker("Day of month", selection: Binding(get: { options.monthDay }, set: { value in
                        var next = options; next.monthDay = value; rule = Recurrence.write(next)
                    })) {
                        ForEach(1...31, id: \.self) { Text("\($0)").tag($0) }
                        if options.frequency == .monthly { Text("Last day").tag(-1) }
                    }
                }
                Toggle("Count from completion", isOn: Binding(get: { options.afterCompletion }, set: { value in
                    var next = options; next.afterCompletion = value; rule = Recurrence.write(next)
                }))
            }
        }
    }
}

/// Project and section (ProjectPicker): Inbox first, then open projects, each with its sections.
struct ProjectSectionPicker: View {
    @Environment(AppModel.self) private var model
    @Binding var projectId: String
    @Binding var sectionId: String
    /// A borderless value menu for the details panel's property rows.
    var plain = false

    var body: some View {
        if plain {
            ValueMenu(selection: selection, options: choices.map { (value: $0.tag, title: plainTitle($0.title)) })
        } else {
            Picker("Project", selection: selection) {
                ForEach(choices, id: \.tag) { choice in
                    Text(choice.title).tag(choice.tag)
                }
            }
        }
    }

    private var selection: Binding<String> {
        Binding(
            get: { "\(projectId)|\(sectionId)" },
            set: { value in
                let parts = value.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
                projectId = parts.first ?? ""
                sectionId = parts.count > 1 ? parts[1] : ""
            }
        )
    }

    private func plainTitle(_ title: String) -> String {
        title.trimmingCharacters(in: .whitespaces)
    }

    private var choices: [(tag: String, title: String)] {
        let inbox = model.catalog.projects.first(where: \.inbox)
        var result: [(String, String)] = [("\(inbox?.id ?? "")|", "Inbox")]
        if inbox == nil, !projectId.isEmpty { result = [("|", "Inbox")] }
        for project in model.catalog.projects where !project.inbox && (!project.archived || project.id == projectId) {
            result.append(("\(project.id)|", project.title))
            for section in model.catalog.sections where section.projectId == project.id && !section.archived {
                result.append(("\(project.id)|\(section.id)", "    \(project.title) / \(section.title)"))
            }
        }
        if !result.contains(where: { $0.0 == "\(projectId)|\(sectionId)" }) {
            result.append(("\(projectId)|\(sectionId)", "Current project"))
        }
        return result
    }
}

/// Priority 1–4 flags (PriorityPicker).
struct PriorityPicker: View {
    @Binding var priority: Int

    var body: some View {
        Picker("Priority", selection: Binding(get: { priority == 0 ? 4 : priority }, set: { priority = $0 })) {
            ForEach(1...4, id: \.self) { value in
                Label("Priority \(value)", systemImage: value == 4 ? "flag" : "flag.fill")
                    .foregroundStyle(Theme.priority(value))
                    .tag(value)
            }
        }
    }
}

/// Priority as four small P1–P4 chips, like the web dialog's priority row.
struct PriorityChips: View {
    @Binding var priority: Int

    var body: some View {
        HStack(spacing: 4) {
            ForEach(1...4, id: \.self) { value in
                let selected = (priority == 0 ? 4 : priority) == value
                Button { priority = value } label: {
                    Text("P\(value)")
                        .font(.system(size: 11, weight: selected ? .semibold : .regular))
                        .foregroundStyle(selected ? Theme.priority(value) : Palette.muted)
                        .frame(width: 30, height: 22)
                        .background(
                            RoundedRectangle(cornerRadius: 5)
                                .fill(selected ? Theme.priority(value).opacity(0.12) : Color.clear)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 5)
                                .strokeBorder(selected ? Theme.priority(value).opacity(0.5) : Palette.line)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Priority \(value)")
            }
        }
        .padding(.vertical, 4)
    }
}

/// Labels (LabelPicker): a searchable checklist of the catalog's labels.
struct LabelsField: View {
    @Environment(AppModel.self) private var model
    @Binding var labelIds: [String]
    @State private var open = false
    @State private var search = ""

    var body: some View {
        LabeledContent("Labels") {
            Button {
                open.toggle()
            } label: {
                let names = labelIds.compactMap { id in model.catalog.labels.first { $0.id == id }?.title }
                Text(names.isEmpty ? "Add labels" : names.joined(separator: ", ")).lineLimit(1)
            }
            .popover(isPresented: $open) {
                VStack(alignment: .leading) {
                    TextField("Search labels", text: $search)
                    ScrollView {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(model.catalog.labels.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) },
                                    id: \.id) { label in
                                Toggle(isOn: Binding(
                                    get: { labelIds.contains(label.id) },
                                    set: { on in
                                        labelIds = on ? labelIds + [label.id] : labelIds.filter { $0 != label.id }
                                    }
                                )) {
                                    Label(label.title, systemImage: "tag").foregroundStyle(Theme.color(hex: label.color))
                                }
                                .toggleStyle(.checkbox)
                            }
                        }
                    }
                    .frame(maxHeight: 260)
                }
                .padding(12)
                .frame(width: 260)
            }
        }
    }
}

/// The year's goals, read once and on Refresh (GoalPicker reads GetGoalCatalog the same way).
@MainActor @Observable
final class GoalStore {
    static let shared = GoalStore()
    var catalog: TasksApi.GoalCatalog?
    var loading = false
    var error = ""

    func load(force: Bool = false) async {
        if catalog != nil, !force { return }
        loading = true
        defer { loading = false }
        do {
            catalog = try await TasksConnection.shared.getGoalCatalog(.with { $0.name = "goalCatalog" })
            error = ""
        } catch {
            self.error = describeError(error)
        }
    }

    func title(_ id: String) -> String {
        catalog?.keyResults.first { $0.id == id }?.title ?? ""
    }
}

/// The associated key result (GoalPicker): searchable, grouped under objectives, with None.
struct GoalField: View {
    let label: String
    @Binding var keyResultId: String
    var title = ""
    var disabled = false
    @State private var store = GoalStore.shared
    @State private var open = false
    @State private var search = ""

    var body: some View {
        LabeledContent(label) {
            Button {
                open.toggle()
            } label: {
                Text(keyResultId.isEmpty ? "None" : (store.title(keyResultId).isEmpty ? (title.isEmpty ? "Linked goal" : title)
                    : store.title(keyResultId))).lineLimit(1)
            }
            .disabled(disabled)
            .popover(isPresented: $open) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        TextField("Search goals", text: $search)
                        Button {
                            Task { await store.load(force: true) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                        }
                        .disabled(store.loading)
                        .help("Refresh goals")
                    }
                    if !store.error.isEmpty { Text(store.error).font(.caption).foregroundStyle(Palette.danger) }
                    ScrollView {
                        VStack(alignment: .leading, spacing: 4) {
                            Button("None") { keyResultId = ""; open = false }.buttonStyle(.plain)
                            ForEach(store.catalog?.objectives.filter { !$0.archived } ?? [], id: \.id) { objective in
                                let results = (store.catalog?.keyResults ?? []).filter {
                                    $0.objectiveId == objective.id && !$0.archived
                                        && (search.isEmpty || $0.title.localizedCaseInsensitiveContains(search)
                                            || objective.title.localizedCaseInsensitiveContains(search))
                                }
                                if !results.isEmpty {
                                    Text(objective.title).font(.caption.bold()).foregroundStyle(Palette.muted).padding(.top, 4)
                                    ForEach(results, id: \.id) { result in
                                        Button {
                                            keyResultId = result.id
                                            open = false
                                        } label: {
                                            HStack {
                                                Image(systemName: result.id == keyResultId ? "checkmark" : "target")
                                                    .frame(width: 14)
                                                Text(result.title).multilineTextAlignment(.leading)
                                            }
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxHeight: 300)
                }
                .padding(12)
                .frame(width: 320)
                .task { await store.load() }
            }
        }
    }
}
