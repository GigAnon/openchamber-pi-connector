/**
 * Durable session registry + pi session-file discovery.
 *
 * pi already persists every session as JSONL under
 * `~/.pi/agent/sessions/--<cwd with / \ : replaced by ->--/<ts>_<id>.jsonl`,
 * so the adapter never needs its own transcript store — only:
 *
 *   1. a scan of that directory to rebuild the sidebar after a restart, and
 *   2. a small registry JSON for adapter-owned metadata that pi does not
 *      keep (titles, conversation cursors and child-task metadata).
 *
 * OpenChamber session ids for restored sessions are derived deterministically
 * (`ses_` + md5 of the pi session id) so the same pi session always maps to
 * the same OpenChamber id, even if the registry file is lost.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { piAgentDir } from "./agent-dir.js";
import type { SessionTreeState } from "./session-tree.js";
import type { ChildTask } from "./subagents.js";

/** pi's session directory for a given cwd (see pi docs/session-format.md). */
export function piSessionDir(cwd: string): string {
  const sanitized = cwd.replace(/^[/\\]+/, "").replace(/[\\/:\u0000]/g, "-");
  return join(piSessionsRoot(), `--${sanitized}--`);
}

/** An OpenCode session id a client may choose (OpenChamber 2.x sends one with session.create). */
export const CLIENT_SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;

/** Deterministic OpenChamber session id for a pi session id. */
export function ocIdFor(piSessionId: string): string {
  // a session created for a client-chosen id (OpenChamber 2.x) is a pi session with that very id
  if (CLIENT_SESSION_ID.test(piSessionId)) return piSessionId;
  return `ses_${createHash("md5").update(piSessionId).digest("hex")}`;
}

/** One *.jsonl discovered on disk, not (yet) backed by a live pi process. */
export interface ScannedSession {
  piSessionId: string;
  piPath: string;
  directory: string;
  title: string;
  created: number;
  updated: number;
  /**
   * A pi subagent's session (@tintinweb/pi-subagents, pi-subagents-hub): the parent's file from the header's
   * `parentSession`, and the agent-id prefix from the `<name>#<8 hex>` session name these extensions give it.
   * Only set when the file looks like one: `/fork` also writes `parentSession`, and a fork is not a child.
   */
  subagent?: { parentPiPath: string; tag: string | undefined };
}

/** Adapter-owned metadata that pi's files do not carry. */
export interface SessionRegistryEntry {
  /** Created by this connector, rather than discovered from another OmO client. */
  connectorOwned?: true;
  tree?: SessionTreeState;
  parentID?: string | undefined;
  task?: ChildTask;
  piSessionId: string;
  piPath: string;
  directory: string;
  title?: string;
  /** Archive timestamp (absent/0 = live) — OpenChamber's archive toggle. */
  archived?: number;
  /**
   * Last model pi was known to run. pi's JSONL header does not carry it, so
   * without this a dormant session would advertise no model at all until it is
   * revived — and the UI picker would fall back to its own default.
   */
  model?: { providerID: string; modelID: string };
  created: number;
  updated: number;
}

