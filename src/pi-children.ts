/**
 * pi subagent sessions (@tintinweb/pi-subagents, pi-subagents-hub) as OpenCode child sessions.
 *
 * These extensions run a subagent in-process and persist it as an ordinary pi session file next to its parent's,
 * with the parent's file as the header's `parentSession` and a `<agent>#<8 hex>` session name. The connector adopts
 * such files like any other session; this module gives them their parent (`parentID`, so OpenChamber nests them),
 * links the parent's task card to them (`metadata.sessionID`), announces them as they appear, and follows a running
 * one's file so its view updates live. OmO's background tasks keep their own bridge (subagents.ts).
 */
import { readdirSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ocIdFor, piSessionDir, piSessionIdOfFile, scanSessionFile, type ScannedSession } from "./session-store.js";
import { piChildRef, type PiChildRef } from "./tool-map.js";
import type { OCEvent, OCMessageWithParts, OCSession, OCSessionStatus, OCToolPart } from "./types.js";

/** What this module needs from the session manager. */
export interface PiChildHost {
  sessions: Map<string, PiChildSession>;
  adopt(sc: ScannedSession): PiChildSession;
  /** Re-read a dormant session's file into its message cache. */
  refreshMessages(s: PiChildSession): OCMessageWithParts[];
  emit(directory: string, event: OCEvent): void;
}

/** The slice of a managed session used here. */
export interface PiChildSession {
  info: OCSession;
  pi: unknown;
  messages: OCMessageWithParts[] | undefined;
  status: OCSessionStatus;
  piPath?: string;
  restored?: { piSessionId: string; piPath: string };
}

const DEBOUNCE_MS = 150;

function pathOf(s: PiChildSession): string | undefined {
  return s.piPath ?? s.restored?.piPath;
}

export class PiChildren {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();
  /** Child session id -> the task cards (one per running call) that keep it busy. */
  private readonly running = new Map<string, Set<string>>();

  constructor(private readonly host: PiChildHost) {}

  /** OpenChamber id of the session stored in `piPath`: a known session's, else the id its header names. */
  ocIdForPath(piPath: string): string | undefined {
    for (const s of this.host.sessions.values()) if (pathOf(s) === piPath) return s.info.id;
    const piId = piSessionIdOfFile(piPath);
    return piId !== undefined ? ocIdFor(piId) : undefined;
  }

  /** parentID for a scanned file, when it is a subagent's. */
  parentOf(sc: ScannedSession): string | undefined {
    return sc.subagent !== undefined ? this.ocIdForPath(sc.subagent.parentPiPath) : undefined;
  }

  /** True while a parent's card for this child is running: prompting it would race the subagent's own writes. */
  isRunning(sessionId: string): boolean {
    return (this.running.get(sessionId)?.size ?? 0) > 0;
  }

  /** A subagent tool call started in `parent`: watch its session directory for the child's file. */
  callStarted(parent: PiChildSession): void {
    this.watchDirectory(piSessionDir(parent.info.directory));
  }

  /**
   * Point a task card at its child session, adopting (and announcing) the child when it is new. `ended` is false
   * while the call runs (the child is then busy and followed live), true once it has a result.
   */
  link(parent: PiChildSession, part: OCToolPart, details: unknown, ended: boolean): void {
    if (part.state.status === "pending") return;
    const ref = piChildRef(details) ?? (part.state.metadata?.piChild as PiChildRef | undefined);
    if (ref === undefined) return;
    part.state.metadata = { ...part.state.metadata, piChild: ref };
    const child = this.resolve(parent, ref, part.state.input);
    if (child === undefined) return;
    part.state.metadata.sessionID = child.info.id;
    const key = `${parent.info.id}|${part.callID}`;
    const cards = this.running.get(child.info.id) ?? new Set<string>();
    const wasBusy = cards.size > 0;
    if (ended) cards.delete(key); else cards.add(key);
    if (cards.size > 0) this.running.set(child.info.id, cards); else this.running.delete(child.info.id);
    const busy = cards.size > 0;
    const path = pathOf(child);
    if (busy && path !== undefined) this.watchDirectory(dirname(path));
    if (busy !== wasBusy || ended) this.refresh(child);
    if (busy !== wasBusy) this.setStatus(child, busy);
  }

  /** Link task cards read back from a parent's history (no live state). */
  linkHistory(parent: PiChildSession, messages: OCMessageWithParts[]): void {
    for (const message of messages) for (const part of message.parts) {
      if (part.type !== "tool" || part.tool !== "task" || part.state.status === "pending") continue;
      const ref = part.state.metadata?.piChild as PiChildRef | undefined;
      if (ref === undefined || typeof part.state.metadata?.sessionID === "string") continue;
      const child = this.resolve(parent, ref, part.state.input);
      if (child !== undefined) part.state.metadata = { ...part.state.metadata, sessionID: child.info.id };
    }
  }

