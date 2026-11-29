/// <reference types="node" />
// pi subagent sessions (@tintinweb/pi-subagents, pi-subagents-hub) as OpenCode child sessions: nested by parentID,
// linked from the parent's task card, announced and followed while they run.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, type ManagedSession } from "../src/sessions.js";
import { ocIdFor, piSessionDir, SessionStore } from "../src/session-store.js";
import type { OCToolPart } from "../src/types.js";

const CWD = "/w";
const PARENT = "01a2aaaa-0000-7000-8000-000000000001";
const CHILD = "01a2bbbb-0000-7000-8000-000000000002";
const FORK = "01a2cccc-0000-7000-8000-000000000003";
const AGENT_ID = "b99f656f-c26f-4e2";

type Ev = { type: string; properties: Record<string, unknown> };

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const header = (id: string, parentSession?: string) =>
  line({ type: "session", version: 3, id, timestamp: "2026-11-29T08:00:00.000Z", cwd: CWD, ...(parentSession ? { parentSession } : {}) });
const user = (id: string, parentId: string | null, text: string) =>
  line({ type: "message", id, parentId, timestamp: "2026-11-29T08:00:01.000Z", message: { role: "user", content: text, timestamp: 1 } });
const assistant = (id: string, parentId: string, text: string) =>
  line({ type: "message", id, parentId, timestamp: "2026-11-29T08:00:02.000Z",
    message: { role: "assistant", content: [{ type: "text", text }], provider: "fake", model: "fake", stopReason: "stop", timestamp: 2 } });

function setup(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "ocpi-children-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const dir = piSessionDir(CWD);
  mkdirSync(dir, { recursive: true });
  const parentPath = join(dir, `2026-11-29T08-00-00-000Z_${PARENT}.jsonl`);
  const childPath = join(dir, `2026-11-29T08-00-01-000Z_${CHILD}.jsonl`);
  const forkPath = join(dir, `2026-11-29T08-00-02-000Z_${FORK}.jsonl`);
  writeFileSync(parentPath, header(PARENT) + user("u1", null, "do the thing"));
  // a subagent's file: parentSession + the `<agent>#<8 hex>` name tintinweb and the hub give it
  writeFileSync(childPath, header(CHILD, parentPath)
    + line({ type: "session_info", id: "n1", parentId: null, timestamp: "2026-11-29T08:00:01.000Z", name: `looker#${AGENT_ID.slice(0, 8)}` })
    + user("c1", "n1", "go"));
  // a /fork: parentSession, but not a subagent
  writeFileSync(forkPath, header(FORK, parentPath) + user("f1", null, "do the thing"));
  const events: Ev[] = [];
  const manager = new SessionManager((_d, event) => { events.push(structuredClone(event) as Ev); }, new SessionStore(join(root, "state")));
  t.after(() => manager.disposeAll());
  return { manager, events, parentPath, childPath };
}

/** A live parent whose assistant message is running an Agent call. */
function liveParent(manager: SessionManager, parentPath: string): { live: ManagedSession; part: OCToolPart } {
  const live: ManagedSession = {
    info: { id: ocIdFor(PARENT), projectID: CWD, directory: CWD, title: "Parent", version: "test", time: { created: 1, updated: 1 } },
    pi: undefined, messages: [], status: { type: "busy" }, model: undefined, streaming: undefined,
    toolByCallId: new Map(), tree: { messageEntries: {} }, piSessionId: PARENT, piPath: parentPath,
    hasPendingInteraction: () => false, hasRunningChildren: () => false,
  };
  manager["sessions"].set(live.info.id, live);
  manager["onPiEvent"](live, { type: "message_start", message: { role: "assistant", content: [], timestamp: 1 } });
  const args = { subagent_type: "looker", description: "look", prompt: "go" };
  manager["onPiEvent"](live, { type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "Agent" } });
  manager["onPiEvent"](live, { type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { id: "call_1", name: "Agent", arguments: args } } });
  manager["onPiEvent"](live, { type: "tool_execution_start", toolCallId: "call_1", toolName: "Agent", args });
  const part = live.toolByCallId.get("call_1");
  assert.ok(part, "no tool part for the Agent call");
  return { live, part };
}

test("a session whose first user message is a plain string is listed, titled by it", (t) => {
  const { manager } = setup(t);
  // pi-subagents-hub writes its subagent's prompt as a string; the scan used to throw on it and skip the file
  assert.equal(manager.list(CWD).find((s) => s.id === ocIdFor(PARENT))?.title, "do the thing");
  // and its history keeps that user message (OpenChamber groups the replies under it: without it, an empty view)
  const first = manager.messages(ocIdFor(CHILD))[0];
  assert.equal(first?.info.role, "user");
  assert.equal(first?.parts[0]?.type === "text" && first.parts[0].text, "go");
});

