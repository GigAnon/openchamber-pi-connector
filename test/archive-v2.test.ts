// OpenChamber 2.7 archives through opencode 2.2's PATCH /api/session/:id { archived }: the state must reach the
// connector's store and survive a restart (it used to be read from v1's time.archived only, and was lost).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterServer } from "../src/server.js";
import { ocIdFor, piSessionDir } from "../src/session-store.js";

test("archive and unarchive through the v2 PATCH survive a restart", { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocpi-archive-"));
  const prior = { state: process.env.OCPI_STATE_DIR, agent: process.env.PI_CODING_AGENT_DIR };
  process.env.OCPI_STATE_DIR = join(dir, "state");
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  const cwd = join(dir, "w");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(piSessionDir(cwd), { recursive: true });
  const piId = "01a2eeee-0000-7000-8000-000000000005";
  writeFileSync(join(piSessionDir(cwd), `2026-11-29T08-00-00-000Z_${piId}.jsonl`),
    JSON.stringify({ type: "session", version: 3, id: piId, timestamp: "2026-11-29T08:00:00.000Z", cwd }) + "\n"
    + JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-11-29T08:00:01.000Z", message: { role: "user", content: "hello", timestamp: 1 } }) + "\n");
  const id = ocIdFor(piId);
  let server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: cwd });
  t.after(async () => {
    await server.stop();
    if (prior.state === undefined) delete process.env.OCPI_STATE_DIR; else process.env.OCPI_STATE_DIR = prior.state;
    if (prior.agent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior.agent;
    rmSync(dir, { recursive: true, force: true });
  });
  const listed = async () => {
    const body = await (await fetch(`${server.url}/api/session?directory=${encodeURIComponent(cwd)}`)).json() as { data: Array<{ id: string; time: { archived?: number } }> };
    return body.data.find((s) => s.id === id);
  };
  const restart = async () => {
    await server.stop();
    server = new AdapterServer({ host: "127.0.0.1", port: 0, defaultDirectory: cwd });
    await server.start();
  };
  await server.start();
  assert.ok(await listed(), "the session is not listed");
  const patch = (body: unknown) => fetch(`${server.url}/api/session/${id}`, { method: "PATCH", headers: { "x-opencode-directory": cwd }, body: JSON.stringify(body) });
  assert.equal((await patch({ archived: 1_790_000_000_000 })).status, 204);
  await restart();
  assert.equal((await listed())?.time.archived, 1_790_000_000_000);
  assert.equal((await patch({ archived: null })).status, 204);
  await restart();
  assert.equal((await listed())?.time.archived, undefined);
});
