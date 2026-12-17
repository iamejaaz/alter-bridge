import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { enqueue, openInbox } from "./inbox.mjs";

test("active chat collects its own notice once, without queueing or exposing peer text", async t => {
  const home = mkdtempSync(join(tmpdir(), "bridge-hook-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, ".alter-bridge");
  mkdirSync(root);
  const thread = "00000000-0000-4000-8000-000000000001";
  const hook = (extra = {}) => execFileSync(process.execPath, [fileURLToPath(new URL("./hook.mjs", import.meta.url))], {
    env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: "utf8",
    input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: thread, tool_response: "private", ...extra })
  });
  assert.equal(hook(), "");
  const item = { room: "private", after: 0 };
  const pending = enqueue(root, thread, "sender", item, () => assert.fail("unexpected queue"));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(hook({ agent_id: "child" }), "");
  assert.equal(hook({ session_id: thread.slice(0, -1) + "2" }), "");
  const notice = JSON.parse(hook()).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(notice, /private/);
  assert.equal(hook(), "");
  assert.deepEqual(await openInbox(root, notice.match(/inbox ([a-f0-9]{16})/)[1]), [item]);
  assert.match(await pending, /opened/);
  assert.equal(hook(), "");
});

test("direct polling cancels stale notices and another chat stays independent", async t => {
  const root = mkdtempSync(join(tmpdir(), "bridge-poll-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { signalInbox } = await import("./inbox.mjs");
  const id = "00000000-0000-4000-8000-000000000001";
  await signalInbox(root, id);
  const item = { receipt: "room.claude.1.read" };
  const pending = enqueue(root, id, "sender", item, () => assert.fail("stale queue"));
  await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(join(root, item.receipt), "");
  assert.equal(await signalInbox(root, id), undefined);
  assert.match(await pending, /opened|read/);
  assert.equal(await enqueue(root, id.slice(0,-1)+"2", "sender", {}, () => "queued"), "queued");
});

test("Desktop listener isolates the current thread and skips earlier notices", async t => {
  const { listenInbox, pendingInboxes, signalInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-listen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  const other = id.slice(0, -1) + "2";
  const post = (target, sender) => enqueue(root, target, sender, { room: "private" }, async () => "stored");
  await post(id, "old");
  const next = listenInbox(root, id, 3000);
  await post(other, "other");
  await post(id, "new");
  const notice = await next;
  assert.match(notice.ref, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(notice).includes("private"), false);
  assert.equal((await pendingInboxes(root, id)).length, 2);
  assert.notEqual(await signalInbox(root, id), notice.ref);
  assert.equal(await signalInbox(root, id), undefined);
  assert.ok(await signalInbox(root, other));
  assert.deepEqual(await openInbox(root, notice.ref), [{ room: "private" }]);
});

test("Desktop listener notices grouped updates and expires without changing hook status", async t => {
  const { listenInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-group-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  const post = () => enqueue(root, id, "same", { room: "private" }, async () => "stored");
  await post();
  const next = listenInbox(root, id, 3000);
  await post();
  const { pendingInboxes } = await import("./inbox.mjs");
  const fresh = await next;
  assert.equal((await openInbox(root, fresh.ref)).length, 1);
  const earlier = await pendingInboxes(root, id);
  assert.equal(earlier.length, 1);
  assert.notEqual(earlier[0].ref, fresh.ref);
  assert.equal((await openInbox(root, earlier[0].ref)).length, 1);
  assert.equal(await listenInbox(root, id, 30), undefined);
  await assert.rejects(listenInbox(root, "", 100));
  await assert.rejects(listenInbox(root, id, Infinity));
});

test("catch-up recovers missed signals for this thread only and stops after reading", async t => {
  const { listenInbox, signalInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-recover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  await enqueue(root, id, "sender", { room: "private" }, async () => "stored");
  assert.equal(await listenInbox(root, id.slice(0,-1)+"2", 50, true), undefined);
  const ref = await signalInbox(root, id);
  assert.equal(await listenInbox(root, id, 50, true), undefined);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 31000);
  assert.deepEqual(await listenInbox(root, id, 1000, true), { ref });
  assert.equal(await listenInbox(root, id, 50, true), undefined);
  await openInbox(root, ref);
  t.mock.method(Date, "now", () => now() + 65000);
  assert.equal(await listenInbox(root, id, 50, true), undefined);
});

test("catch-up picks up a message sent before the listener started", async t => {
  const { listenInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-catchup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  await enqueue(root, id, "sender", { room: "private" }, async () => "stored");
  const notice = await listenInbox(root, id, 1000, true);
  assert.match(notice.ref, /^[a-f0-9]{16}$/);
  assert.deepEqual(await openInbox(root, notice.ref), [{ room: "private" }]);
});

test("one bounded watcher signals consecutive notices once without consuming them", async t => {
  const { watchInbox, pendingInboxes } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-watch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const id = "00000000-0000-4000-8000-000000000001";
  const post = target => enqueue(root, target, "source", {}, async () => "stored");
  const refs = [];
  await post(id);
  let signal;
  const ready = new Promise(resolve => { signal = resolve; });
  const watcher = watchInbox(root, id, 1000, n => { refs.push(n.ref); signal(); });
  await Promise.race([ready, watcher]);
  await post(id.slice(0,-1)+"2");
  await post(id);
  await watcher;
  assert.equal(new Set(refs).size, 2);
  assert.equal(refs.length, 2);
  assert.deepEqual(new Set(refs), new Set((await pendingInboxes(root,id)).map(n=>n.ref)));
});

test("an interrupted grouped read leaves only the unread message available for pickup", async t => {
  const { namedUpdates, pendingInboxes, listenInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-interrupted-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thread = "00000000-0000-4000-8000-000000000001";
  const sender = "Example", room = "00000000-0000-4000-8000-000000000002", at = Date.now() - 3600000;
  writeFileSync(join(root, room + ".route.json"), JSON.stringify({ origin: "codex", chat: sender, replyTo: thread, at }));
  for (const after of [0, 1]) {
    const prefix = room + ".claude." + (after + 1);
    writeFileSync(join(root, prefix + ".json"), "{}");
    await enqueue(root, thread, JSON.stringify(["claude", sender]),
      { room, after, reply: true, receipt: prefix + ".read" }, async () => "stored");
  }
  const [{ ref }] = await pendingInboxes(root, thread);
  assert.equal((await openInbox(root, ref)).length, 2);
  writeFileSync(join(root, room + ".claude.1.read"), "");
  assert.deepEqual(await pendingInboxes(root, thread), []);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 31000);
  assert.deepEqual((await namedUpdates(root, thread, sender, at)).map(x => x.after), [1]);
  assert.deepEqual((await pendingInboxes(root, thread)).map(x => x.ref), [ref]);
  assert.deepEqual(await listenInbox(root, thread, 1000, true), { ref });
  writeFileSync(join(root, room + ".claude.2.read"), "");
  assert.deepEqual(await pendingInboxes(root, thread), []);
  assert.deepEqual(await namedUpdates(root, thread, sender, at), []);
});

test("a busy chat gets one recovery signal when a grouped read stops halfway", async t => {
  const { signalInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-busy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thread = "00000000-0000-4000-8000-000000000001";
  for (const after of [0, 1]) {
    const prefix = "example.claude." + (after + 1);
    writeFileSync(join(root, prefix + ".json"), "{}");
    await enqueue(root, thread, "sender", { room: "example", after, receipt: prefix + ".read" }, async () => "stored");
  }
  const ref = await signalInbox(root, thread);
  await openInbox(root, ref);
  writeFileSync(join(root, "example.claude.1.read"), "");
  assert.equal(await signalInbox(root, thread), undefined);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  now += 31000;
  assert.equal(await signalInbox(root, thread.slice(0, -1) + "2"), undefined);
  assert.equal(await signalInbox(root, thread), ref);
  now += 31000;
  assert.equal(await signalInbox(root, thread), undefined);
  await openInbox(root, ref);
  writeFileSync(join(root, "example.claude.2.read"), "");
  now += 31000;
  assert.equal(await signalInbox(root, thread), undefined);
});

test("an active listener claims a live notice before the sender tries a second delivery", async t => {
  const { watchInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thread = "00000000-0000-4000-8000-000000000001";
  const refs = [];
  const running = watchInbox(root, thread, 1200, n => refs.push(n.ref));
  await new Promise(resolve => setTimeout(resolve, 60));
  let attempts = 0;
  const result = await enqueue(root, thread, "sender", {room: "one"}, () => { attempts++; return "pending"; });
  await running;
  assert.equal(attempts, 0);
  assert.match(result, /listener/);
  assert.equal(refs.length, 1);
  await enqueue(root, thread, "sender", {room: "two"}, () => { attempts++; return "pending"; });
  assert.equal(attempts, 1);
});

test("an unavailable filesystem watcher still picks up new messages while the turn runs", async t => {
  const { listenInbox } = await import("./inbox.mjs");
  const root = mkdtempSync(join(tmpdir(), "bridge-no-watch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thread = "00000000-0000-4000-8000-000000000001";
  const listener = listenInbox(root, thread, 2500, true, new Set(), () => {
    throw Object.assign(new Error("file watcher unavailable"), { code: "EMFILE" });
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  await enqueue(root, thread, "sender", {room: "example"}, () => "stored");
  assert.match((await listener).ref, /^[a-f0-9]{16}$/);
});

test("read-only listener finds pending and new messages for this chat without claiming them", async t => {
  const { watchInbox, pendingInboxes } = await import("./inbox.mjs");
  const { chmodSync, readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "bridge-read-only-"));
  t.after(() => { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); });
  const thread = "00000000-0000-4000-8000-000000000001";
  const put = (id, target) => writeFileSync(join(root, id + ".inbox.json"),
    JSON.stringify({ id, key: JSON.stringify([target, "sender"]), at: Date.now(), items: [{ room: "one" }] }));
  const first = "1111111111111111", second = "2222222222222222";
  put(first, thread);
  put("3333333333333333", thread.slice(0,-1) + "2");
  chmodSync(root, 0o500);
  const refs = [];
  await watchInbox(root, thread, 1500, n => {
    refs.push(n.ref);
    if (n.ref === first) {
      chmodSync(root, 0o700);
      put(second, thread);
      chmodSync(root, 0o500);
    }
  });
  assert.deepEqual(refs, [first, second]);
  assert.deepEqual((await pendingInboxes(root, thread)).map(n => n.ref).sort(), refs);
  assert.equal(JSON.parse(readFileSync(join(root, first + ".inbox.json"))).signalled, undefined);
});

test("pending and watch start in a read-only inbox with expired files", async t => {
  const { chmodSync, existsSync, utimesSync } = await import("node:fs");
  const home = mkdtempSync(join(tmpdir(), "bridge-expired-"));
  const root = join(home, ".alter-bridge");
  mkdirSync(root);
  t.after(() => { chmodSync(root, 0o700); rmSync(home, {recursive: true, force: true}); });
  const stale = join(root, "example.route.json");
  writeFileSync(stale, "{}");
  utimesSync(stale, 1, 1);
  const thread = "00000000-0000-4000-8000-000000000001";
  const id = "aaaaaaaaaaaaaaaa";
  writeFileSync(join(root, id + ".inbox.json"), JSON.stringify({
    id, at: Date.now(), key: JSON.stringify([thread, "sender"]), items: [{room:"one"}]
  }));
  chmodSync(root, 0o500);
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL("./bridge.mjs", import.meta.url)), "codex", ...args],
    { env: {...process.env, HOME: home, USERPROFILE: home, CODEX_THREAD_ID: thread}, encoding:"utf8" }));
  assert.equal(run("--pending").notices[0].ref, id);
  assert.equal(run("--watch", "1").notice.ref, id);
  assert.ok(existsSync(stale));
});