export class SessionPersistenceError extends Error {
  constructor(file: string, cause: unknown) {
    super(`Failed to persist session registry ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "SessionPersistenceError";
  }
}

/** Read at most this many leading bytes when sniffing headers/titles. */
const SNIFF_BYTES = 256 * 1024;
const TITLE_MAX_LINES = 200;

function readHead(path: string, bytes = SNIFF_BYTES): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(bytes, Math.max(statSync(path).size, 1)));
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

interface SessionHeader {
  type?: string;
  id?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  parentSession?: unknown;
}

const SUBAGENT_NAME = /#([0-9a-f]{8})$/;

/**
 * The subagent marker, if any: a header `parentSession` plus a session name ending in `#<8 hex>` or an
 * `active_agent` entry (openjail's pi-subagents-hub patch writes one) among the first entries.
 */
function subagentOf(head: string, header: SessionHeader): ScannedSession["subagent"] {
  if (typeof header.parentSession !== "string" || header.parentSession === "") return undefined;
  let tag: string | undefined;
  let marked = false;
  for (const line of head.split("\n").slice(1, 40)) {
    if (line.length === 0) continue;
    let entry: { type?: string; name?: unknown; customType?: unknown };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry.type === "session_info" && typeof entry.name === "string") {
      const match = SUBAGENT_NAME.exec(entry.name);
      if (match) { tag = match[1]; marked = true; }
    }
    if (entry.type === "custom" && entry.customType === "active_agent") marked = true;
    if (entry.type === "message") break;
  }
  return marked ? { parentPiPath: header.parentSession, tag } : undefined;
}

/** First user text within the head of the file — used as the sidebar title. */
function titleFromHead(head: string, piSessionId: string): string {
  const lines = head.split("\n").slice(0, TITLE_MAX_LINES);
  for (const line of lines) {
    if (line.length === 0) continue;
    let entry: { type?: string; message?: { role?: string; content?: string | Array<{ type?: string; text?: string }> } };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue; // partial trailing line or corrupt entry — keep scanning
    }
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    // pi's user content is a string or a block list (pi-subagents-hub writes its subagents' prompt as a string)
    const content = entry.message.content;
    const text = (typeof content === "string" ? content : Array.isArray(content) ? content
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n") : "")
      .trim();
    if (text !== "") return text.slice(0, 60);
  }
  return `pi session ${piSessionId.slice(0, 8)}`;
}

function parseSessionHeader(head: string): SessionHeader | undefined {
  const firstLine = head.split("\n", 1)[0] ?? "";
  let header: SessionHeader;
  try {
    header = JSON.parse(firstLine) as SessionHeader;
  } catch {
    return undefined; // not a session file we can trust
  }
  if (header.type !== "session") return undefined;
  if (typeof header.id !== "string" || header.id === "") return undefined;
  return header;
}

function buildScanned(piPath: string, directory: string, head: string, header: SessionHeader): ScannedSession {
  const piSessionId = header.id as string;
  const created = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
  let updated = created;
  try {
    updated = statSync(piPath).mtimeMs;
  } catch {
    /* fall back to created */
  }
  const subagent = subagentOf(head, header);
  return {
    piSessionId,
    piPath,
    directory,
    title: titleFromHead(head, piSessionId),
    created: Number.isNaN(created) ? Math.floor(updated) : created,
    updated: Math.floor(updated),
    ...(subagent !== undefined ? { subagent } : {}),
  };
}

/** One session file, its cwd from the header (undefined when it is not a pi session file). */
export function scanSessionFile(piPath: string): ScannedSession | undefined {
  try { return scanOneAnyDirectory(piPath); } catch { return undefined; }
}

/** Read at most this many trailing bytes to find a session file's last message. */
const TAIL_BYTES = 256 * 1024;

/**
 * Whether a session file's last message ends a turn: an assistant answer with no tool call (a stop, an abort or an
 * error). False while a turn is open (a user message, a tool call, a tool result) or when no message is found.
 */
export function fileTurnEnded(piPath: string): boolean {
  let tail: string;
  try {
    const fd = openSync(piPath, "r");
    try {
      const size = statSync(piPath).size;
      const length = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(length);
      const read = readSync(fd, buf, 0, length, size - length);
      tail = buf.subarray(0, read).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const lines = tail.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry: { type?: string; message?: { role?: string; stopReason?: string; content?: unknown } };
    try { entry = JSON.parse(lines[i] ?? ""); } catch { continue; } // empty, or cut by the tail's start
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant") return false;
    const calls = Array.isArray(message.content) && message.content.some((part: { type?: string }) => part?.type === "toolCall");
    return message.stopReason !== "toolUse" && !calls;
  }
  return false;
}

/** The pi session id a session file's header names. */
export function piSessionIdOfFile(piPath: string): string | undefined {
  try {
    const header = parseSessionHeader(readHead(piPath, 4096));
    return typeof header?.id === "string" ? header.id : undefined;
  } catch {
    return undefined;
  }
}

function scanOne(piPath: string, directory: string): ScannedSession | undefined {
  const head = readHead(piPath);
  const header = parseSessionHeader(head);
  if (header === undefined) return undefined;
  // The directory-name sanitization is lossy; the header cwd is authoritative.
  if (typeof header.cwd === "string" && header.cwd !== directory) return undefined;
  return buildScanned(piPath, directory, head, header);
}

/** Like scanOne, but the true cwd comes from the file header (global enumeration). */
function scanOneAnyDirectory(piPath: string): ScannedSession | undefined {
  const head = readHead(piPath);
  const header = parseSessionHeader(head);
  if (header === undefined) return undefined;
  if (typeof header.cwd !== "string" || header.cwd === "") return undefined;
  return buildScanned(piPath, header.cwd, head, header);
}

/** Root of pi's session storage: one subdirectory per cwd. */
function piSessionsRoot(): string {
  return join(piAgentDir(), "sessions");
}

/**
 * Newest mtime across the sessions root and its per-cwd subdirectories. Cache
 * key for {@link scanAllPiSessions}: a new session file bumps its own cwd
 * subdirectory, not the root, so the root alone is not enough.
 */
export function piSessionsRootMtime(): number | undefined {
  const root = piSessionsRoot();
  let newest: number;
  try {
    newest = statSync(root).mtimeMs;
  } catch {
    return undefined; // no sessions recorded yet
  }
  try {
    for (const name of readdirSync(root)) {
      try {
        newest = Math.max(newest, statSync(join(root, name)).mtimeMs);
      } catch {
        /* entry vanished mid-scan — keep the previous max */
      }
    }
  } catch {
    /* unreadable root listing — the root mtime still gives us a cache key */
  }
  return newest;
}

/**
 * Every restorable pi session on disk, regardless of directory. Used for the
 * global (directory-less) session list. A file is only trusted when its
 * header carries an authoritative `cwd`, since the directory-name
 * sanitization is lossy and cannot be reversed.
 */
export function scanAllPiSessions(): ScannedSession[] {
  const root = piSessionsRoot();
  if (!existsSync(root)) return [];
  const out: ScannedSession[] = [];
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return [];
  }
  for (const dirName of dirs) {
    let names: string[];
    try {
      names = readdirSync(join(root, dirName));
    } catch {
      continue; // not a directory we can read
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      try {
        const scanned = scanOneAnyDirectory(join(root, dirName, name));
        if (scanned !== undefined) out.push(scanned);
      } catch {
        /* unreadable file — skip it, never take the server down */
      }
    }
  }
  out.sort((a, b) => b.updated - a.updated);
  return out;
}

/** All restorable pi sessions recorded for `directory`. Corrupt files are skipped. */
export function scanPiSessions(directory: string): ScannedSession[] {
  const dir = piSessionDir(directory);
  if (!existsSync(dir)) return [];
  const out: ScannedSession[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    try {
      const scanned = scanOne(join(dir, name), directory);
      if (scanned !== undefined) out.push(scanned);
    } catch {
      /* unreadable file — skip it, never take the server down */
    }
  }
  out.sort((a, b) => b.updated - a.updated);
  return out;
}

/**
 * Persistent oc-session-id → metadata registry (title overrides, known pi
 * paths). Atomic writes, lazy load, corrupt file degrades to an empty map.
 */
export class SessionStore {
  readonly stateDir: string;
  private readonly file: string;
  private entries: Map<string, SessionRegistryEntry> | undefined;

  constructor(stateDir?: string) {
    const dir = stateDir ?? process.env.OCPI_STATE_DIR ?? join(homedir(), ".config", "openchamber-pi-connector");
    this.stateDir = dir;
    this.file = join(dir, "sessions.json");
  }

  private load(): Map<string, SessionRegistryEntry> {
    if (this.entries !== undefined) return this.entries;
    this.entries = new Map();
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, SessionRegistryEntry>;
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v.piPath === "string" && typeof v.piSessionId === "string") {
          // A hand-edited or partially written registry must not be able to
          // poison the model a dormant session advertises.
          if (v.model !== undefined && (typeof v.model.providerID !== "string" || typeof v.model.modelID !== "string")) {
            delete v.model;
          }
          this.entries.set(k, v);
        }
      }
    } catch {
      /* missing or corrupt — start empty */
    }
    return this.entries;
  }

