import AppKit
import SwiftUI
import TasksKit

// feature: mac.menu-bar
/// The menu bar item: a ring that fills as today's Focus steps get done (a check once all are), or while a session
/// runs the session's ring with the time left (the time so far when counting up); the break counts down. A session that
/// nobody stopped says "Still going?" instead of the time.
struct MenuBarLabel: View {
    @Environment(NativeSurfaces.self) private var surfaces
    @State private var planning = PlanningModel.shared

    var body: some View {
        let (icon, title) = content
        // A menu bar item shows a Label's icon alone unless asked for both.
        Label {
            Text(title).monospacedDigit()
        } icon: {
            Image(nsImage: icon)
        }
        .labelStyle(.titleAndIcon)
    }

    /// Reads the tick only where a clock shows, so the item is not drawn again every second while it asks.
    private var content: (NSImage, String) {
        if let timer = surfaces.timer, timer.state == .running || timer.state == .paused {
            let asked = surfaces.question
            let elapsed = asked?.seconds ?? surfaces.elapsed(now: surfaces.tick)
            let target = timer.targetSeconds ?? 0
            let icon = MenuBarIcon.image(progress: UiSpec.ringProgress(elapsed: elapsed, target: target,
                                                                       minutes: planning.minutes(timer.taskId)),
                                         center: timer.state == .running ? .running : .pause)
            // feature: focus.still-going
            // The away question goes first: until it is answered, the item shows the time to log.
            if let asked { return (icon, IdleWatcher.shared.question == nil ? "Still going?" : asked.time) }
            return (icon, Clock.duration(target > 0 ? max(0, target - elapsed) : elapsed))
        }
        if surfaces.breakEnd != nil {
            let left = surfaces.breakLeft(now: surfaces.tick)
            return (MenuBarIcon.image(progress: 0, center: .cup), Clock.duration(left))
        }
        let day = planning.day(planning.today)
        let open = day?.taskIds.count ?? 0
        let done = day?.doneTaskIds.count ?? 0
        let icon = MenuBarIcon.image(progress: open + done > 0 ? Double(done) / Double(open + done) : 0,
                                     center: open == 0 && done > 0 ? .check : .none)
        return (icon, open > 0 ? "\(open)" : "")
    }
}

/// The menu bar item's picture, drawn as a template so macOS tints it for the menu bar. Every mark is at full ink:
/// the menu bar shows template pictures through its glass, where a half-transparent stroke all but disappears. A solid
/// ring with a wedge inside that fills clockwise from the top (the day's done steps, or the session so far), two bars
/// while paused, a filled disc with the check cut out once the day is done, and a cup on a break.
enum MenuBarIcon {
    enum Center { case none, running, pause, check, cup }

