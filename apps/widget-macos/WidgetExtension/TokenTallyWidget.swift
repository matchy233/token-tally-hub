import SwiftUI
import WidgetKit

// MARK: - Timeline Entry & Provider

struct TokenTallyEntry: TimelineEntry {
    let date: Date
    let payload: WidgetPayload?
    let errorMessage: String?
    let isPlaceholder: Bool
}

struct TokenTallyTimelineProvider: TimelineProvider {
    func placeholder(in context: Context) -> TokenTallyEntry {
        TokenTallyEntry(date: Date(), payload: .placeholder, errorMessage: nil, isPlaceholder: true)
    }

    func getSnapshot(in context: Context, completion: @escaping (TokenTallyEntry) -> Void) {
        if context.isPreview {
            completion(placeholder(in: context))
            return
        }
        Task {
            let entry = await loadCurrentEntry()
            completion(entry)
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<TokenTallyEntry>) -> Void) {
        Task {
            let entry = await loadCurrentEntry()
            // Refresh every 15 minutes (standard WidgetKit budget-friendly cadence).
            let nextRefresh = Calendar.current.date(byAdding: .minute, value: 15, to: Date()) ?? Date().addingTimeInterval(900)
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
        }
    }

    private func loadCurrentEntry() async -> TokenTallyEntry {
        let client = HubApiClient()
        do {
            let payload = try await client.fetchWidget(
                timeZone: TimeZone.current.identifier,
                quotaDays: 30
            )
            return TokenTallyEntry(date: Date(), payload: payload, errorMessage: nil, isPlaceholder: false)
        } catch {
            return TokenTallyEntry(date: Date(), payload: nil, errorMessage: error.localizedDescription, isPlaceholder: false)
        }
    }
}

// MARK: - Reusable Subviews (T3 aesthetic + Plan Quota drawdown chart)

struct HeaderStrip: View {
    let payload: WidgetPayload?
    let hasError: Bool
    let palette: T3Palette

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 7, height: 7)
            Text("Token Tally")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(palette.foreground)
            Spacer()
            if let payload {
                Text("\(payload.machinesOnline)/\(payload.machinesTotal) online")
                    .font(.system(size: 10, weight: .medium).monospacedDigit())
                    .foregroundStyle(palette.foregroundMuted)
            }
        }
    }

    private var dotColor: Color {
        if hasError { return palette.statusDanger }
        if (payload?.machinesOnline ?? 0) > 0 { return palette.statusSuccess }
        return palette.foregroundMuted
    }
}

struct MetricTile: View {
    let label: String
    let period: WidgetPeriodTotals
    let palette: T3Palette

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.system(size: 9, weight: .medium))
                .foregroundStyle(palette.foregroundMuted)
            Text(WidgetFormatters.usd(period.costUsd))
                .font(.system(size: 15, weight: .bold).monospacedDigit())
                .foregroundStyle(palette.foreground)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(WidgetFormatters.tokens(period.totalTokens))
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(palette.foregroundMuted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(palette.surface1)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(palette.border, lineWidth: 1)
                )
        )
    }
}

struct DailySparklineView: View {
    let points: [WidgetDailyPoint]
    let topProviders: [WidgetProviderShare]
    let palette: T3Palette

    var body: some View {
        let maxCost = max(0.01, points.map(\.costUsd).max() ?? 0.01)
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text("14-day trend")
                    .font(.system(size: 10))
                    .foregroundStyle(palette.foregroundMuted)
                Spacer()
                Text(
                    topProviders.prefix(2)
                        .map { "\(WidgetFormatters.providerLabel($0.provider)) \(Int($0.sharePct.rounded()))%" }
                        .joined(separator: " · ")
                )
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(palette.foregroundMuted)
                .lineLimit(1)
            }

            GeometryReader { geo in
                HStack(alignment: .bottom, spacing: 2) {
                    ForEach(points) { point in
                        let ratio = point.costUsd > 0 ? max(0.12, point.costUsd / maxCost) : 0.05
                        RoundedRectangle(cornerRadius: 2, style: .continuous)
                            .fill(point.costUsd > 0 ? palette.quotaBlue.opacity(0.9) : palette.border.opacity(0.6))
                            .frame(height: max(2, geo.size.height * ratio))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
            }
            .frame(height: 26)
        }
    }
}

