import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./bridge.mjs", import.meta.url));
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-test-"));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function client(role, ...args) {
    const child = spawn(process.execPath, [entry, role, ...args], { env });
    t.after(() => child.stdin.end());
    const input = createInterface({ input: child.stdout });
    const waiting = new Map();
    let id = 0;
    input.on("line", line => {
      const response = JSON.parse(line);
      waiting.get(response.id)(response);
      waiting.delete(response.id);
    });
    function rpc(method, params) {
      return new Promise(resolve => {
        waiting.set(++id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    }
    const call = async (name, args) => {
      const { result } = await rpc("tools/call", { name, arguments: args });
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return { rpc, send: args => call("bridge_send", args), read: args => call("bridge_read", args) };
  }
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [entry, ...args], { env, encoding: "utf8" }));
  return { client, cli, dir };
}

test("MCP negotiation and two-way messaging across clients", { timeout: 8000 }, async t => {
  const { client } = setup(t);
  const a = client("codex"), b = client("claude");
  assert.equal((await a.rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "alter-bridge");
  assert.equal((await b.rpc("tools/list")).result.tools.length, 2);
  const room = "frappe-perf";
  const pending = b.read({ room, waitSeconds: 3 });
  await a.send({ room, text: "Discuss ✓\nline two" });
  assert.equal((await pending).messages[0].text, "Discuss ✓\nline two");
  assert.deepEqual((await a.read({ room })).messages, []);
  assert.deepEqual((await b.read({ room, after: 1 })).messages, []);
  assert.deepEqual((await b.read({ room: "other" })).messages, []);
  await b.send({ room, text: "Done" });
  assert.equal((await a.read({ room })).messages[0].text, "Done");
});

test("bound rooms, input limits and empty waits", { timeout: 8000 }, async t => {
  const { client } = setup(t);
  const a = client("codex", "room");
  const b = client("claude", "room");
  await assert.rejects(a.send({ room: "other", text: "wrong" }));
  await assert.rejects(a.send({ text: " " }));
  await assert.rejects(a.send({ text: "x".repeat(8001) }));
  await assert.rejects(a.read({ waitSeconds: 26 }));
  await assert.rejects(a.read({ after: -1 }));
  await assert.rejects(client("codex").read({ room: "../wrong" }));
  assert.deepEqual((await b.read({ waitSeconds: 1 })).messages, []);
  await a.send({ text: "hello" });
  assert.equal((await b.read({})).messages[0].text, "hello");
});

test("concurrent sends, paging, restarts, CLI and expiry", { timeout: 8000 }, async t => {
  const { client, cli, dir } = setup(t);
  const room = "case1";
  const a = client("codex"), b = client("codex");
  const sent = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? a : b).send({ room, text: String(i) })));
  assert.equal(new Set(sent.map(x => x.seq)).size, 8);
  const batch = cli("claude", room, "read");
  assert.equal(batch.nextAfter, 4);
  assert.equal(cli("claude", room, "read", "4").nextAfter, 8);
  cli("claude", room, "send", "ack");
  assert.equal((await a.read({ room })).messages[0].text, "ack");
  utimesSync(join(dir, ".alter-bridge", "case1.claude.1.json"), 1, 1);
  assert.deepEqual(cli("codex", room, "read").messages, []);
});
