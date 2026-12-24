import * as NodeFSSync from "node:fs";
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream";
import * as NodeZlib from "node:zlib";
import { agentDirectoryFile, claudeHomes, codexDirectories, pluginDataDir } from "paseo-token-tally/core";
import { isSourceAgent, sourceAgentId, type LabelledSource } from "@token-tally/protocol";
import { z } from "zod";

const READ_CONCURRENCY = 16;
const MAX_PARENT_HOPS = 32;

const SavedDirectory = z.object({ version: z.literal(1), entries: z.array(z.unknown()) });
const SavedEntry = z.tuple([z.string().min(1), z.looseObject({ id: z.string(), projectRoot: z.string().min(1) })]);
type SavedEntry = z.infer<typeof SavedEntry>;

const SessionRow = z.object({ session_id: z.string().min(1), cwd: z.string().min(1) });
const PluginHandle = z.object({ data: z.object({ sessionId: z.string().min(1) }) });

const ClaudeLine = z.object({
  sessionId: z.string().min(1),
  entrypoint: z.string(),
  cwd: z.string().min(1).optional(),
});

const optionalText = z.string().min(1).nullish().catch(null);
const CodexLine = z.object({
  type: z.literal("session_meta"),
  payload: z.object({
    id: optionalText,
    session_id: optionalText,
    cwd: optionalText,
    originator: optionalText,
    forked_from_id: optionalText,
    source: z
      .union([
        z.string(),
        z.object({ subagent: z.object({ thread_spawn: z.object({ parent_thread_id: z.string().min(1) }) }) }),
      ])
      .nullish()
      .catch(null),
  }),
});

const PaseoConfig = z.object({ worktrees: z.object({ root: z.string().trim().min(1) }) });

/** What a transcript says about how its session was started. */
interface SessionHeader {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly parentId: string | null;
  /** `managed-sdk` came through an SDK: Paseo's when it ran in a folder Paseo manages. */
  readonly startedBy: LabelledSource | "managed-sdk" | null;
}

interface TranscriptKind {
  readonly dirs: readonly string[];
  readonly parse: (line: string) => SessionHeader | null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function claudeHeader(line: string): SessionHeader | null {
  if (!line.includes('"entrypoint"')) return null;
  const parsed = ClaudeLine.safeParse(parseJson(line));
  if (!parsed.success) return null;
  const { sessionId, entrypoint, cwd } = parsed.data;
  const named = new Map<string, LabelledSource>([
    ["cli", "cli"],
    ["t3-code", "t3-code"],
    ["claude-desktop", "desktop"],
  ]).get(entrypoint);
  return {
    sessionId,
    cwd: cwd ?? null,
    parentId: null,
    startedBy: named ?? (entrypoint.startsWith("sdk-") ? "managed-sdk" : null),
  };
}

function codexHeader(line: string): SessionHeader | null {
  const parsed = CodexLine.safeParse(parseJson(line));
  if (!parsed.success) return null;
  const { payload } = parsed.data;
  const sessionId = payload.id ?? payload.session_id;
  if (!sessionId) return null;
  const { source } = payload;
  const originator = payload.originator ?? "";
  return {
    sessionId,
    cwd: payload.cwd ?? null,
    // Sync: paseo-token-tally/server/usage/codex.ts parentThreadId — the same chain must reach the same agent.
    parentId:
      payload.forked_from_id ??
      (source && typeof source === "object" ? source.subagent.thread_spawn.parent_thread_id : null),
    startedBy:
      originator === "Codex Desktop"
        ? "desktop"
        : /t3/i.test(originator)
          ? "t3-code"
          : source === "cli" || source === "exec"
            ? "cli"
            : "managed-sdk",
  };
}

async function findHeader(path: string, parse: TranscriptKind["parse"]): Promise<SessionHeader | null> {
  const file = NodeFSSync.createReadStream(path);
  const input = path.endsWith(".zst") ? pipeline(file, NodeZlib.createZstdDecompress(), () => {}) : file;
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of input) {
    text += decoder.decode(chunk, { stream: true });
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n")) {
      const header = parse(text.slice(0, end));
      if (header) return header;
      text = text.slice(end + 1);
      // A Codex rollout names its session on the first line; later metas are copied from ancestors.
      if (parse === codexHeader) return null;
    }
  }
  return parse(text);
}

