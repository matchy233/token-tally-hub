import { describe, expect, it } from "bun:test";
import {
  floorToUtcHourMs,
  formatUtcHourBucket,
  hasIncompleteSource,
  IngestPayloadSchema,
  LeaseRequestSchema,
  parseUtcHourBucketMs,
  sanitizeProjectKey,
  sanitizeRemoteUrl,
} from "./index.js";

describe("protocol schemas", () => {
  it("validates UTC hourly ingest payload and rejects non-hourly buckets", () => {
    const valid = IngestPayloadSchema.safeParse({
      schemaVersion: 1,
      machineId: "workstation-1",
      machineName: "example-pc",
      seq: 1,
      sentAt: "2026-12-19T15:05:00.000Z",
      reportedTimeZone: "America/New_York",
      coverage: {
        sinceUtc: "2026-12-18T15:00:00.000Z",
        untilUtc: "2026-12-19T16:00:00.000Z",
        complete: true,
      },
      providers: ["claude"],
      usageBuckets: [
        {
          bucket: "2026-12-19T14",
          provider: "claude",
          model: "claude-sonnet-4-5",
          totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 50,
            cacheCreationTokens: 0,
            outputTokens: 20,
            reasoningTokens: 0,
          },
          costUsd: 0.01,
          categoryCostUsd: { input: 0.005, cacheRead: 0.001, cacheWrite: 0, output: 0.004 },
          cacheSavingsUsd: 0.002,
          records: 1,
          unpricedRecords: 0,
        },
      ],
      activityBuckets: [],
      sources: [],
      quotaSnapshots: [],
      creditRedemptions: [],
    });
    expect(valid.success).toBe(true);

    const invalidDaily = IngestPayloadSchema.safeParse({
      ...(valid.success ? valid.data : {}),
      usageBuckets: [
        {
          ...(valid.success ? valid.data.usageBuckets[0] : {}),
          bucket: "2026-12-19",
        },
      ],
    });
    expect(invalidDaily.success).toBe(false);
  });

  it("rejects filesystem paths in lease accountKey (P1-5)", () => {
    expect(
      LeaseRequestSchema.safeParse({
        provider: "claude",
        accountKey: "C:\\Users\\example\\.claude",
        machineId: "pc-1",
      }).success,
    ).toBe(false);

    expect(
      LeaseRequestSchema.safeParse({
        provider: "claude",
        accountKey: "user@example.com",
        machineId: "pc-1",
      }).success,
    ).toBe(true);
  });

  it("round-trips UTC hour buckets accurately", () => {
    const ms = Date.UTC(2026, 11, 19, 14, 37, 12);
    const floored = floorToUtcHourMs(ms);
    const bucket = formatUtcHourBucket(floored);
    expect(bucket).toBe("2026-12-19T14");
    expect(parseUtcHourBucketMs(bucket)).toBe(Date.UTC(2026, 11, 19, 14, 0, 0));
  });

  it("identifies failed and unreadable-path sources as incomplete", () => {
    expect(hasIncompleteSource({ status: "failed", message: null })).toBe(true);
    expect(
      hasIncompleteSource({
        status: "ok",
        message: "2 path(s) could not be read; usage may be incomplete.",
      }),
    ).toBe(true);
    expect(
      hasIncompleteSource({
        status: "ok",
        message: "1 malformed or inconsistent usage record was skipped; usage may be incomplete.",
      }),
    ).toBe(false);
    expect(hasIncompleteSource({ status: "ok", message: null })).toBe(false);
    expect(hasIncompleteSource({ status: "missing", message: null })).toBe(false);
  });

  it("strips embedded credentials, query, and fragment from remote URLs", () => {
    expect(sanitizeRemoteUrl("https://alice:ghp_secret@github.com/org/repo.git?x=1#top")).toBe(
      "https://github.com/org/repo.git",
    );
    expect(sanitizeRemoteUrl("https://ghp_only@github.com/org/repo.git")).toBe(
      "https://github.com/org/repo.git",
    );
    expect(sanitizeRemoteUrl("ssh://git:pw@github.com/org/repo.git")).toBe(
      "ssh://git@github.com/org/repo.git",
    );
    expect(sanitizeRemoteUrl("git:pw@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
    expect(sanitizeRemoteUrl("git:p@ss:word@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
    expect(sanitizeRemoteUrl("git:pw@github.com:org/@scope/my repo.git")).toBe(
      "git@github.com:org/@scope/my repo.git",
    );
    expect(sanitizeRemoteUrl(":secret@github.com:org/repo.git")).toBe("github.com:org/repo.git");
    expect(sanitizeRemoteUrl(null)).toBeNull();
    expect(sanitizeProjectKey("git:git/examplepass%40github.com%3aorg/repo")).toBe(
      "git:github.com/org/repo",
    );
    expect(sanitizeProjectKey("git:git:pw@github.com:org/repo.git")).toBe("git:github.com/org/repo");
    expect(sanitizeProjectKey("git:github.com/%40scope/repo")).toBe("git:github.com/%40scope/repo");
  });
});
