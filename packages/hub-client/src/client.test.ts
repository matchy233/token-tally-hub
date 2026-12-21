import { describe, expect, it } from "bun:test";
import { createHubClient, HubClientError } from "./index.js";

describe("hub-client", () => {
  it("classifies 401 and 429 responses cleanly", async () => {
    const authClient = createHubClient({
      baseUrl: "http://127.0.0.1:8787",
      token: "bad",
      fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    });
    await expect(authClient.health()).rejects.toMatchObject({
      name: "HubClientError",
      code: "auth",
      status: 401,
    });

    const rateClient = createHubClient({
      baseUrl: "http://127.0.0.1:8787",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "slow down" }), {
          status: 429,
          headers: { "Retry-After": "42" },
        }),
    });
    try {
      await rateClient.health();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(HubClientError);
      expect((err as HubClientError).code).toBe("rate_limited");
      expect((err as HubClientError).retryAfterSeconds).toBe(42);
    }
  });

  it("validates health response schema", async () => {
    const client = createHubClient({
      baseUrl: "http://127.0.0.1:8787/",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            status: "ok",
            version: "0.1.0",
            uptimeSeconds: 12,
            machinesCount: 2,
            now: "2026-12-19T15:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const res = await client.health();
    expect(res.machinesCount).toBe(2);
  });
});