async function listTranscripts(dir: string, seen = new Set<string>()): Promise<string[]> {
  try {
    const real = await NodeFS.realpath(dir);
    if (seen.has(real)) return [];
    seen.add(real);
    const entries = await NodeFS.readdir(real, { withFileTypes: true });
    const found = await Promise.all(
      entries.map(async (entry) => {
        const path = NodePath.join(real, entry.name);
        if (entry.isDirectory()) return listTranscripts(path, seen);
        if (entry.isSymbolicLink() && (await NodeFS.stat(path)).isDirectory()) return listTranscripts(path, seen);
        return /\.jsonl(\.zst)?$/.test(entry.name) ? [path] : [];
      }),
    );
    return found.flat();
  } catch {
    return [];
  }
}

function isWithin(root: string, path: string): boolean {
  const relative = NodePath.relative(root, path);
  return relative === "" || (!/^\.\.([\\/]|$)/.test(relative) && !NodePath.isAbsolute(relative));
}

// Sync: paseo-token-tally/server/usage/wslPath.ts — a Windows host sees a WSL session's /mnt/<drive> folder there.
function hostPath(path: string): string {
  const mount = process.platform === "win32" ? /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(path) : null;
  return mount ? `${mount[1]!.toUpperCase()}:\\${(mount[2] ?? "").replaceAll("/", "\\")}` : path;
}

async function readText(path: string): Promise<string> {
  return NodeFS.readFile(path, "utf8").catch(() => "");
}

/**
 * The agent directory the usage service reads: the sessions Paseo knows, as the plugin saved them,
 * plus a `source:` entry for every other session whose origin the machine's files tell.
 */
export class SessionSources {
  readonly file: string;
  private readonly home: string;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly paseoHome: string;
  /** Headers never change once written; a file without one is read again when it grows. */
  private readonly headers = new Map<string, { readonly header: SessionHeader | null; readonly size: number }>();
  private written = "";
  /** Labels given before, for transcripts deleted since: the usage service still counts those. */
  private labelled: Map<string, SavedEntry[1]> | null = null;

  constructor(options: { readonly home: string; readonly environment: NodeJS.ProcessEnv; readonly dataDir: string }) {
    this.home = options.home;
    this.environment = options.environment;
    this.file = NodePath.join(options.dataDir, "session-directory.json");
    this.paseoHome = options.environment["PASEO_HOME"]?.trim() || NodePath.join(options.home, ".paseo");
  }

  async refresh(): Promise<void> {
    const saved = await this.readDirectory(agentDirectoryFile(pluginDataDir(this.environment, this.home)));
    this.labelled ??= new Map([...(await this.readDirectory(this.file))].filter(([, agent]) => isSourceAgent(agent.id)));
    const paseoSessions = this.readPaseoSessions();
    const headers = await this.readHeaders();
    const isManaged = await this.managedFolderTest();
    const roots = [...new Set([...saved.values()].map((agent) => agent.projectRoot))].filter(
      (root) => NodePath.relative(root, this.home) !== "" && NodeFSSync.existsSync(root),
    );

    const labelled = new Map([...this.labelled].filter(([id]) => !saved.has(id) && !headers.has(id)));
    const add = (sessionId: string, source: LabelledSource, cwd: string) => {
      const id = sourceAgentId(source);
      const projectRoot = this.projectRoot(cwd, roots);
      // A folder someone ran a command in must not become the project of the sessions below it.
      labelled.set(sessionId, { id, provider: source, cwd, projectRoot, sharesRoot: false });
    };
    for (const header of headers.values()) {
      if (saved.has(header.sessionId)) continue;
      const source = this.sourceOf(header, headers, saved, paseoSessions, isManaged);
      // Without a folder the session belongs to no project, which is what the home folder resolves to.
      if (source) add(header.sessionId, source, header.cwd ? hostPath(header.cwd) : this.home);
    }
    for (const [sessionId, cwd] of paseoSessions) {
      if (!saved.has(sessionId) && !headers.has(sessionId)) add(sessionId, "paseo", cwd);
    }
    this.labelled = labelled;
    await this.write(JSON.stringify({ version: 1, entries: [...saved, ...labelled] }));
  }