/// Replicates the "Recent plan usage" blue drawdown bars with vertical dashed Reset markers,
/// Most recent reset date, and Next reset countdown.
struct QuotaDrawdownCard: View {
    let series: QuotaWindowSeries
    let palette: T3Palette
    let now: Date
    let barLimit: Int
    let chartHeight: CGFloat

    var body: some View {
        let bars = Array(series.bars.suffix(barLimit))
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(WidgetFormatters.providerLabel(series.provider)) · \(series.windowLabel)")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.foreground)
                    .lineLimit(1)
                Text(series.accountLabel)
                    .font(.system(size: 10))
                    .foregroundStyle(palette.foregroundMuted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer()
                Text(series.currentRemainingPct.map { "\(Int($0.rounded()))%" } ?? "—")
                    .font(.system(size: 12, weight: .bold).monospacedDigit())
                    .foregroundStyle(palette.foreground)
            }

            GeometryReader { geo in
                ZStack(alignment: .bottom) {
                    HStack(alignment: .bottom, spacing: 2) {
                        ForEach(bars) { bar in
                            ZStack(alignment: .bottomLeading) {
                                Color.clear
                                if bar.hasReset {
                                    Path { path in
                                        path.move(to: CGPoint(x: 0.5, y: 0))
                                        path.addLine(to: CGPoint(x: 0.5, y: geo.size.height))
                                    }
                                    .stroke(
                                        palette.foregroundMuted.opacity(0.75),
                                        style: StrokeStyle(lineWidth: 1, dash: [2.5, 2.5])
                                    )
                                }
                                if let pct = bar.remainingPct {
                                    let clamped = max(4, min(100, pct))
                                    RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                                        .fill(palette.quotaBlue)
                                        .frame(height: geo.size.height * (clamped / 100.0))
                                }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                        }
                    }
                    Rectangle()
                        .fill(palette.border)
                        .frame(height: 1)
                }
            }
            .frame(height: chartHeight)

            HStack {
                Text("Reset: \(WidgetFormatters.shortDate(epochMs: series.mostRecentResetAtMs))")
                Spacer()
                Text("Next \(WidgetFormatters.resetCountdown(nextResetAtMs: series.nextResetAtMs, now: now))")
            }
            .font(.system(size: 9.5).monospacedDigit())
            .foregroundStyle(palette.foregroundMuted)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .fill(palette.surface1)
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .stroke(palette.border, lineWidth: 1)
                )
        )
    }
}

// MARK: - Widget Family Views