  dispose(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  private resolve(parent: PiChildSession, ref: PiChildRef, input: Record<string, unknown>): PiChildSession | undefined {
    if (ref.sessionId !== undefined) {
      const known = this.host.sessions.get(ocIdFor(ref.sessionId));
      if (known !== undefined) return this.adoptAsChild(known, parent, input);
    }
    const parentPath = pathOf(parent);
    const dir = ref.sessionFile !== undefined ? dirname(ref.sessionFile) : piSessionDir(parent.info.directory);
    const candidates: string[] = [];
    if (ref.sessionFile !== undefined) candidates.push(ref.sessionFile);
    let names: string[] = [];
    try { names = readdirSync(dir).filter((name) => name.endsWith(".jsonl")); } catch { /* not written yet */ }
    if (ref.sessionId !== undefined) candidates.push(...names.filter((name) => name.endsWith(`_${ref.sessionId}.jsonl`)).map((name) => join(dir, name)));
    if (ref.agentId !== undefined && parentPath !== undefined) candidates.push(...names.map((name) => join(dir, name)));
    const tag = ref.agentId?.slice(0, 8);
    for (const path of candidates) {
      const sc = scanSessionFile(path);
      if (sc === undefined) continue;
      if (ref.sessionId !== undefined ? sc.piSessionId !== ref.sessionId
        : sc.subagent?.tag !== tag || sc.subagent?.parentPiPath !== parentPath) continue;
      const known = this.host.sessions.get(ocIdFor(sc.piSessionId));
      return this.adoptAsChild(known ?? this.adoptNew(sc), parent, input);
    }
    return undefined;
  }

  private adoptNew(sc: ScannedSession): PiChildSession {
    const child = this.host.adopt(sc);
    this.host.emit(child.info.directory, { type: "session.created", properties: { info: child.info } });
    return child;
  }

  /** The parent is the card's session (the header may be missing it on a resumed or forked child). */
  private adoptAsChild(child: PiChildSession, parent: PiChildSession, input: Record<string, unknown>): PiChildSession {
    let changed = false;
    if (child.info.parentID !== parent.info.id) { child.info.parentID = parent.info.id; changed = true; }
    // opencode titles a task's session "<description> (@<agent> subagent)"; pi's file only has the prompt
    const description = typeof input.description === "string" ? input.description : undefined;
    const agent = typeof input.subagent_type === "string" ? input.subagent_type : undefined;
    const title = description !== undefined ? `${description}${agent !== undefined ? ` (@${agent} subagent)` : ""}` : undefined;
    if (title !== undefined && child.info.title !== title) { child.info.title = title; changed = true; }
    if (changed) this.host.emit(child.info.directory, { type: "session.updated", properties: { info: child.info } });
    return child;
  }

  private watchDirectory(dir: string): void {
    if (this.watchers.has(dir)) return;
    let watcher: FSWatcher;
    try {
      watcher = watch(dir, { persistent: false }, (_event, name) => this.changed(dir, name === null ? undefined : name.toString()));
    } catch {
      return; // not created yet: the next call or update retries
    }
    watcher.on("error", () => { watcher.close(); this.watchers.delete(dir); });
    this.watchers.set(dir, watcher);
  }

  private changed(dir: string, name: string | undefined): void {
    const key = name !== undefined ? join(dir, name) : dir;
    if (this.pending.has(key)) return;
    this.pending.set(key, setTimeout(() => {
      this.pending.delete(key);
      if (name !== undefined && name.endsWith(".jsonl")) this.fileChanged(join(dir, name));
    }, DEBOUNCE_MS));
  }

  /** A session file changed: announce a new subagent child, refresh a followed one. */
  private fileChanged(path: string): void {
    const known = [...this.host.sessions.values()].find((s) => pathOf(s) === path);
    if (known !== undefined) {
      if (known.pi === undefined && known.messages !== undefined) this.refresh(known);
      return;
    }
    const sc = scanSessionFile(path);
    if (sc?.subagent === undefined || this.host.sessions.has(ocIdFor(sc.piSessionId))) return;
    if (this.parentOf(sc) === undefined) return;
    this.adoptNew(sc);
  }

  /** Re-read a dormant child's file and publish what changed. */
  private refresh(child: PiChildSession): void {
    if (child.pi !== undefined || basename(pathOf(child) ?? "") === "") return;
    const before = new Map((child.messages ?? []).map((message) => [message.info.id, JSON.stringify(message)]));
    const messages = this.host.refreshMessages(child);
    // A file read marks every assistant message completed, and OpenChamber shows a running tool of a completed
    // message as "Interrupted" (and keeps it so). While the subagent runs, its last step's tools have no result yet.
    if (this.isRunning(child.info.id)) {
      for (const message of messages) {
        if (message.info.role !== "assistant") continue;
        if (message.parts.some((part) => part.type === "tool" && (part.state.status === "running" || part.state.status === "pending"))) {
          delete (message.info.time as { completed?: number }).completed;
        }
      }
    }
    for (const message of messages) {
      if (before.get(message.info.id) === JSON.stringify(message)) continue;
      if (message.info.role === "user") {
        // OpenChamber 2.7 shows a user turn only from an inbox item (its own prompts come with one); a subagent's
        // prompt reaches no prompt request, so it is published as one, under the id its history fetch will use
        const text = message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
        this.host.emit(child.info.directory, { type: "session.inbox", properties: { sessionID: child.info.id, messageID: message.info.id, text } });
      }
      this.host.emit(child.info.directory, { type: "message.updated", properties: { info: message.info } });
      for (const part of message.parts) this.host.emit(child.info.directory, { type: "message.part.updated", properties: { part } });
    }
  }

  private setStatus(child: PiChildSession, busy: boolean): void {
    child.status = { type: busy ? "busy" : "idle" };
    const dir = child.info.directory;
    this.host.emit(dir, { type: "session.status", properties: { sessionID: child.info.id, status: child.status } });
    if (!busy) this.host.emit(dir, { type: "session.idle", properties: { sessionID: child.info.id } });
  }
}