  private persist(entries: Map<string, SessionRegistryEntry>): void {
    const obj = Object.fromEntries(entries);
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(obj, null, 2));
      renameSync(tmp, this.file);
    } catch (error) {
      throw new SessionPersistenceError(this.file, error);
    }
    this.entries = entries;
  }

  get(ocSessionId: string): SessionRegistryEntry | undefined {
    return this.load().get(ocSessionId);
  }

  childIds(): string[] {
    return [...this.load()].filter(([, entry]) => entry.task !== undefined && entry.parentID !== undefined).map(([id]) => id);
  }

  set(ocSessionId: string, entry: SessionRegistryEntry): void {
    const entries = new Map(this.load());
    entries.set(ocSessionId, entry);
    this.persist(entries);
  }

  /** Merge a partial update (e.g. title override, updated timestamp). */
  update(ocSessionId: string, patch: Partial<SessionRegistryEntry>): void {
    const map = this.load();
    const prev = map.get(ocSessionId);
    if (prev === undefined) return;
    this.set(ocSessionId, { ...prev, ...patch });
  }

  remove(ocSessionId: string): void {
    const entries = new Map(this.load());
    if (entries.delete(ocSessionId)) this.persist(entries);
  }

  /** Every directory the registry knows about — used to resolve bare session ids. */
  directories(): string[] {
    return [...new Set([...this.load().values()].map((e) => e.directory))];
  }
}