struct TokenTallyWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme
    let entry: TokenTallyEntry

    var body: some View {
        let palette = T3Palette.forScheme(colorScheme)
        Group {
            if let payload = entry.payload {
                switch family {
                case .systemSmall:
                    smallView(payload: payload, palette: palette)
                case .systemMedium:
                    mediumView(payload: payload, palette: palette)
                default:
                    largeView(payload: payload, palette: palette)
                }
            } else {
                errorView(message: entry.errorMessage ?? "Unable to reach Token Tally Hub", palette: palette)
            }
        }
        .redacted(reason: entry.isPlaceholder ? .placeholder : [])
        .containerBackground(for: .widget) {
            palette.surface0
        }
    }

    private func smallView(payload: WidgetPayload, palette: T3Palette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HeaderStrip(payload: payload, hasError: false, palette: palette)

            VStack(alignment: .leading, spacing: 2) {
                Text("Today")
                    .font(.system(size: 10))
                    .foregroundStyle(palette.foregroundMuted)
                Text(WidgetFormatters.usd(payload.today.costUsd))
                    .font(.system(size: 22, weight: .bold).monospacedDigit())
                    .foregroundStyle(palette.foreground)
                Text("\(WidgetFormatters.tokens(payload.today.totalTokens)) · 7d \(WidgetFormatters.usd(payload.last7d.costUsd))")
                    .font(.system(size: 10).monospacedDigit())
                    .foregroundStyle(palette.foregroundMuted)
                    .lineLimit(1)
            }

            Spacer(minLength: 0)

            if let primary = payload.quotaSeries.first {
                VStack(alignment: .leading, spacing: 3) {
                    HStack {
                        Text("\(WidgetFormatters.providerLabel(primary.provider)) \(primary.windowLabel)")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(palette.foreground)
                            .lineLimit(1)
                        Spacer()
                        Text(primary.currentRemainingPct.map { "\(Int($0.rounded()))%" } ?? "—")
                            .font(.system(size: 10, weight: .bold).monospacedDigit())
                            .foregroundStyle(palette.quotaBlue)
                    }
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(palette.border)
                            Capsule()
                                .fill(palette.quotaBlue)
                                .frame(width: geo.size.width * CGFloat(max(0, min(100, primary.currentRemainingPct ?? 0)) / 100.0))
                        }
                    }
                    .frame(height: 5)
                    Text("Next \(WidgetFormatters.resetCountdown(nextResetAtMs: primary.nextResetAtMs, now: entry.date))")
                        .font(.system(size: 9).monospacedDigit())
                        .foregroundStyle(palette.foregroundMuted)
                }
            }
        }
        .padding(2)
    }

    private func mediumView(payload: WidgetPayload, palette: T3Palette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HeaderStrip(payload: payload, hasError: false, palette: palette)

            HStack(spacing: 8) {
                VStack(spacing: 6) {
                    MetricTile(label: "Today", period: payload.today, palette: palette)
                    MetricTile(label: "7 Days", period: payload.last7d, palette: palette)
                }
                .frame(width: 112)

                if let primary = payload.quotaSeries.first {
                    QuotaDrawdownCard(
                        series: primary,
                        palette: palette,
                        now: entry.date,
                        barLimit: 24,
                        chartHeight: 54
                    )
                } else {
                    DailySparklineView(
                        points: payload.dailyTrend,
                        topProviders: payload.topProviders,
                        palette: palette
                    )
                    .padding(8)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(palette.surface1)
                            .overlay(
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .stroke(palette.border, lineWidth: 1)
                            )
                    )
                }
            }
        }
        .padding(2)
    }

    private func largeView(payload: WidgetPayload, palette: T3Palette) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HeaderStrip(payload: payload, hasError: false, palette: palette)

            HStack(spacing: 6) {
                MetricTile(label: "Today", period: payload.today, palette: palette)
                MetricTile(label: "7 Days", period: payload.last7d, palette: palette)
                MetricTile(label: "30 Days", period: payload.last30d, palette: palette)
            }

            DailySparklineView(
                points: payload.dailyTrend,
                topProviders: payload.topProviders,
                palette: palette
            )

            ForEach(payload.quotaSeries.prefix(2)) { series in
                QuotaDrawdownCard(
                    series: series,
                    palette: palette,
                    now: entry.date,
                    barLimit: 32,
                    chartHeight: 40
                )
            }

            Spacer(minLength: 0)

            if payload.activityLast7d.totalCalls > 0 {
                HStack(spacing: 8) {
                    Text("Tools \(payload.activityLast7d.byKind.tool)")
                    Text("·")
                    Text("MCP \(payload.activityLast7d.byKind.mcp)")
                    Text("·")
                    Text("Skills \(payload.activityLast7d.byKind.skill)")
                    Text("·")
                    Text("Subagents \(payload.activityLast7d.byKind.subagent)")
                }
                .font(.system(size: 10).monospacedDigit())
                .foregroundStyle(palette.foregroundMuted)
                .lineLimit(1)
            }
        }
        .padding(2)
    }

    private func errorView(message: String, palette: T3Palette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HeaderStrip(payload: nil, hasError: true, palette: palette)
            Spacer()
            Text("Hub Unavailable")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.foreground)
            Text(message)
                .font(.system(size: 11))
                .foregroundStyle(palette.foregroundMuted)
                .lineLimit(3)
            Text("Open Token Tally Widget app to check Hub URL and HUB_READ_TOKEN.")
                .font(.system(size: 10))
                .foregroundStyle(palette.foregroundMuted)
            Spacer()
        }
        .padding(2)
    }
}

// MARK: - Widget & Bundle Entrypoint

struct TokenTallyWidget: Widget {
    let kind = "com.tokentally.widget.overview"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: TokenTallyTimelineProvider()) { entry in
            TokenTallyWidgetView(entry: entry)
        }
        .configurationDisplayName("Token Tally")
        .description("Multi-machine AI token spend, 14-day trend, and Recent Plan Usage quota reset chart.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

@main
struct TokenTallyWidgetBundle: WidgetBundle {
    var body: some Widget {
        TokenTallyWidget()
    }
}