    static func image(progress: Double, center: Center) -> NSImage {
        if center == .cup, let cup = NSImage(systemSymbolName: "cup.and.saucer.fill", accessibilityDescription: "Break")?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)) {
            cup.isTemplate = true
            return cup
        }
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { rect in
            let middle = NSPoint(x: rect.midX, y: rect.midY)
            let disc = { (radius: CGFloat) in
                NSBezierPath(ovalIn: NSRect(x: middle.x - radius, y: middle.y - radius, width: radius * 2, height: radius * 2))
            }
            NSColor.black.setFill()
            NSColor.black.setStroke()
            if center == .check {
                disc(8).fill()
                let check = NSBezierPath()
                check.move(to: NSPoint(x: middle.x - 3.7, y: middle.y + 0.1))
                check.line(to: NSPoint(x: middle.x - 1.1, y: middle.y - 2.6))
                check.line(to: NSPoint(x: middle.x + 3.8, y: middle.y + 2.8))
                check.lineWidth = 2
                check.lineCapStyle = .round
                check.lineJoinStyle = .round
                NSGraphicsContext.current?.compositingOperation = .destinationOut
                check.stroke()
                return true
            }
            let ring = disc(7.25)
            ring.lineWidth = 1.5
            ring.stroke()
            if center == .pause {
                for x in [middle.x - 2.7, middle.x + 0.9] {
                    NSBezierPath(roundedRect: NSRect(x: x, y: middle.y - 3.2, width: 1.8, height: 6.4), xRadius: 0.6, yRadius: 0.6).fill()
                }
                return true
            }
            let share = max(0, min(1, progress))
            let radius: CGFloat = 4.9
            if share >= 1 {
                disc(radius).fill()
            } else if share > 0 {
                let wedge = NSBezierPath()
                wedge.move(to: middle)
                wedge.appendArc(withCenter: middle, radius: radius, startAngle: 90, endAngle: 90 - 360 * share, clockwise: true)
                wedge.close()
                wedge.fill()
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

// feature: mac.menu-bar
/// The menu bar window, the Focus page in small and always in step with it (both read PlanningModel): today's steps
/// in their queue order (drag to reorder), each with Complete and, on hover, Start and Remove; the session with its
/// ring, Pause or Resume, Done and Stop; after a pomodoro a short break; before one the first step with the timer
/// kind and Start. Add step writes a step for today under the task in focus (changeable), or a quick task.
struct MenuBarView: View {
    @Environment(AppModel.self) private var model
    @Environment(NativeSurfaces.self) private var surfaces
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @State private var planning = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    @State private var gearAnchor = KitAnchorBox()
    @State private var showDone = false
    /// Why a step could not be completed or the timer did not change; the main window's notice may be out of sight.
    @State private var message = ""

    private var today: String { planning.today.isEmpty ? TaskDates.today(surfaces.timeZone) : planning.today }
    private var day: TasksApi.FocusDay? { planning.day(today) }
    private var queue: [String] { day?.taskIds ?? [] }
    private var done: [String] { day?.doneTaskIds ?? [] }
    private var session: TasksApi.FocusTimer? {
        guard let timer = surfaces.timer, timer.state == .running || timer.state == .paused, !timer.taskId.isEmpty
        else { return nil }
        return timer
    }
    private var upNext: [String] { queue.filter { $0 != session?.taskId } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Group {
                if let session {
                    sessionCard(session)
                } else if surfaces.breakEnd != nil {
                    breakCard
                } else if let first = queue.first {
                    startCard(first)
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 12)
            if !message.isEmpty {
                Text(message).font(.system(size: 12)).foregroundStyle(Palette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)
            }
            ScrollView {
                steps.padding(.horizontal, 6).padding(.top, 6).padding(.bottom, 4)
            }
            .frame(maxHeight: 400)
            .fixedSize(horizontal: false, vertical: true)
            MenuAddStep(today: today, focusTaskId: session?.taskId ?? queue.first ?? "")
                .padding(.horizontal, 12)
                .padding(.bottom, 10)
            footer
        }
        .frame(width: 384)
        .background(Palette.surface)
        .buttonStyle(.kitBare)
        .overlay { OverlayLayer() }
        .task {
            message = ""
            await surfaces.refreshToday()
            if model.catalog.projects.isEmpty { _ = await model.loadCatalog() }
            // Every open task, for Complete, the area a session is logged under and Add step's tasks.
            if planning.tasks.isEmpty { await planning.load() }
        }
    }

    // MARK: Header

    private var header: some View {
        let total = queue.count + done.count
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 2) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("Focus").font(.system(size: 16, weight: .bold)).foregroundStyle(Palette.fg)
                    Text(summary).font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1)
                }
                Spacer()
                Button { show(page: .focus) } label: { Image(systemName: "macwindow") }
                    .buttonStyle(.kitIcon)
                    .help("Open Focus")
                    .accessibilityLabel("Open Focus")
                Button { openGear() } label: { Image(systemName: "gearshape") }
                    .buttonStyle(.kitIcon(on: Overlays.shared.isShowing("menu-bar-gear")))
                    .kitAnchor(gearAnchor)
                    .help("Settings")
                    .accessibilityLabel("Settings and more")
            }
            if total > 0 {
                KitProgressBar(value: Double(done.count) / Double(total), color: done.count == total ? Palette.ok : Palette.accent)
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .padding(.top, 14)
    }

    private var summary: String {
        var parts = [TaskDates.longDate(today)]
        let total = queue.count + done.count
        if total > 0 { parts.append(done.count == total ? "all \(total) done" : "\(done.count) of \(total) done") }
        let logged = planning.entries.filter { $0.day == today }.reduce(0) { $0 + $1.seconds } / 60
        if logged > 0 { parts.append("\(TaskDates.minutes(logged)) focused") }
        return parts.joined(separator: " · ")
    }

    private func openGear() {
        let overlays = Overlays.shared
        let surfaces = surfaces
        let openSettings = openSettings
        let open = { (page: Page) in show(page: page) }
        // surface: menubar.settings
        overlays.show("menu-bar-gear", at: overlays.rect(of: gearAnchor.view)) {
            KitMenuPanel(width: 210) {
                KitMenuRow(title: "Open Tasks", icon: "macwindow") {
                    overlays.close()
                    open(.today)
                }
                KitMenuRow(title: "Plan this week", icon: "square.grid.3x2") {
                    overlays.close()
                    open(.plan)
                }
                KitMenuRow(title: "Refresh", icon: "arrow.clockwise") {
                    overlays.close()
                    Task { await surfaces.refreshToday() }
                }
                KitMenuDivider()
                KitMenuRow(title: "Settings…", icon: "gearshape") {
                    overlays.close()
                    NSApp.activate(ignoringOtherApps: true)
                    openSettings()
                }
                KitMenuRow(title: "Quit Tasks", icon: "power") { NSApp.terminate(nil) }
            }
        }
    }

    // MARK: Session

    // feature: focus.mini-timer
    /// The running or paused session: its ring with the time left (or so far), the step and its task, Pause or
    /// Resume, Done (stop and complete) and Stop. A question takes the buttons' place: whether to count the time away,
    /// then "Still going?", while the ring holds the time to log.
    private func sessionCard(_ timer: TasksApi.FocusTimer) -> some View {
        let running = timer.state == .running
        let asked = surfaces.question
        let elapsed = asked?.seconds ?? surfaces.elapsed(now: surfaces.tick)
        let target = timer.targetSeconds ?? 0
        let parent = planning.parentTitle(timer.taskId)
        return HStack(alignment: .center, spacing: 14) {
            ZStack {
                TimerRing(progress: UiSpec.ringProgress(elapsed: elapsed, target: target,
                                                        minutes: planning.minutes(timer.taskId)),
                          running: running, lineWidth: 4.5)
                VStack(spacing: 0) {
                    Text(asked?.time ?? Clock.duration(target > 0 ? max(0, target - elapsed) : elapsed))
                        .font(.system(size: 13, weight: .bold)).monospacedDigit().foregroundStyle(Palette.fg)
                    Text(asked != nil ? "to log" : (target > 0 ? "left" : "so far")).font(.system(size: 9.5)).foregroundStyle(Palette.muted)
                }
            }
            .frame(width: 62, height: 62)
            VStack(alignment: .leading, spacing: 3) {
                Text(parent.isEmpty ? (running ? "In focus" : "Paused") : "\(running ? "In focus" : "Paused") · \(parent)")
                    .font(.system(size: 11.5)).foregroundStyle(running ? Palette.accentFg : Palette.muted).lineLimit(1)
                Text(stepTitle(timer.taskId))
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(2)
                    .contentShape(Rectangle())
                    .onTapGesture { openStep(timer.taskId) }
                if let away = idle.question {
                    HStack(spacing: 6) {
                        Text("Away \(away.minutes) min. Count it?").font(.system(size: 12)).foregroundStyle(Palette.muted)
                        Button("Keep") { idle.answer(keep: true) }
                            .buttonStyle(.kit(.primary, small: true))
                            .disabled(away.answered)
                        Button("Discard") { idle.answer(keep: false) }
                            .buttonStyle(.kit(.quiet, small: true))
                            .disabled(away.answered)
                    }
                    .padding(.top, 4)
                } else if let asked {
                    StillGoing(question: asked, small: true, busy: planning.busy.contains("timer")) {
                        finish(timer.taskId)
                    } command: { action in
                        command(action, timer.taskId)
                    }
                    .padding(.top, 4)
                } else {
                    HStack(spacing: 6) {
                        Button {
                            command(running ? .pause : .resume, timer.taskId)
                        } label: {
                            Label(running ? "Pause" : "Resume", systemImage: running ? "pause.fill" : "play.fill")
                        }
                        .buttonStyle(.kit(.primary, small: true))
                        Button { finish(timer.taskId) } label: { Label("Done", systemImage: "checkmark") }
                            .buttonStyle(.kit(.secondary, small: true))
                            .help("Stop the session and complete the step")
                        Button { command(.stop, timer.taskId) } label: { Label("Stop", systemImage: "stop") }
                            .buttonStyle(.kit(.quiet, small: true))
                            .help("Stop and save the time")
                    }
                    .disabled(planning.busy.contains("timer"))
                    .padding(.top, 4)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.accentBg.opacity(0.6)))
    }

    /// After a pomodoro: the break's ring counting down, the next step, Start next and Skip.
    private var breakCard: some View {
        let left = surfaces.breakLeft(now: surfaces.tick)
        let next = queue.first
        return HStack(alignment: .center, spacing: 14) {
            ZStack {
                TimerRing(progress: 1 - Double(left) / Double(max(1, surfaces.breakSeconds)), lineWidth: 4.5, color: Palette.ok)
                Image(systemName: "cup.and.saucer").font(.system(size: 15)).foregroundStyle(Palette.ok)
            }
            .frame(width: 62, height: 62)
            VStack(alignment: .leading, spacing: 3) {
                Text("Break · \(Clock.duration(left)) left").font(.system(size: 11.5)).foregroundStyle(Palette.ok)
                    .monospacedDigit()
                Text(next.map { "Next: \(stepTitle($0))" } ?? "Nothing else planned today")
                    .font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(2)
                HStack(spacing: 6) {
                    if let next {
                        Button { start(next) } label: { Label("Start next", systemImage: "play.fill") }
                            .buttonStyle(.kit(.primary, small: true))
                            .disabled(planning.busy.contains("timer"))
                    }
                    Button("Skip break") { surfaces.endBreak() }
                        .buttonStyle(.kit(.quiet, small: true))
                }
                .padding(.top, 4)
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.okBg))
    }

    /// Before a session: the first step of the day, the timer kind (shared with Focus) and Start.
    private func startCard(_ id: String) -> some View {
        let parent = planning.parentTitle(id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                KitChip(title: "Up first")
                if !parent.isEmpty {
                    Text(parent).font(.system(size: 11.5)).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            Text(stepTitle(id)).font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(2)
                .contentShape(Rectangle())
                .onTapGesture { openStep(id) }
            HStack(spacing: 8) {
                KitSegmented(selection: Binding(get: { planning.timerTarget }, set: { planning.timerTarget = $0 }),
                             options: [(25 * 60, "25 min"), (50 * 60, "50 min"), (0, "Count up")], small: true)
                    .fixedSize()
                Spacer(minLength: 0)
                Button { start(id) } label: { Label("Start", systemImage: "play.fill") }
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(planning.busy.contains("timer"))
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.surface2))
    }

    // MARK: Steps

    @ViewBuilder
    private var steps: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("Today's steps").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.fg)
                let minutes = upNext.reduce(0) { $0 + planning.minutes($1) }
                Text(minutes > 0 ? "\(upNext.count) · \(TaskDates.minutes(minutes))" : "\(upNext.count)")
                    .font(.system(size: 12)).foregroundStyle(Palette.subtle).monospacedDigit()
                Spacer()
                if !done.isEmpty {
                    Button {
                        withAnimation(.easeOut(duration: 0.15)) { showDone.toggle() }
                    } label: {
                        Text(showDone ? "Hide done" : "\(done.count) done")
                            .font(.system(size: 12)).foregroundStyle(Palette.muted)
                            .padding(.horizontal, 6)
                            .frame(height: 22)
                    }
                    .buttonStyle(KitHoverFill(radius: 6))
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 6)
            .padding(.bottom, 4)
            if queue.isEmpty, done.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "scope").font(.system(size: 20)).foregroundStyle(Palette.tick)
                    Text(planning.loading && planning.tasks.isEmpty ? "Loading…" : "No steps planned for today")
                        .font(.system(size: 13)).foregroundStyle(Palette.muted)
                    Button("Plan this week") { show(page: .plan) }.buttonStyle(.kitLink)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 16)
            } else if upNext.isEmpty {
                Text(session == nil ? "Every step of today is done." : "Nothing else planned today.")
                    .font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                    .padding(.horizontal, 10).padding(.vertical, 8)
            }
            ForEach(upNext, id: \.self) { id in
                MenuStepRow(id: id, today: today, sessionBusy: session != nil || planning.busy.contains("timer"),
                            open: { openStep(id) }, complete: { complete(id) }, start: { start(id) },
                            remove: { Task { await planning.move(id, from: today, to: "") } })
            }
            if showDone {
                ForEach(done, id: \.self) { id in
                    MenuStepRow(id: id, today: today, done: true, sessionBusy: true, open: { openStep(id) },
                                complete: {}, start: {}, remove: {})
                }
            }
        }
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 8) {
            Button("Open Focus") { show(page: .focus) }
                .buttonStyle(.kit(.secondary, small: true))
            Button("Plan") { show(page: .plan) }
                .buttonStyle(.kit(.quiet, small: true))
            Spacer()
            Button { Task { await surfaces.refreshToday() } } label: { Image(systemName: "arrow.clockwise") }
                .buttonStyle(.kitIcon(size: 26))
                .help("Refresh")
                .accessibilityLabel("Refresh")
        }
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 9)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    // MARK: Actions

    private func stepTitle(_ id: String) -> String {
        if planning.byId[id] == nil, planning.focusTasks[id] == nil, surfaces.timer?.taskId == id, !surfaces.timerTitle.isEmpty {
            return surfaces.timerTitle
        }
        return planning.title(id)
    }

    private func show(page: Page) {
        openWindow(id: "main")
        NSApp.activate(ignoringOtherApps: true)
        model.route = Route(page: page)
    }

    private func openStep(_ id: String) {
        openWindow(id: "main")
        NSApp.activate(ignoringOtherApps: true)
        Task { await model.openTask(id) }
    }

    private func command(_ action: TasksApi.CommandFocusTimerRequest.Action, _ taskId: String) {
        message = ""
        Task {
            if let fresh = surfaces.timer { planning.timer = fresh }
            let taken = await planning.timerCommand(action, taskId: taskId)
            if !taken { message = planning.error }
        }
    }

    /// Start a session on a step with the shared timer kind; it ends any break.
    private func start(_ id: String) {
        Task {
            // The session is logged under the step's area, which needs its task and ancestors.
            if planning.byId[id] == nil { await planning.load() }
            if let fresh = surfaces.timer { planning.timer = fresh }
            surfaces.endBreak()
            await planning.timerCommand(.start, taskId: id, target: planning.timerTarget)
        }
    }

    /// Complete a step from the day's queue; a session on it settles in the same write. The step is read first: the
    /// plan's copy may be from before an edit, and its old etag would be refused at every press.
    private func complete(_ id: String) {
        message = ""
        Task {
            do {
                let task = try await TasksConnection.shared.getTask(.with { $0.name = "tasks/\(id)" })
                // Completed elsewhere meanwhile: reading the day again settles it.
                var failure: String?
                if !task.completed {
                    failure = await model.finishTask(task, requestId: TasksConnection.requestId(), focusDay: today)
                }
                message = failure ?? ""
                if failure == nil, task.recurrence.isEmpty, let index = planning.tasks.firstIndex(where: { $0.id == id }) {
                    planning.tasks[index].completed = true
                }
            } catch {
                message = describeError(error)
            }
            await planning.loadDay(today)
            await surfaces.refreshTimer()
        }
    }

    /// Done: stop the session (its time is saved) and complete its step, which a failed Stop leaves open while the
    /// session asks (PlanningModel.finishSession).
    private func finish(_ id: String) {
        message = ""
        Task {
            if let fresh = surfaces.timer { planning.timer = fresh }
            let asked = surfaces.question != nil
            let saved = await planning.timerCommand(.stop, taskId: id)
            if saved || !asked { complete(id) } else { message = planning.error }
        }
    }
}