  /** Null when the session's own agent is already known, or nothing tells where it came from. */
  private sourceOf(
    header: SessionHeader,
    headers: ReadonlyMap<string, SessionHeader>,
    saved: ReadonlyMap<string, unknown>,
    paseoSessions: ReadonlyMap<string, string>,
    isManaged: (cwd: string) => boolean,
  ): LabelledSource | null {
    let origin = header;
    for (let hops = 0; hops < MAX_PARENT_HOPS; hops += 1) {
      if (paseoSessions.has(origin.sessionId)) return "paseo";
      if (origin.parentId === null) break;
      // An entry here would hide the parent's agent, which the usage service finds by itself.
      if (saved.has(origin.parentId)) return null;
      if (paseoSessions.has(origin.parentId)) return "paseo";
      const parent = headers.get(origin.parentId);
      if (!parent) break;
      origin = parent;
    }
    if (origin.startedBy !== "managed-sdk") return origin.startedBy;
    return origin.cwd && isManaged(hostPath(origin.cwd)) ? "paseo" : null;
  }

  /** Sync: paseo-token-tally/server/usage/attribution.ts findProject — a label must not move a session's project. */
  private projectRoot(cwd: string, roots: readonly string[]): string {
    return roots.filter((root) => isWithin(root, cwd)).sort((a, b) => b.length - a.length)[0] ?? cwd;
  }

  private async readDirectory(file: string): Promise<Map<string, SavedEntry[1]>> {
    const parsed = SavedDirectory.safeParse(parseJson(await readText(file)));
    return new Map(
      (parsed.data?.entries ?? []).flatMap((entry) => {
        const agent = SavedEntry.safeParse(entry).data;
        return agent ? [agent] : [];
      }),
    );
  }

  /** Every session Paseo ever ran, with its agent's folder; the saved directory only has current ones. */
  private readPaseoSessions(): Map<string, string> {
    const sessions = new Map<string, string>();
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(NodePath.join(this.paseoHome, "paseo.db"), { readOnly: true });
      const rows = db
        .prepare(
          `SELECT s.session_id, a.cwd FROM agent_provider_sessions s
           JOIN agents a ON a.id = s.agent_id WHERE s.is_session_id = 1`,
        )
        .all();
      for (const raw of rows) {
        const row = SessionRow.safeParse(raw).data;
        if (!row) continue;
        const handle = row.session_id.startsWith("plugin:")
          ? PluginHandle.safeParse(parseJson(row.session_id.slice("plugin:".length))).data
          : undefined;
        sessions.set(handle?.data.sessionId ?? row.session_id, row.cwd);
      }
    } catch {
      return new Map();
    } finally {
      db?.close();
    }
    return sessions;
  }

  private async managedFolderTest(): Promise<(cwd: string) => boolean> {
    const config = PaseoConfig.safeParse(parseJson(await readText(NodePath.join(this.paseoHome, "config.json"))));
    const root = config.data?.worktrees.root.replace(/^~(?=$|[\\/])/, () => this.home);
    const managed = [this.paseoHome, ...(root ? [NodePath.resolve(this.paseoHome, root)] : [])];
    return (cwd) => managed.some((dir) => isWithin(dir, cwd));
  }

  private async readHeaders(): Promise<Map<string, SessionHeader>> {
    const homes = await claudeHomes({ environment: this.environment, home: this.home });
    const kinds: TranscriptKind[] = [
      { dirs: homes.map((dir) => NodePath.join(dir, "projects")), parse: claudeHeader },
      { dirs: codexDirectories(this.environment, this.home), parse: codexHeader },
    ];
    const bySession = new Map<string, SessionHeader>();
    for (const { dirs, parse } of kinds) {
      const paths = [...new Set((await Promise.all(dirs.map((dir) => listTranscripts(dir)))).flat())];
      const queue = paths.values();
      const readQueued = async () => {
        for (const path of queue) await this.readHeader(path, parse);
      };
      await Promise.all(Array.from({ length: READ_CONCURRENCY }, readQueued));
      for (const path of paths) {
        const header = this.headers.get(path)?.header;
        if (header && !bySession.has(header.sessionId)) bySession.set(header.sessionId, header);
      }
    }
    return bySession;
  }

  private async readHeader(path: string, parse: TranscriptKind["parse"]): Promise<void> {
    const held = this.headers.get(path);
    if (held?.header) return;
    try {
      const { size } = await NodeFS.stat(path);
      if (held?.size === size) return;
      this.headers.set(path, { header: await findHeader(path, parse), size });
    } catch {
      // Moved or unreadable: the usage scan reports it, and the next refresh tries again.
    }
  }

  private async write(text: string): Promise<void> {
    if (text === this.written) return;
    const temporary = `${this.file}.${process.pid}.tmp`;
    await NodeFS.mkdir(NodePath.dirname(this.file), { recursive: true });
    await NodeFS.writeFile(temporary, text);
    await NodeFS.rename(temporary, this.file);
    this.written = text;
  }
}
