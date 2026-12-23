import Foundation

// MARK: - /api/v1/widget Codable DTOs (aligned with packages/protocol/src/index.ts)

public struct WidgetPayload: Codable, Sendable {
    public let generatedAt: String
    public let timeZone: String
    public let today: WidgetPeriodTotals
    public let last7d: WidgetPeriodTotals
    public let last30d: WidgetPeriodTotals
    public let dailyTrend: [WidgetDailyPoint]
    public let topProviders: [WidgetProviderShare]
    public let activityLast7d: WidgetActivitySummary
    public let machinesOnline: Int
    public let machinesTotal: Int
    public let quotaSeries: [QuotaWindowSeries]
}

public struct WidgetPeriodTotals: Codable, Sendable {
    public let costUsd: Double
    public let totalTokens: Int
    public let uncachedInputTokens: Int
    public let cachedInputTokens: Int
    public let cacheCreationTokens: Int
    public let outputTokens: Int
    public let reasoningTokens: Int
    public let cacheSavingsUsd: Double
    public let records: Int
}

public struct WidgetDailyPoint: Codable, Sendable, Identifiable {
    public var id: String { date }
    public let date: String
    public let costUsd: Double
    public let totalTokens: Int
}

public struct WidgetProviderShare: Codable, Sendable, Identifiable {
    public var id: String { provider }
    public let provider: String
    public let costUsd: Double
    public let totalTokens: Int
    public let sharePct: Double
}

public struct WidgetActivityByKind: Codable, Sendable {
    public let tool: Int
    public let mcp: Int
    public let skill: Int
    public let subagent: Int
}

public struct WidgetActivityTopItem: Codable, Sendable, Identifiable {
    public var id: String { "\(kind):\(namespace ?? ""):\(name)" }
    public let kind: String
    public let namespace: String?
    public let name: String
    public let calls: Int
    public let errors: Int
}

public struct WidgetActivitySummary: Codable, Sendable {
    public let totalCalls: Int
    public let totalErrors: Int
    public let byKind: WidgetActivityByKind
    public let topItems: [WidgetActivityTopItem]
}

public struct QuotaBarPoint: Codable, Sendable, Identifiable {
    public var id: Int64 { bucketStartMs }
    public let bucketStartMs: Int64
    public let bucketEndMs: Int64
    public let remainingPct: Double?
    public let minRemainingPct: Double?
    public let maxRemainingPct: Double?
    public let sampleCount: Int
    public let hasReset: Bool
    public let resetReasons: [String]
}

public struct QuotaResetEvent: Codable, Sendable, Identifiable {
    public var id: String { "\(provider):\(accountKey):\(windowId):\(detectedAtMs)" }
    public let provider: String
    public let accountKey: String
    public let windowId: String
    public let detectedAtMs: Int64
    public let previousResetsAtMs: Int64?
    public let newResetsAtMs: Int64?
    public let beforeRemainingPct: Double
    public let afterRemainingPct: Double
    public let reason: String
}

public struct QuotaWindowSeries: Codable, Sendable, Identifiable {
    public var id: String { "\(provider):\(accountKey):\(windowId)" }
    public let provider: String
    public let accountKey: String
    public let accountLabel: String
    public let planLabel: String?
    public let windowId: String
    public let windowLabel: String
    public let durationSeconds: Int?
    public let currentRemainingPct: Double?
    public let historyThroughMs: Int64?
    public let mostRecentResetAtMs: Int64?
    public let mostRecentResetReason: String?
    public let mostRecentResetObserved: Bool
    public let nextResetAtMs: Int64?
    public let bars: [QuotaBarPoint]
    public let resets: [QuotaResetEvent]
}

// MARK: - Formatting helpers

public enum WidgetFormatters {
    public static func providerLabel(_ provider: String) -> String {
        switch provider.lowercased() {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "cursor": return "Cursor"
        case "opencode": return "OpenCode"
        case "antigravity": return "Antigravity"
        case "grok": return "Grok Build"
        case "pi": return "Pi"
        case "muse": return "Muse Code"
        case "copilot": return "GitHub Copilot"
        case "omp": return "OMP"
        case "kilo": return "Kilo Code"
        case "gemini": return "Gemini"
        default: return provider.capitalized
        }
    }

    public static func usd(_ value: Double) -> String {
        if value >= 100 {
            return String(format: "$%.0f", value)
        }
        if value >= 10 {
            return String(format: "$%.1f", value)
        }
        return String(format: "$%.2f", value)
    }