test("a subagent's session is listed under its parent; a fork of the same session is not", (t) => {
  const { manager } = setup(t);
  const sessions = manager.list(CWD);
  assert.equal(sessions.find((s) => s.id === ocIdFor(CHILD))?.parentID, ocIdFor(PARENT));
  assert.equal(sessions.find((s) => s.id === ocIdFor(FORK))?.parentID, undefined);
  assert.equal(sessions.find((s) => s.id === ocIdFor(PARENT))?.parentID, undefined);
});

test("a running Agent card links its child session, which is busy until the call ends", (t) => {
  const { manager, events, childPath } = setup(t);
  const { live, part } = liveParent(manager, join(piSessionDir(CWD), `2026-11-29T08-00-00-000Z_${PARENT}.jsonl`));
  assert.equal(part.tool, "task");
  // When: the extension reports progress, with the child's session (openjail's patch).
  manager["onPiEvent"](live, { type: "tool_execution_update", toolCallId: "call_1",
    partialResult: { content: [{ type: "text", text: "1 tool uses..." }], details: { status: "running", childSessionId: CHILD, childSessionFile: childPath } } });
  // Then: the card points at the child, announced with its parent and a task title, and busy.
  const child = ocIdFor(CHILD);
  assert.equal(part.state.status === "running" && part.state.metadata?.sessionID, child);
  const created = events.find((e) => (e.type === "session.created" || e.type === "session.updated") && (e.properties.info as { id: string }).id === child);
  assert.equal((created?.properties.info as { parentID?: string }).parentID, live.info.id);
  assert.equal(manager.get(child)?.info.title, "look (@looker subagent)");
  assert.ok(events.some((e) => e.type === "session.status" && e.properties.sessionID === child && (e.properties.status as { type: string }).type === "busy"));
  // And: Stop on it aborts the run of the parent that hosts it.
  const commands: unknown[] = [];
  live.pi = { command: async (c: unknown) => { commands.push(c); return {}; } } as never;
  void manager.abort(child);
  assert.deepEqual(commands, [{ type: "abort" }]);
  live.pi = undefined;
  // And: setting its model does not revive it (that would put a second pi on the file).
  return manager.setModel(child, { providerID: "fake", modelID: "fake" }).then((model) => {
    assert.equal(manager.get(child)?.pi, undefined);
    assert.equal(model.modelID, "fake");
  }).then(() => continueRunning());
  function continueRunning() {
  // And: it cannot be prompted while its extension writes it.
  return assert.rejects(manager.prompt(child, "hi"), /still running/).then(() => {
    // When: the call ends.
    manager["onPiEvent"](live, { type: "tool_execution_end", toolCallId: "call_1", isError: false,
      result: { content: [{ type: "text", text: "done" }], details: { status: "completed", agentId: AGENT_ID, childSessionId: CHILD } } });
    // Then: the completed card keeps the link and the child is idle.
    assert.equal(part.state.status === "completed" && part.state.metadata?.sessionID, child);
    assert.ok(events.some((e) => e.type === "session.idle" && e.properties.sessionID === child));
  });
  }
});

test("a card read from history finds its child by the agent id when the details carry no session", (t) => {
  const { manager, parentPath } = setup(t);
  appendFileSync(parentPath,
    line({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-29T08:00:02.000Z",
      message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "Agent", arguments: { subagent_type: "looker", description: "look", prompt: "go" } }],
        provider: "fake", model: "fake", stopReason: "toolUse", timestamp: 2 } })
    + line({ type: "message", id: "r1", parentId: "a1", timestamp: "2026-11-29T08:00:03.000Z",
      message: { role: "toolResult", toolCallId: "call_1", toolName: "Agent", content: [{ type: "text", text: "seen" }],
        details: { status: "completed", agentId: AGENT_ID }, isError: false, timestamp: 3 } }));
  manager.list(CWD);
  const card = manager.messages(ocIdFor(PARENT)).flatMap((m) => m.parts).find((p) => p.type === "tool" && p.tool === "task");
  assert.ok(card && card.type === "tool" && card.state.status !== "pending");
  assert.equal(card.state.metadata?.sessionID, ocIdFor(CHILD));
});