/// One step of today in the menu bar: a grip on hover, Complete, the title and its task, the estimate; on hover
/// Start and Remove. A click opens it; drag it onto another step to put it before that one.
struct MenuStepRow: View {
    @State private var planning = PlanningModel.shared
    let id: String
    let today: String
    var done = false
    let sessionBusy: Bool
    let open: () -> Void
    let complete: () -> Void
    let start: () -> Void
    let remove: () -> Void
    @State private var hover = false
    @State private var dropping = false

    var body: some View {
        let minutes = planning.minutes(id)
        let parent = planning.parentTitle(id)
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "line.3.horizontal")
                .font(.system(size: 10)).foregroundStyle(Palette.tick)
                .frame(width: 10)
                .opacity(hover && !done ? 1 : 0)
            StepCheck(done: done, busy: planning.busy.contains(id), action: complete)
            VStack(alignment: .leading, spacing: 1) {
                Text(planning.title(id))
                    .font(.system(size: 13.5))
                    .foregroundStyle(done ? Palette.muted : Palette.fg)
                    .strikethrough(done, color: Palette.tick)
                    .lineLimit(2)
                if !parent.isEmpty {
                    Text(parent).font(.system(size: 11.5)).foregroundStyle(Palette.subtle).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if hover, !done {
                Button(action: start) { Image(systemName: "play.fill") }
                    .buttonStyle(.kitIcon(size: 26))
                    .disabled(sessionBusy)
                    .help(sessionBusy ? "A session is running" : "Start a session")
                    .accessibilityLabel("Start a session on \(planning.title(id))")
                Button(action: remove) { Image(systemName: "xmark") }
                    .buttonStyle(.kitIcon(size: 26))
                    .help("Remove from today")
                    .accessibilityLabel("Remove \(planning.title(id)) from today")
            } else if minutes > 0 {
                Text(TaskDates.minutes(minutes)).font(.system(size: 11.5)).foregroundStyle(Palette.subtle).monospacedDigit()
            }
        }
        .padding(.leading, 4)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .frame(minHeight: 40)
        .background(RoundedRectangle(cornerRadius: 8).fill(hover ? Palette.hover : Color.clear))
        .overlay(alignment: .top) {
            if dropping { Capsule().fill(Palette.accent).frame(height: 2).padding(.horizontal, 6).offset(y: -1) }
        }
        .contentShape(Rectangle())
        .onTapGesture(perform: open)
        .onHover { hover = $0 }
        .kitDraggableRow(id) {
            Text(planning.title(id)).font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.fg).lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
        }
        .dropDestination(for: String.self) { ids, _ in
            guard !done, let moving = ids.first, moving != id else { return false }
            Task { await planning.move(moving, from: today, to: today, before: id) }
            return true
        } isTargeted: { dropping = $0 && !done }
        .accessibilityElement(children: .contain)
    }
}