    public static func tokens(_ count: Int) -> String {
        let absVal = Double(abs(count))
        let sign = count < 0 ? "-" : ""
        if absVal >= 1_000_000_000 {
            return String(format: "%@%.2fB", sign, absVal / 1_000_000_000)
        }
        if absVal >= 1_000_000 {
            return String(format: "%@%.1fM", sign, absVal / 1_000_000)
        }
        if absVal >= 1_000 {
            return String(format: "%@%.1fK", sign, absVal / 1_000)
        }
        return "\(count)"
    }

    public static func resetCountdown(nextResetAtMs: Int64?, now: Date = Date()) -> String {
        guard let targetMs = nextResetAtMs else { return "—" }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let diffMin = max(0, Int((targetMs - nowMs) / 60_000))
        if diffMin < 60 {
            return "in \(diffMin)m"
        }
        let hours = diffMin / 60
        if hours < 48 {
            return "in \(hours)h \(diffMin % 60)m"
        }
        let days = hours / 24
        return "in \(days)d \(hours % 24)h"
    }

    public static func shortDate(epochMs: Int64?) -> String {
        guard let ms = epochMs else { return "—" }
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}

// MARK: - Preview / Placeholder sample data

public extension WidgetPayload {
    static var placeholder: WidgetPayload {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let hourMs: Int64 = 3_600_000
        let sampleBars: [QuotaBarPoint] = (0..<24).map { idx in
            let isReset = idx == 12
            let pct: Double = idx < 12 ? Double(100 - idx * 6) : Double(100 - (idx - 12) * 5)
            return QuotaBarPoint(
                bucketStartMs: nowMs - Int64(24 - idx) * 6 * hourMs,
                bucketEndMs: nowMs - Int64(23 - idx) * 6 * hourMs,
                remainingPct: max(8, pct),
                minRemainingPct: max(8, pct),
                maxRemainingPct: max(8, pct),
                sampleCount: 3,
                hasReset: isReset,
                resetReasons: isReset ? ["scheduled"] : []
            )
        }

        let trend: [WidgetDailyPoint] = (0..<14).map { i in
            WidgetDailyPoint(
                date: String(format: "2026-12-%02d", i + 6),
                costUsd: Double((i * 7 + 5) % 18) + 1.2,
                totalTokens: ((i * 7 + 5) % 18 + 1) * 420_000
            )
        }

        return WidgetPayload(
            generatedAt: ISO8601DateFormatter().string(from: Date()),
            timeZone: TimeZone.current.identifier,
            today: WidgetPeriodTotals(
                costUsd: 4.82,
                totalTokens: 2_350_000,
                uncachedInputTokens: 320_000,
                cachedInputTokens: 1_850_000,
                cacheCreationTokens: 60_000,
                outputTokens: 120_000,
                reasoningTokens: 0,
                cacheSavingsUsd: 2.15,
                records: 42
            ),
            last7d: WidgetPeriodTotals(
                costUsd: 38.40,
                totalTokens: 19_800_000,
                uncachedInputTokens: 2_400_000,
                cachedInputTokens: 15_900_000,
                cacheCreationTokens: 500_000,
                outputTokens: 1_000_000,
                reasoningTokens: 0,
                cacheSavingsUsd: 16.20,
                records: 310
            ),
            last30d: WidgetPeriodTotals(
                costUsd: 142.90,
                totalTokens: 78_200_000,
                uncachedInputTokens: 9_800_000,
                cachedInputTokens: 62_100_000,
                cacheCreationTokens: 2_100_000,
                outputTokens: 4_200_000,
                reasoningTokens: 0,
                cacheSavingsUsd: 64.50,
                records: 1290
            ),
            dailyTrend: trend,
            topProviders: [
                WidgetProviderShare(provider: "claude", costUsd: 24.5, totalTokens: 12_400_000, sharePct: 64),
                WidgetProviderShare(provider: "codex", costUsd: 13.9, totalTokens: 7_400_000, sharePct: 36)
            ],
            activityLast7d: WidgetActivitySummary(
                totalCalls: 412,
                totalErrors: 6,
                byKind: WidgetActivityByKind(tool: 318, mcp: 54, skill: 22, subagent: 18),
                topItems: []
            ),
            machinesOnline: 2,
            machinesTotal: 2,
            quotaSeries: [
                QuotaWindowSeries(
                    provider: "claude",
                    accountKey: "personal",
                    accountLabel: "Claude Max",
                    planLabel: "Max",
                    windowId: "7d",
                    windowLabel: "7-day",
                    durationSeconds: 604_800,
                    currentRemainingPct: 45,
                    historyThroughMs: nowMs,
                    mostRecentResetAtMs: nowMs - 3 * 86_400_000,
                    mostRecentResetReason: "scheduled",
                    mostRecentResetObserved: true,
                    nextResetAtMs: nowMs + 4 * 86_400_000,
                    bars: sampleBars,
                    resets: []
                )
            ]
        )
    }
}
