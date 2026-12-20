import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

export interface ResolvedIdentity {
  /** Normalized opaque key safe to send to Hub (never a raw local filesystem path). */
  readonly accountKey: string;
  readonly accountLabel: string;
  /** True when tied to an actual user account (safe to share across machines). */
  readonly identified: boolean;
}

/** Creates a stable, non-reversible anonymous key scoped to one machine and directory (P1-4 / P1-5). */
export function anonymousAccountKey(provider: string, machineId: string, scope: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${provider}\0${machineId}\0${scope}`)
    .digest("hex")
    .slice(0, 12);
  return `anon:${provider}:${digest}`;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
    const json = Buffer.from(normalized + pad, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractEmailFromCodexAuth(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const directEmail = obj["email"];
  if (typeof directEmail === "string" && directEmail.includes("@")) {
    return directEmail.trim().toLowerCase();
  }
  const tokens = obj["tokens"];
  if (typeof tokens === "object" && tokens !== null) {
    const t = tokens as Record<string, unknown>;
    for (const key of ["id_token", "access_token"] as const) {
      if (typeof t[key] === "string") {
        const claims = decodeJwtPayload(t[key]);
        if (claims && typeof claims["email"] === "string" && claims["email"].includes("@")) {
          return claims["email"].trim().toLowerCase();
        }
        const profile = claims?.["https://api.openai.com/profile"];
        if (
          typeof profile === "object" &&
          profile !== null &&
          typeof (profile as Record<string, unknown>)["email"] === "string"
        ) {
          return String((profile as Record<string, unknown>)["email"]).trim().toLowerCase();
        }
      }
    }
  }
  return null;
}

/**
 * Resolves Codex's local account identity BEFORE acquiring a Hub quota lease or tagging passive
 * rollout snapshots (P1-4). Falls back to a machine+dir hashed anonymous key so unknown rollouts
 * are never blindly merged across machines.
 */
export async function resolveCodexIdentity(options: {
  readonly codexDirs: readonly string[];
  readonly machineId: string;
}): Promise<ResolvedIdentity> {
  const candidateDirs = new Set<string>();
  for (const dir of options.codexDirs) {
    candidateDirs.add(dir);
    const base = NodePath.basename(dir).toLowerCase();
    if (base === "sessions" || base === "archived_sessions") {
      candidateDirs.add(NodePath.dirname(dir));
    }
  }

  for (const dir of candidateDirs) {
    const authPath = NodePath.join(dir, "auth.json");
    try {
      const text = await NodeFS.readFile(authPath, "utf8");
      const parsed = JSON.parse(text);
      const email = extractEmailFromCodexAuth(parsed);
      if (email) {
        return {
          accountKey: email,
          accountLabel: email,
          identified: true,
        };
      }
    } catch {
      // auth.json missing or unreadable; continue checking other dirs.
    }
  }

  const scope = options.codexDirs[0] ?? "default";
  return {
    accountKey: anonymousAccountKey("codex", options.machineId, scope),
    accountLabel: `Codex (${options.machineId})`,
    identified: false,
  };
}

/**
 * Normalizes a Claude login identity into a safe opaque lease/history key (P1-5: never sends paths).
 */
export function resolveClaudeIdentity(options: {
  readonly email: string | null | undefined;
  readonly configDir: string;
  readonly machineId: string;
}): ResolvedIdentity {
  const email = options.email?.trim().toLowerCase();
  if (email && email.includes("@")) {
    return {
      accountKey: email,
      accountLabel: email,
      identified: true,
    };
  }
  return {
    accountKey: anonymousAccountKey("claude", options.machineId, options.configDir),
    accountLabel: `Claude (${options.machineId})`,
    identified: false,
  };
}

/**
 * Computes an opaque account identifier for Cursor dedupe from local Cursor storage when enabled,
 * without ever transmitting raw auth tokens to the Hub (P1-3 / P1-5).
 */
export async function resolveCursorAccountId(
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string | undefined> {
  const candidates: string[] = [];
  if (process.platform === "win32" && env["APPDATA"]) {
    candidates.push(NodePath.join(env["APPDATA"], "Cursor", "User", "globalStorage", "state.vscdb"));
  } else if (process.platform === "darwin") {
    candidates.push(
      NodePath.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
    );
  } else {
    candidates.push(NodePath.join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"));
  }

  for (const dbPath of candidates) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare(`SELECT value FROM ItemTable WHERE key = 'cursorAuth/cachedEmail' LIMIT 1`)
          .get() as { value?: string } | undefined;
        const email = row?.value?.trim().toLowerCase();
        if (email && email.includes("@")) {
          const digest = NodeCrypto.createHash("sha256").update(email).digest("hex").slice(0, 16);
          return `cursor:${digest}`;
        }
      } finally {
        db.close();
      }
    } catch {
      // Cursor DB absent or unreadable
    }
  }
  return undefined;
}