/// A step's round check: a check on hover, filled once done.
struct StepCheck: View {
    let done: Bool
    var busy = false
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle().strokeBorder(done ? Palette.ok : Palette.tick, lineWidth: 1.5)
                    .background(Circle().fill(done ? Palette.ok : Color.clear))
                if done || hover {
                    Image(systemName: "checkmark").font(.system(size: 8, weight: .bold))
                        .foregroundStyle(done ? Palette.onAccent : Palette.muted)
                }
            }
            .frame(width: 17, height: 17)
            .frame(width: 24, height: 24)
            .opacity(busy ? 0.4 : 1)
        }
        .buttonStyle(.kitBare)
        .onHover { hover = $0 }
        .disabled(done || busy)
        .help(done ? "Done" : "Complete step")
        .accessibilityLabel(done ? "Done" : "Complete step")
    }
}

// feature: mac.quick-add
/// Add step: type a step and press Return. It joins today's queue as a step of the task in focus (the session's,
/// else the first queued step's, else the first commitment of the week); the task chip changes it, or makes it a
/// quick task of its own, and the estimate chip sets its time (30 min unless chosen). The title is never parsed.
struct MenuAddStep: View {
    /// A title typed in before the view shows (PreviewSnapshots pictures Add step with its chips).
    @MainActor static var snapshotTitle = ""
    @State private var planning = PlanningModel.shared
    let today: String
    /// The step whose task new steps join by default.
    let focusTaskId: String
    @State private var title = MenuAddStep.snapshotTitle
    @State private var minutes = 30
    @State private var chosenParent: String?
    @State private var saving = false
    @State private var message = ""
    @State private var parentAnchor = KitAnchorBox()
    @State private var minutesAnchor = KitAnchorBox()

