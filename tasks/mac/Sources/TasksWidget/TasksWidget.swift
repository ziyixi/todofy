import SwiftUI
import WidgetKit

// feature: mac.widget
// Today's tasks on the desktop and in Notification Center. The widget never talks to the API: it reads the snapshot
// the app writes after each refresh of Today (WidgetSnapshot), and a tap opens the app on Today or on the task.

struct TodayEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot
}

struct TodayProvider: TimelineProvider {
    func placeholder(in context: Context) -> TodayEntry {
        TodayEntry(date: .now, snapshot: .sample)
    }

    func getSnapshot(in context: Context, completion: @escaping (TodayEntry) -> Void) {
        let snapshot = WidgetSnapshot.load()
        completion(TodayEntry(date: .now, snapshot: context.isPreview && snapshot.rows.isEmpty ? .sample : snapshot))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TodayEntry>) -> Void) {
        // The app reloads the timeline whenever it writes a new snapshot; the half-hourly refresh only catches a day
        // change while the app is not running.
        let entry = TodayEntry(date: .now, snapshot: WidgetSnapshot.load())
        completion(Timeline(entries: [entry], policy: .after(.now.addingTimeInterval(30 * 60))))
    }
}

struct TodayWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: TodayEntry

    private var limit: Int {
        switch family {
        case .systemSmall: 3
        case .systemMedium: 4
        default: 10
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text("Today").font(.headline).foregroundStyle(Palette.fg)
                Spacer()
                Text("\(entry.snapshot.count)")
                    .font(.headline.monospacedDigit())
                    .foregroundStyle(entry.snapshot.rows.contains(where: \.overdue) ? Palette.danger : Palette.accent)
            }
            if entry.snapshot.rows.isEmpty {
                Spacer()
                Text(entry.snapshot.updated == .distantPast ? "Open Tasks to sign in" : "Nothing left today")
                    .font(.callout).foregroundStyle(Palette.muted)
                Spacer()
            } else {
                ForEach(entry.snapshot.rows.prefix(limit)) { row in
                    Link(destination: URL(string: "ziyixi-tasks://task/\(row.id)")!) {
                        WidgetRow(row: row, compact: family == .systemSmall)
                    }
                }
                Spacer(minLength: 0)
                if entry.snapshot.rows.count > limit {
                    Text("+\(entry.snapshot.rows.count - limit) more").font(.caption2).foregroundStyle(Palette.muted)
                }
            }
        }
        .containerBackground(for: .widget) { Palette.surface }
        .widgetURL(URL(string: "ziyixi-tasks://today"))
    }
}

struct WidgetRow: View {
    let row: WidgetSnapshot.Row
    let compact: Bool

    private var ring: Color {
        switch row.priority {
        // 1 is the highest, 4 is normal (Task.priority), as the app's rows colour them.
        case 1: Palette.tasksRed
        case 2: Palette.tasksOrange
        case 3: Palette.tasksBlue
        default: Palette.muted
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Circle().strokeBorder(ring, lineWidth: 1.5).frame(width: 10, height: 10)
            Text(row.title).font(.caption).foregroundStyle(Palette.fg).lineLimit(1)
            Spacer(minLength: 2)
            if !compact {
                if !row.time.isEmpty {
                    Text(row.time).font(.caption2.monospacedDigit())
                        .foregroundStyle(row.overdue ? Palette.danger : Palette.muted)
                } else if row.overdue {
                    Text("Overdue").font(.caption2).foregroundStyle(Palette.danger)
                } else if !row.project.isEmpty {
                    Text(row.project).font(.caption2).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
        }
    }
}

struct TodayWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetSnapshot.kind, provider: TodayProvider()) { entry in
            TodayWidgetView(entry: entry)
        }
        .configurationDisplayName("Today")
        .description("Tasks due today and overdue.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

@main
struct TasksWidgets: WidgetBundle {
    var body: some Widget {
        TodayWidget()
    }
}

extension WidgetSnapshot {
    /// Synthetic rows for the widget gallery.
    static let sample = WidgetSnapshot(
        updated: .now, today: "", count: 3,
        rows: [
            Row(id: "a", title: "Review weekly plan", priority: 1, overdue: false, time: "09:30", project: "Work"),
            Row(id: "b", title: "Book dentist", priority: 4, overdue: true, time: "", project: ""),
            Row(id: "c", title: "Water the plants", priority: 3, overdue: false, time: "", project: "Home"),
        ])
}