test("a running child's view follows its file", async (t) => {
  const { manager, events, childPath } = setup(t);
  const { live } = liveParent(manager, join(piSessionDir(CWD), `2026-11-29T08-00-00-000Z_${PARENT}.jsonl`));
  manager["onPiEvent"](live, { type: "tool_execution_update", toolCallId: "call_1",
    partialResult: { content: [], details: { status: "running", childSessionId: CHILD, childSessionFile: childPath } } });
  const before = events.length;
  appendFileSync(childPath, assistant("c2", "c1", "LOOKING-NOW"));
  const deadline = Date.now() + 3000;
  const seen = () => events.slice(before).some((e) => e.type === "message.part.updated" &&
    JSON.stringify(e.properties.part).includes("LOOKING-NOW") && (e.properties.part as { sessionID: string }).sessionID === ocIdFor(CHILD));
  while (!seen() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(seen(), "the child's new message was not published");
  // a step whose tool has no result yet is not completed (OpenChamber would show its tool as interrupted)
  const toolStep = JSON.stringify({ type: "message", id: "c3", parentId: "c2", timestamp: "2026-11-29T08:00:03.000Z",
    message: { role: "assistant", content: [{ type: "toolCall", id: "call_9", name: "bash", arguments: { command: "sleep 20" } }],
      provider: "fake", model: "fake", stopReason: "toolUse", timestamp: 3 } }) + "\n";
  appendFileSync(childPath, toolStep);
  const until = Date.now() + 3000;
  while (!events.slice(before).some((e) => JSON.stringify(e).includes("sleep 20")) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  const running = manager.messages(ocIdFor(CHILD)).find((m) => m.parts.some((p) => p.type === "tool" && p.tool === "bash"));
  assert.ok(running, "the tool step was not read");
  assert.equal((running.info.time as { completed?: number }).completed, undefined);
  // and once the tool's result is in the file, the step shows it (completed)
  appendFileSync(childPath, JSON.stringify({ type: "message", id: "c4", parentId: "c3", timestamp: "2026-11-29T08:00:04.000Z",
    message: { role: "toolResult", toolCallId: "call_9", toolName: "bash", content: [{ type: "text", text: "SLEPT" }], isError: false, timestamp: 4 } }) + "\n");
  const done = () => manager.messages(ocIdFor(CHILD)).flatMap((m) => m.parts).find((p) => p.type === "tool" && p.tool === "bash");
  const end = Date.now() + 3000;
  while (done()?.state.status !== "completed" && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.equal(done()?.state.status, "completed");
});

test("a new subagent file is announced as soon as it appears, nested under its parent", async (t) => {
  const { manager, events } = setup(t);
  const parentPath = join(piSessionDir(CWD), `2026-11-29T08-00-00-000Z_${PARENT}.jsonl`);
  liveParent(manager, parentPath);
  const NEW = "01a2dddd-0000-7000-8000-000000000004";
  writeFileSync(join(piSessionDir(CWD), `2026-11-29T08-00-05-000Z_${NEW}.jsonl`), header(NEW, parentPath)
    + line({ type: "session_info", id: "n1", parentId: null, timestamp: "2026-11-29T08:00:05.000Z", name: "looker#0123abcd" }));
  const deadline = Date.now() + 3000;
  const created = () => events.find((e) => e.type === "session.created" && (e.properties.info as { id: string }).id === ocIdFor(NEW));
  while (!created() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal((created()?.properties.info as { parentID?: string } | undefined)?.parentID, ocIdFor(PARENT));
});

test("the v2 session.created event carries the parent (OpenChamber 2.7 nests the live session by it)", async () => {
  const { V2EventTranslator } = await import("../src/v2.js");
  const frames = new V2EventTranslator().translate(CWD, { type: "session.created", properties: { info: {
    id: "ses_child", parentID: "ses_parent", projectID: CWD, directory: CWD, title: "t", version: "test", time: { created: 1, updated: 1 },
  } } });
  assert.equal((frames[0] as unknown as { data: { parentID?: string } }).data.parentID, "ses_parent");
});

test("a followed subagent's prompt is published as an inbox item (OpenChamber 2.7 shows the user turn from it)", async (t) => {
  const { manager, events, childPath } = setup(t);
  const { live } = liveParent(manager, join(piSessionDir(CWD), `2026-11-29T08-00-00-000Z_${PARENT}.jsonl`));
  manager["onPiEvent"](live, { type: "tool_execution_update", toolCallId: "call_1",
    partialResult: { content: [], details: { status: "running", childSessionId: CHILD, childSessionFile: childPath } } });
  const inbox = events.find((e) => e.type === "session.inbox" && e.properties.sessionID === ocIdFor(CHILD));
  assert.equal(inbox?.properties.text, "go");
  // under the id the history serves, so a later fetch does not add a second copy
  assert.equal(inbox?.properties.messageID, manager.messages(ocIdFor(CHILD))[0]?.info.id);
  const { V2EventTranslator } = await import("../src/v2.js");
  const frames = new V2EventTranslator().translate(CWD, inbox as never);
  assert.deepEqual(frames.map((f) => f.type), ["session.inbox.enqueued", "session.inbox.delivered"]);
});

test("a session another process writes (the pi TUI) is followed live, busy until its turn ends, and not prompted meanwhile", async (t) => {
  const { manager, events, parentPath } = setup(t);
  manager.list(CWD); // OpenChamber lists the project: its session files are watched from now on
  const id = ocIdFor(PARENT);
  manager.messages(id); // the view is open
  const waitFor = async (what: string, ok: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok(), what);
  };
  // When: the TUI's pi writes a step whose tool is running.
  appendFileSync(parentPath, JSON.stringify({ type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-29T08:00:02.000Z",
    message: { role: "assistant", content: [{ type: "toolCall", id: "call_7", name: "bash", arguments: { command: "make" } }],
      provider: "fake", model: "fake", stopReason: "toolUse", timestamp: 2 } }) + "\n");
  // Then: the session is busy, its view gets the step, and a prompt from OpenChamber is refused.
  await waitFor("no busy status", () => events.some((e) => e.type === "session.status" && e.properties.sessionID === id && (e.properties.status as { type: string }).type === "busy"));
  await waitFor("the step was not published", () => events.some((e) => e.type === "message.part.updated" && JSON.stringify(e.properties.part).includes("make")));
  await assert.rejects(manager.prompt(id, "hi"), /still running/);
  // When: the tool's result and a final answer are written.
  appendFileSync(parentPath,
    JSON.stringify({ type: "message", id: "r1", parentId: "a1", timestamp: "2026-11-29T08:00:03.000Z",
      message: { role: "toolResult", toolCallId: "call_7", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 } }) + "\n"
    + JSON.stringify({ type: "message", id: "a2", parentId: "r1", timestamp: "2026-11-29T08:00:04.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "BUILT" }], provider: "fake", model: "fake", stopReason: "stop", timestamp: 4 } }) + "\n");
  // Then: it is idle again, with the answer in its view.
  await waitFor("not idle after the turn ended", () => events.some((e) => e.type === "session.idle" && e.properties.sessionID === id));
  assert.ok(manager.messages(id).some((m) => m.parts.some((p) => p.type === "text" && p.text === "BUILT")));
});

test("a session the pi TUI starts in a listed project is announced as it appears, busy", async (t) => {
  const { manager, events } = setup(t);
  manager.list(CWD);
  const NEW = "01a2ffff-0000-7000-8000-000000000006";
  writeFileSync(join(piSessionDir(CWD), `2026-11-29T09-00-00-000Z_${NEW}.jsonl`), header(NEW) + user("u1", null, "fresh task"));
  const deadline = Date.now() + 3000;
  const created = () => events.find((e) => e.type === "session.created" && (e.properties.info as { id: string }).id === ocIdFor(NEW));
  while (!created() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal((created()?.properties.info as { parentID?: string; title: string } | undefined)?.title, "fresh task");
  assert.equal((created()?.properties.info as { parentID?: string }).parentID, undefined);
  assert.ok(events.some((e) => e.type === "session.status" && e.properties.sessionID === ocIdFor(NEW) && (e.properties.status as { type: string }).type === "busy"));
});

test("a session reopened elsewhere stays busy while its reply has not started, even with its view closed", async (t) => {
  const { manager, events, parentPath } = setup(t);
  manager.list(CWD);
  const id = ocIdFor(PARENT);
  const status = () => events.filter((e) => e.type === "session.status" && e.properties.sessionID === id).map((e) => (e.properties.status as { type: string }).type).at(-1);
  const waitFor = async (what: string, ok: () => boolean) => {
    const deadline = Date.now() + 3000;
    while (!ok() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok(), what);
  };
  // When: the TUI's pi answers, then gets a new prompt (a resumed agent) and is still loading its reply.
  appendFileSync(parentPath, assistant("a1", "u1", "first answer"));
  await waitFor("an ended turn did not settle at once", () => status() === "idle");
  appendFileSync(parentPath, user("u2", "a1", "You are RESUMING"));
  // Then: busy, and not idle after a pause with nothing written (OpenChamber would report that no reply started).
  await waitFor("no busy status", () => status() === "busy");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(status(), "busy");
  // When: the reply is written.
  appendFileSync(parentPath, assistant("a2", "u2", "carrying on"));
  await waitFor("not idle after the reply ended its turn", () => status() === "idle");
});