    private var parentId: String { chosenParent ?? defaultParent }

    private var defaultParent: String {
        if let parent = parentOf(focusTaskId), !parent.isEmpty { return parent }
        return committed.first?.id ?? ""
    }

    private func parentOf(_ id: String) -> String? {
        id.isEmpty ? nil : (planning.byId[id]?.parentId ?? planning.focusTasks[id]?.parentId)
    }

    private var committed: [TaskItem] {
        let orders = Dictionary(planning.plan.laneOrders.map { ($0.lane, $0.taskIds) }, uniquingKeysWith: { first, _ in first })
        return PlanLogic.committed(PlanLogic.visible(planning.tasks), laneOrders: orders).filter { !$0.completed }
    }

    private func parentTitle(_ id: String) -> String {
        planning.byId[id]?.title ?? planning.focusTasks.values.first { $0.parentId == id }?.parentTitle ?? "Task"
    }

    /// Today's tasks first (the parents of the queued steps), then the week's other commitments, then Quick task.
    private var options: [KitOption<String>] {
        var seen = Set<String>()
        var result: [KitOption<String>] = []
        let queued = (planning.day(today)?.taskIds ?? []).compactMap { parentOf($0) }.filter { !$0.isEmpty }
        // A Standalone or Quick task is one action of its own: it takes no new steps, as on Plan.
        let index = planning.byId
        let parents = (queued + committed.map(\.id)).filter { index[$0].map { PlanLogic.takesSteps($0) } ?? true }
        for id in parents where seen.insert(id).inserted {
            result.append(KitOption(value: id, title: parentTitle(id), icon: "circle.fill",
                                    iconColor: AreaChip.color(planning.effectiveArea(id))))
        }
        result.append(KitOption(value: "", title: "Quick task (no parent)", icon: "bolt"))
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "plus").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.accent)
                KitTextField(prompt: "Add a step for today", text: $title, font: .system(size: 13.5), bare: true, onSubmit: add)
            }
            if !title.trimmingCharacters(in: .whitespaces).isEmpty {
                HStack(spacing: 6) {
                    Button { pickParent() } label: {
                        MenuChip(title: parentId.isEmpty ? "Quick task" : parentTitle(parentId),
                                 icon: parentId.isEmpty ? "bolt" : "arrow.turn.down.right")
                    }
                    .kitAnchor(parentAnchor)
                    .help("The task this step belongs to")
                    Button { pickMinutes() } label: { MenuChip(title: "\(minutes) min", icon: "clock") }
                        .kitAnchor(minutesAnchor)
                        .fixedSize()
                        .help("Estimate")
                    Spacer(minLength: 0)
                    Button("Add", action: add)
                        .buttonStyle(.kit(.primary, small: true))
                        .disabled(saving)
                }
                .transition(.opacity)
            }
            if !message.isEmpty { Text(message).font(.system(size: 11.5)).foregroundStyle(Palette.danger) }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: 10).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.border))
        .animation(.easeOut(duration: 0.15), value: title.isEmpty)
    }

    private func pickParent() {
        let overlays = Overlays.shared
        // surface: menubar.step-parent
        overlays.show("menu-bar-step-parent", at: overlays.rect(of: parentAnchor.view)) {
            KitOptionList(options: options, selected: parentId, width: 280) { value in
                chosenParent = value
                overlays.close()
            }
        }
    }

    private func pickMinutes() {
        let overlays = Overlays.shared
        // surface: menubar.step-minutes
        overlays.show("menu-bar-step-minutes", at: overlays.rect(of: minutesAnchor.view)) {
            KitOptionList(options: [15, 30, 60, 90].map { KitOption(value: $0, title: "\($0) min") }, selected: minutes, width: 140) { value in
                minutes = value
                overlays.close()
            }
        }
    }

    private func add() {
        let value = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, !saving else { return }
        saving = true
        message = ""
        let parent = parentId
        let estimate = minutes
        title = ""
        Task {
            defer { saving = false }
            if let failure = await planning.addStep(value, minutes: estimate, parentId: parent, day: today) {
                message = failure
                if title.isEmpty { title = value }
            }
        }
    }
}

/// A small chip: an icon or a colour dot, and its value.
struct MenuChip: View {
    let title: String
    var icon = ""
    var dot = ""
    var selected = false
    var tint: Color?

    var body: some View {
        HStack(spacing: 5) {
            if !dot.isEmpty { Circle().fill(Theme.color(hex: dot)).frame(width: 7, height: 7) }
            if !icon.isEmpty { Image(systemName: icon).font(.system(size: 10)).foregroundStyle(tint ?? (selected ? Palette.accentFg : Palette.muted)) }
            Text(title).lineLimit(1)
        }
        .font(.system(size: 12, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? Palette.accentFg : Palette.fg2)
        .padding(.horizontal, 9)
        .frame(height: 24)
        .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Palette.accentBg : Palette.line))
        .contentShape(Rectangle())
    }
}
