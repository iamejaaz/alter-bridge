import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { createInterface } from "node:readline";
import { readdirSync, existsSync, copyFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./bridge.mjs", import.meta.url));
const reviewId = "00000000-1234-4000-a111-000000000011";
const designId = "00000000-1234-4000-a111-000000000012";
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-test-"));
  writeFileSync(join(dir, "session_index.jsonl"), [[reviewId,"Review"], [designId,"Design"]].map(([id,thread_name]) => JSON.stringify({id,thread_name})).join("\n"));
  const env = { ...process.env, CODEX_HOME: dir, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "", HOME: dir, USERPROFILE: dir };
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
    return { rpc, call, send: args => call("bridge_send", args), read: args => call("bridge_read", args) };
  }
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [entry, ...args], { env, encoding: "utf8" }));
  return { client, cli, dir, env };
}

test("MCP negotiation and two-way messaging across clients", { timeout: 8000 }, async t => {
  const { client } = setup(t);
  const a = client("codex"), b = client("claude");
  assert.equal((await a.rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "alter-bridge");
  assert.equal((await b.rpc("tools/list")).result.tools.length, 3);
  const room = "test-room";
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
  assert.equal((await b.rpc("tools/list")).result.tools.length, 2);
  await assert.rejects(b.call("bridge_contact", { chat: "Example", text: "hello" }), /bound room/);
  await assert.rejects(client("codex").call("bridge_contact", { chat: " ", text: "hello" }), /exact chat/);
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
  cli("claude", room, "send", "Expired");
  utimesSync(join(dir, ".alter-bridge", "case1.claude.2.json"), 1, 1);
  assert.deepEqual(cli("codex", room, "read").messages, []);
});

import { notify, selectClaude, codexIdle } from "./notify.mjs";

test("Claude requires one exact active title before invoking the sender", async () => {
  const sessions = [{ name: "Search Plan" }, { name: "Search Plan 2" }, {}];
  assert.equal(selectClaude(sessions, " search  PLAN "), "Search Plan");
  assert.throws(() => selectClaude(sessions, "Search"), /No live/);
  const long = [{name:"Review the monthly report"}];
  assert.equal(selectClaude([{name:"Monthly reporting plan"}], "Monthly reporting"), "Monthly reporting plan");
  assert.throws(() => selectClaude([...long, {name:"Review the monthly budget"}], "Review the monthly"), /More than one/);
  let calls = 0;
  await assert.rejects(notify("codex", "Search Plan", "test", async () => {
    calls++;
    return { stdout: JSON.stringify([...sessions, { name: "search plan" }]) };
  }), /More than one/);
  assert.equal(calls, 1);
});

test("Claude notification requires a matching tool call and receipt", async () => {
  const send = (wrongTarget, error) => notify("codex", "Plan", "test", async (name, args) => {
    assert.equal(name, "claude");
    if (args[0] === "agents") return { stdout: '[{"name":"Plan"}]' };
    const input = JSON.parse(args.at(-1).split("\n").at(-1));
    assert.equal(input.to, "Plan");
    assert.match(input.message, /room test/);
    if (wrongTarget) input.to = "Different";
    return { stdout: [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "SendMessage", input }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: error }] } },
    ].map(e => JSON.stringify(e)).join("\n") };
  });
  assert.equal(await send(false, false), "notified");
  assert.equal(await send(true, false), "notification unconfirmed");
  assert.equal(await send(false, true), "notification unconfirmed");
});

test("Codex notices never invoke the queue or send a user message", async () => {
  let calls = 0;
  const invoke = async () => { calls++; };
  assert.match(await notify("claude", "00000000-0000-4000-8000-000000000001", "test", invoke), /pending/);
  assert.match(await notify("claude", "Unknown title", "test", invoke), /no unique/);
  assert.equal(calls, 0);
});

test("named contacts create separate reply paths without passing question text to the notifier", t => {
  const { cli, dir, env } = setup(t);
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  writeFileSync(join(dir, "notify.mjs"), `
    export const resolveClaude = name => ({name}); export async function notify(...args) {
      if (args.length !== 7 || args[6] !== "claude" || args[0] !== "codex" || args[1] !== "Filter plan") throw Error("unexpected arguments");
      return "notified";
    }`);
  const ask = text => JSON.parse(execFileSync(process.execPath,
    [path, "codex", "--contact", "Filter plan", text], { env, encoding: "utf8" }));
  const first = ask("First question");
  const second = ask("Second question");
  assert.equal(first.status, "notified");
  assert.notEqual(first.room, second.room);
  assert.equal(cli("claude", first.room, "read").messages[0].text, "First question");
  cli("claude", first.room, "send", "Response");
  assert.equal(cli("codex", first.room, "read").messages[0].text, "Response");
  assert.deepEqual(cli("codex", second.room, "read").messages, []);
});

for (const origin of ["codex", "claude"]) {
  test(origin + " follow-ups and late replies notify the correct chat across restarts", t => {
    const { dir, env } = setup(t);
    const peer = origin === "codex" ? "claude" : "codex";
    const path = join(dir, "bridge.mjs");
    copyFileSync(entry, path);
    copyFileSync(new URL("./inbox.mjs", import.meta.url), join(dir, "inbox.mjs"));
    writeFileSync(join(dir, "notify.mjs"), `
      import { openInbox } from "./inbox.mjs";
      export const resolveClaude = name => ({name}); export async function notify(role, title, room, invoke, after, reply) {
        if (role === "claude") {
          const [item] = await openInbox(process.env.HOME + "/.alter-bridge", room);
          ({ room, after, reply } = item);
        }
        if (after === 2) throw Error("Delivery uncertain");
        return [role, title, room, after, reply];
      }`);
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [path, ...args], { env }));
    const { room, status } = run(origin, "--contact", "Review", "--reply-to", "Design", "First");
    assert.deepEqual(status, [origin, origin === "claude" ? reviewId : "Review", room, 0, false]);
    assert.equal(run(origin, room, "read").lastSent.readConfirmed, false);
    run(peer, room, "read");
    const pending = run(origin, room, "read");
    assert.equal(pending.lastSent.readConfirmed, true);
    assert.match(pending.status, /availability unknown/);
    const route = join(dir, ".alter-bridge", room + ".route.json");
    writeFileSync(route, JSON.stringify({ ...JSON.parse(readFileSync(route, "utf8")), at: Date.now() - 120000 }));
    assert.deepEqual(run(peer, room, "send", "Reply").status, [peer, "Design", room, 0, true]);
    assert.deepEqual(run(origin, room, "send", "More").status, [origin, origin === "claude" ? reviewId : "Review", room, 1, false]);
    assert.equal(run(peer, room, "read", "1").messages[0].text, "More");
    assert.deepEqual(run(peer, room, "send", "Done").status, [peer, "Design", room, 1, true]);
    const failed = run(origin, room, "send", "Last");
    assert.equal(failed.stored, true);
    assert.equal(failed.status, "unconfirmed");
    assert.equal(run(peer, room, "read", "2").messages.length, 1);
    utimesSync(join(dir, ".alter-bridge", room + ".route.json"), 1, 1);
    const expired = run(origin, room, "send", "After expiry");
    assert.equal(expired.stored, false);
    assert.match(expired.next, /bridge_contact/);
    assert.deepEqual(run(peer, room, "read", String(failed.seq)).messages, []);
  });
}

test("expired named routes reject sends before storage and leave paired rooms alone", async t => {
  const { dir, client } = setup(t);
  const room = designId;
  const sender = client("claude");
  await sender.read({ room });
  const root = join(dir, ".alter-bridge");
  writeFileSync(join(root, room + ".route.json"), JSON.stringify({
    origin: "claude", chat: reviewId, at: Date.now() - 86400001
  }));
  const expired = await sender.send({ room, text: "Never deliver", waitForReply: true });
  assert.equal(expired.stored, false);
  assert.equal(expired.notified, false);
  assert.equal(existsSync(join(root, room + ".claude.1.json")), false);
  const paired = await client("claude", room).send({ text: "Paired" });
  assert.equal(paired.status, "bound room");
  assert.equal(paired.seq, 1);
});

test("a waiting reader suppresses the reply alert without swallowing later replies", async t => {
  const { dir, client, cli, env } = setup(t);
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  writeFileSync(join(dir, "notify.mjs"), 'export const resolveClaude = name => ({name}); export async function notify() { throw Error("Unexpected alert"); }');
  const room = "delivery";
  const reader = client("claude");
  const waiting = reader.read({ room, waitSeconds: 5 });
  cli("claude", room, "send", "Question");
  writeFileSync(join(dir, ".alter-bridge", room + ".route.json"),
    JSON.stringify({ origin: "claude", at: Date.now(), replyTo: "Review", chat: "Plan" }));
  const result = JSON.parse(execFileSync(process.execPath, [path, "codex", room, "send", "First"], { env }));
  assert.equal(result.status, "already read");
  assert.equal(result.notified, false);
  assert.equal((await waiting).messages[0].text, "First");
  await client("codex", room).send({ text: "Second" });
  assert.deepEqual(cli("claude", room, "read", "0", "0", "--notice").messages, []);
  assert.equal((await reader.read({ room, notice: true, after: 1 })).messages[0].text, "Second");
  assert.equal((await reader.read({ room })).messages.length, 0);
});

test("busy Codex chats receive one compact notice per sender and destination", async t => {
  const { dir, cli, client } = setup(t);
  const { enqueue } = await import("./inbox.mjs");
  const root = join(dir, ".alter-bridge");
  const refs = [];
  const add = (room, source, chat, reply = false) => {
    cli("claude", room, "send", room);
    return enqueue(root, chat, source, { room, after: 0, reply }, async ref => {
      refs.push(ref);
      return "queued";
    });
  };
  await add("one", "A", "B");
  await add("two", "A", "B", true);
  await add("three", "C", "B");
  await add("four", "A", "D");
  assert.equal(refs.length, 3);
  const codex = client("codex");
  await assert.rejects(client("codex", "one").call("bridge_inbox", { ref: refs[0] }));
  await assert.rejects(codex.call("bridge_inbox", { ref: "../bad" }));
  const batch = await codex.call("bridge_inbox", { ref: refs[0] });
  assert.deepEqual(batch.messages.map(m => [m.text, m.kind]), [["one", "request"], ["two", "reply"]]);
  assert.deepEqual(cli("codex", "--inbox", refs[0]).messages, []);
  await add("five", "A", "B");
  assert.equal(refs.length, 4);
  assert.equal(cli("codex", "--inbox", refs[3]).messages[0].text, "five");
});

test("title and ID share one wake-up even during concurrent delivery", async t => {
  const { dir } = setup(t);
  const { enqueue, openInbox, destination } = await import("./inbox.mjs");
  const id = "00000000-1234-4000-a111-000000000001";
  const other = "00000000-1234-4000-a111-000000000002";
  const index = (...rows) => writeFileSync(join(dir, "session_index.jsonl"),
    rows.map(([id, thread_name]) => JSON.stringify({ id, thread_name })).join("\n"));
  index([id, "Old"], [id, "Plan"], [other, "Review"]);
  assert.equal(destination("Old", dir), "Old");
  assert.equal(destination("Plan", dir), id);
  const refs = [];
  const deliver = async ref => {
    refs.push(ref);
    await new Promise(resolve => setTimeout(resolve, 150));
    return "queued";
  };
  await Promise.all([enqueue(dir, destination("Plan", dir), "Reviewer", { room: "one" }, deliver),
    enqueue(dir, id, "Reviewer", { room: "two" }, deliver)]);
  assert.equal(refs.length, 1);
  assert.equal((await openInbox(dir, refs[0])).length, 2);
  index([id, "Plan"], [other, "Plan"]);
  assert.equal(destination("Plan", dir), "Plan");
});

test("a failed wake-up does not strand the next request", async t => {
  const { dir } = setup(t);
  const { enqueue } = await import("./inbox.mjs");
  await assert.rejects(enqueue(dir, "Plan", "Reviewer", {}, async () => { throw Error("failed"); }));
  assert.equal(await enqueue(dir, "Plan", "Reviewer", {}, async () => "queued"), "queued");
});

test("Codex checks the first reply between polls without a stale queued notice", async t => {
  const { dir, cli, env } = setup(t);
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  copyFileSync(new URL("./inbox.mjs", import.meta.url), join(dir, "inbox.mjs"));
  writeFileSync(join(dir, "notify.mjs"), 'export const resolveClaude = name => ({name}); export async function notify() { return "queued"; }');
  const ask = execFileSync(process.execPath, [path, "codex", "--contact", "Review", "--reply-to", "Design", "First"], { env });
  const { room } = JSON.parse(ask);
  const route = join(dir, ".alter-bridge", room + ".route.json");
  writeFileSync(route, JSON.stringify({ ...JSON.parse(readFileSync(route, "utf8")), at: Date.now() - 35000 }));
  const sending = promisify(execFile)(process.execPath, [path, "claude", room, "send", "Review ready"], { env });
  await sleep(14000);
  assert.equal(cli("codex", room, "read").messages[0].text, "Review ready");
  const result = JSON.parse((await sending).stdout);
  assert.equal(result.status, "already read");
  assert.equal(result.notified, false);
  const followUp = execFileSync(process.execPath, [path, "claude", room, "send", "Another note"], { env, timeout: 9000 });
  assert.equal(JSON.parse(followUp).status, "queued");
});

test("a surviving read receipt cannot mark a new message as read", t => {
  const { dir, cli } = setup(t);
  const room = "receipt-case";
  cli("claude", room, "send", "Old");
  cli("codex", room, "read");
  assert.equal(existsSync(join(dir, ".alter-bridge", room + ".claude.1.json")), true);
  assert.deepEqual(cli("codex", room, "read").messages, []);
  assert.equal(cli("claude", room, "send", "New").seq, 2);
  assert.deepEqual(cli("claude", room, "read").lastSent, { seq: 2, readConfirmed: false });
  assert.equal(cli("codex", room, "read", "1").messages[0].text, "New");
  assert.equal(existsSync(join(dir, ".alter-bridge", room + ".claude.1.json")), false);
  assert.equal(cli("claude", room, "read").lastSent.readConfirmed, true);
});

for (const provider of ["codex", "claude"]) {
  test(provider + " chats exchange requests, replies and follow-ups without reading their own messages", t => {
    const { dir, env } = setup(t);
    const path = join(dir, "bridge.mjs");
    copyFileSync(entry, path);
    copyFileSync(new URL("./inbox.mjs", import.meta.url), join(dir, "inbox.mjs"));
    writeFileSync(join(dir, "notify.mjs"), `
      export const resolveClaude = name => ({name}); export async function notify(sender, title, ref, invoke, after, reply, target) {
        return { sender, title, ref, after, reply, target };
      }`);
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [path, ...args], { env, stdio: "pipe" }));
    const receive = ({ status }, title, text, kind) => {
      assert.equal(status.sender, provider);
      assert.equal(status.target, provider);
      assert.equal(status.title, provider === "codex" && kind === "request" ? reviewId : title);
      const { ref, after, reply } = status;
      if (provider === "codex") {
        const { messages } = run(provider, "--inbox", ref);
        assert.deepEqual(messages.map(m => [m.text, m.kind]), [[text, kind]]);
        assert.deepEqual(run(provider, "--inbox", ref).messages, []);
        return messages[0].room;
      }
      assert.equal(reply, kind === "reply");
      const { messages } = run(provider, ref, "read", after, "0", "--notice");
      assert.deepEqual(messages.map(m => m.text), [text]);
      return ref;
    };
    const ask = (chat, target) => run(provider, "--contact", chat, "--provider", target, "--reply-to", "Design", "Question");
    assert.throws(() => ask("Design", provider));
    assert.throws(() => ask("Review", "unknown"));
    const first = ask("Review", provider);
    const sender = first.room;
    assert.deepEqual(run(provider, sender, "read").messages, []);
    assert.throws(() => run(provider === "codex" ? "claude" : "codex", sender, "read"));
    const recipient = receive(first, "Review", "Question", "request");
    assert.notEqual(sender, recipient);
    assert.equal(run(provider, sender, "read").lastSent.readConfirmed, true);
    for (const room of [sender, recipient]) {
      const file = join(dir, ".alter-bridge", room + ".route.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), at: Date.now() - 120000 }));
    }
    const reply = run(provider, recipient, "send", "Response");
    assert.deepEqual(run(provider, recipient, "read", "1").messages, []);
    assert.equal(receive(reply, "Design", "Response", "reply"), sender);
    const next = run(provider, sender, "send", "Follow-up");
    assert.equal(next.seq, 2);
    assert.equal(receive(next, "Review", "Follow-up", "request"), recipient);
  });
}

test("a concurrent notice and poll deliver once and keep the body until a later read passes it", async t => {
  const { dir, cli, client } = setup(t);
  const room = "consume";
  const prefix = join(dir, ".alter-bridge", room + ".codex.1");
  cli("codex", room, "send", "Only once");
  const reads = await Promise.all([false, true].map(notice => client("claude").read({ room, notice })));
  assert.deepEqual(reads.flatMap(result => result.messages.map(message => message.text)), ["Only once"]);
  assert.equal(readFileSync(prefix + ".read").length, 0);
  assert.deepEqual(cli("claude", room, "read").messages, []);
  assert.deepEqual(cli("claude", room, "read", "0", "0", "--again").messages.map(m => m.text), ["Only once"]);
  assert.deepEqual(cli("claude", room, "read", "0", "0", "--notice", "--again").messages.map(m => m.text), ["Only once"]);
  assert.equal(cli("codex", room, "send", "Next").seq, 2);
  assert.equal(cli("claude", room, "read", "1").messages[0].text, "Next");
  assert.equal(existsSync(prefix + ".json"), false);
  assert.deepEqual(cli("claude", room, "read", "0", "0", "--again").messages.map(m => m.text), ["Next"]);
});

test("Claude late alerts resolve the original session and reject ambiguous or missing chats", t => {
  const { dir, env } = setup(t);
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  copyFileSync(new URL("./inbox.mjs", import.meta.url), join(dir, "inbox.mjs"));
  writeFileSync(join(dir, "notify.mjs"), "export const resolveClaude = name => ({name}); export async function notify(role, target) { return target; }");
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [path, ...args],
    { env: { ...env, CLAUDE_CODE_SESSION_ID: sessionId } }));
  const request = run("claude", "--contact", "Design", "Review");
  assert.equal(request.replyAlerts, true);
  assert.deepEqual(run("codex", request.room, "send", "Done").status, { sessionId });
  const peer = { sessionId, name: "Plan" };
  assert.equal(selectClaude([peer], { sessionId }), "Plan");
  assert.throws(() => selectClaude([{ name: "Plan" }], { sessionId }), /unique/);
  assert.throws(() => selectClaude([peer, { name: "plan" }], { sessionId }), /More than one/);
  assert.throws(() => selectClaude([peer, peer], { sessionId }), /unique/);
});

test("a silent Codex inbox is visible only to its own thread until read", async t => {
  const { env, dir, cli } = setup(t);
  const id = "00000000-0000-4000-8000-000000000001";
  const request = cli("claude", "--contact", id, "Private question");
  assert.match(request.status, /pending/);
  const pending = thread => JSON.parse(execFileSync(process.execPath, [entry, "codex", "--pending"],
    { env: { ...env, CODEX_THREAD_ID: thread } })).notices;
  assert.deepEqual(pending(id.slice(0,-1)+"2"), []);
  const list = pending(id);
  assert.equal(list.length, 1);
  assert.doesNotMatch(JSON.stringify(list), /Private question/);
  assert.equal(cli("codex", "--inbox", list[0].ref).messages[0].text, "Private question");
  assert.deepEqual(pending(id), []);
});

test("direct follow-up collects a delayed reply during notification and skips older updates", async t => {
  const { dir, env, cli } = setup(t);
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  writeFileSync(join(dir, "notify.mjs"), 'export const resolveClaude = name => ({name}); export async function notify() { await new Promise(r=>setTimeout(r, 500)); return "notified"; }');
  const room = "direct-chat";
  cli("claude", room, "send", "older");
  writeFileSync(join(dir, ".alter-bridge", room + ".route.json"), JSON.stringify({ origin:"codex", chat:"Review", at:Date.now() }));
  const ask = promisify(execFile)(process.execPath, [path, "codex", room, "ask", "Question"], { env });
  assert.equal(cli("claude", room, "read", "0", "3").messages[0].text, "Question");
  cli("claude", room, "send", "Answer");
  const result = JSON.parse((await ask).stdout);
  assert.deepEqual(result.response.messages.map(m => m.text), ["Answer"]);
  assert.deepEqual(cli("codex", room, "read").messages.map(m=>m.text), ["older"]);
});

test("pending Codex delivery explains approval only when required", async () => {
  const { pendingStatus } = await import("./notify.mjs");
  assert.match(pendingStatus("review"), /one-time approval/);
  assert.match(pendingStatus("trusted"), /waiting for a tool/);
  assert.match(pendingStatus("disabled"), /pickup is off/);
  assert.match(pendingStatus("unknown"), /could not be verified/);
  for (const status of ["trusted", "disabled", "unknown"]) {
    assert.doesNotMatch(pendingStatus(status), /approval|delivered/);
  }
});

test("idle check selects only fresh named Claude requests without reading grouped messages", async t => {
  const { env, cli } = setup(t);
  const id = "00000000-0000-4000-8000-000000000001";
  const contact = sender => cli("claude", "--contact", id, "--reply-to", sender, "private");
  const old = contact("Design");
  await sleep(10);
  const since = Date.now();
  const fresh = contact("Design");
  contact("Other");
  const check = thread => JSON.parse(execFileSync(process.execPath,
    [entry, "codex", "--requests", "Design", String(since)], { env: { ...env, CODEX_THREAD_ID: thread } })).requests;
  assert.deepEqual(check(id.slice(0, -1) + "2"), []);
  const result = check(id);
  assert.deepEqual(result.map(r => r.room), [fresh.room]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(check(id), result);
  assert.equal(cli("codex", fresh.room, "read", "0", "0", "--notice").messages.length, 1);
  assert.deepEqual(check(id), []);
  assert.equal(cli("codex", old.room, "read", "0", "0", "--notice").messages.length, 1);
});

test("a shared Codex connector keeps each tool call in its own thread", async t => {
  const { client, dir } = setup(t);
  const { rpc } = client("codex");
  const { enqueue } = await import("./inbox.mjs");
  const root = join(dir, ".alter-bridge");
  const a = "00000000-0000-4000-8000-000000000001";
  const b = a.slice(0, -1) + "2";
  const pending = _meta => rpc("tools/call", { name: "bridge_pending", arguments: { threadId: a }, _meta });
  const missing = await pending({ sessionId: a });
  assert.match(missing.result.content[0].text, /--pending/);
  await enqueue(root, a, "sender", {}, async () => "stored");
  const [one, two, conflict, invalid, absent] = await Promise.all([
    pending({ threadId: a }),
    pending({ "x-codex-turn-metadata": JSON.stringify({ thread_id: b, session_id: a }) }),
    pending({ threadId: a, "x-codex-turn-metadata": { thread_id: b } }),
    pending({ threadId: "invalid" }),
    pending({})
  ]);
  assert.equal(JSON.parse(one.result.content[0].text).notices.length, 1);
  assert.equal(JSON.parse(two.result.content[0].text).notices.length, 0);
  for (const result of [conflict, invalid, absent]) assert.equal(result.result.isError, true);
});

test("idle pickup includes later replies in both directions and isolates sender, time and thread", async t => {
  const { env, dir, cli } = setup(t);
  const { enqueue } = await import("./inbox.mjs");
  const root = join(dir, ".alter-bridge");
  const id = "00000000-0000-4000-8000-000000000001";
  const other = id.slice(0,-1) + "2";
  const room = "11111111-1111-4111-8111-111111111111";
  const reverse = room.slice(0,-1) + "2";
  const since = Date.now() - 1000;
  const check = (thread, sender) => JSON.parse(execFileSync(process.execPath,
    [entry, "codex", "--updates", sender, String(since)], { env: { ...env, CODEX_THREAD_ID: thread } })).updates;
  const source = JSON.stringify(["claude","Design"]);
  const post = async (code, seq, reply, at) => {
    const file = join(root, code + ".claude." + seq + ".json");
    writeFileSync(file, JSON.stringify({at, text:"test-only text"}));
    utimesSync(file, at / 1000, at / 1000);
    await enqueue(root, id, source, {room:code, after:seq-1, reply}, async () => "stored");
  };
  cli("codex", "prepare-test", "read", "0", "0");
  writeFileSync(join(root, room + ".route.json"), JSON.stringify({ origin:"codex", chat:"Design", replyTo:id, at:since-5000 }));
  writeFileSync(join(root, reverse + ".route.json"), JSON.stringify({ origin:"claude", chat:id, replyTo:"Design", at:since-5000 }));
  await post(room, 1, true, since-100);
  await post(room, 2, true, since+100);
  await post(reverse, 3, false, since+200);
  assert.deepEqual(check(other, "Design"), []);
  assert.deepEqual(check(id, "Other"), []);
  const list = check(id, "Design");
  assert.deepEqual(list.map(m=>[m.kind,m.after]), [["reply",1],["request",2]]);
  assert.deepEqual(check(id,"Design"), list);
  assert.doesNotMatch(JSON.stringify(list), /test-only/);
  for (const item of list) assert.equal(cli("codex", item.room, "read", String(item.after), "0", "--notice").messages.length, 1);
  assert.deepEqual(check(id,"Design"), []);
  assert.equal(cli("codex",room,"read","0","0","--notice").messages.length,1);
});

test("a later pending message does not obscure an earlier receipt", t => {
  const { cli } = setup(t);
  for (const [sender, peer] of [["claude", "codex"], ["codex", "claude"]]) {
    const room = "receipts-" + sender;
    cli(sender, room, "send", "First");
    cli(peer, room, "read");
    cli(sender, room, "send", "Second");
    const status = cli(sender, room, "read");
    assert.deepEqual(status.sentReceipts, [{seq:1,readConfirmed:true}, {seq:2,readConfirmed:false}]);
    assert.deepEqual(status.lastSent, status.sentReceipts[1]);
    cli(peer, room, "read");
    assert.deepEqual(cli(sender, room, "read").sentReceipts.map(r=>r.readConfirmed), [true,true]);
  }
});

test("a running server uses updated delivery code without a restart", { timeout: 20000 }, async t => {
  const { dir, env } = setup(t);
  const path = join(dir, "bridge.mjs");
  copyFileSync(entry, path);
  copyFileSync(new URL("./inbox.mjs", import.meta.url), join(dir, "inbox.mjs"));
  const stub = (text, time) => {
    writeFileSync(join(dir, "notify.mjs"), `export const resolveClaude = name => ({name}); export async function notify() { return "${text}"; }`);
    utimesSync(join(dir, "notify.mjs"), time, time);
  };
  stub("first", Date.now() / 1000 + 100);
  const session = { ...env, CLAUDE_CODE_SESSION_ID: "11111111-1111-4111-8111-111111111111" };
  const { room } = JSON.parse(execFileSync(process.execPath, [path, "claude", "--contact", "Design", "Review"], { env: session }));
  const child = spawn(process.execPath, [path, "codex"], { env });
  t.after(() => child.stdin.end());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const send = async text => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
      params: { name: "bridge_send", arguments: { room, text } } }) + "\n");
    const { value } = await lines.next();
    return JSON.parse(JSON.parse(value).result.content[0].text).status;
  };
  assert.equal(await send("One"), "first");
  stub("second", Date.now() / 1000 + 200);
  assert.equal(await send("Two"), "second");
});

test("a Codex chat counts as idle only after its last turn finished", t => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-idle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = "01a27397-b357-7780-8400-c526aaed395b";
  const file = join(dir, "rollout-x-" + id + ".jsonl");
  const event = type => JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";
  assert.equal(codexIdle(id, dir), false);
  writeFileSync(file, event("task_started"));
  assert.equal(codexIdle(id, dir), false);
  writeFileSync(file, event("task_started") + event("task_complete"));
  assert.equal(codexIdle(id, dir), true);
  writeFileSync(file, event("task_complete") + event("task_started"));
  assert.equal(codexIdle(id, dir), false);
});

test("a unique long Codex prefix resolves, but ambiguous or missing contacts leave nothing behind", async t => {
  const { dir, client } = setup(t);
  const { resolveCodex } = await import("./inbox.mjs");
  const index = join(dir, "session_index.jsonl");
  const prefix = "Review the monthly report";
  const row = (id, suffix) => JSON.stringify({ id, thread_name: prefix + suffix });
  writeFileSync(index, row(reviewId, " format"));
  assert.equal(resolveCodex("Review   THE monthly rep…", dir), reviewId);
  assert.throws(() => resolveCodex("Review", dir));
  writeFileSync(index, row(reviewId, " format") + "\n" + row(designId, " charts"));
  assert.equal(resolveCodex(prefix + " format", dir), reviewId);
  const sender = client("claude");
  for (const chat of [prefix, "Nonexistent chat title"]) {
    await assert.rejects(sender.call("bridge_contact", { chat, text: "Question", waitForReply: false }), /Nothing was sent/);
  }
  assert.deepEqual(readdirSync(join(dir, ".alter-bridge")), []);
});

test("empty Codex placeholders and archived copies do not hide the real chat", async t => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return t.skip("SQLite not available");
  const { dir } = setup(t);
  const { resolveCodex } = await import("./inbox.mjs");
  const db = new sqlite.DatabaseSync(join(dir, "state_5.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE threads (id TEXT, archived INTEGER, first_user_message TEXT, title TEXT)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
  insert.run(reviewId, 0, "First", "First");
  insert.run(designId, 0, "", "");
  const title = "Review the monthly report";
  writeFileSync(join(dir, "session_index.jsonl"), [reviewId, designId].map(id => JSON.stringify({ id, thread_name: title })).join("\n"));
  assert.equal(resolveCodex(title, dir), reviewId);
  db.exec("UPDATE threads SET title='Second', first_user_message='Second' WHERE title=''");
  assert.throws(() => resolveCodex(title, dir), /Several/);
  db.exec("UPDATE threads SET archived=1 WHERE title='Second'");
  assert.equal(resolveCodex("Review the monthly", dir), reviewId);
});

test("idle detection survives large final events but rejects incomplete or mismatched turns", t => {
  const { dir } = setup(t);
  const file = join(dir, "rollout-x-" + reviewId + ".jsonl");
  const event = (type, turn_id, text) => JSON.stringify({ type: "event_msg", payload: { type, turn_id, text } }) + "\n";
  const started = event("task_started", "current");
  const finished = event("task_complete", "current", "x".repeat(300000));
  writeFileSync(file, started + finished);
  assert.equal(codexIdle(reviewId, dir), true);
  writeFileSync(file, started + event("task_complete", "older"));
  assert.equal(codexIdle(reviewId, dir), false);
  writeFileSync(file, event("task_complete", "current") + '{"type":"event_msg"');
  assert.equal(codexIdle(reviewId, dir), false);
});

test("macOS wake uses only an idle exact target and keeps uncertain notices claimed",
  { skip: process.platform !== "darwin" }, async t => {
  const { dir, env } = setup(t);
  for (const file of ["notify.mjs", "inbox.mjs"])
    copyFileSync(new URL("./" + file, import.meta.url), join(dir, file));
  writeFileSync(join(dir, "direct.mjs"), `
    export const withDaemon = fn => fn();
    export async function deliver(rpc, id, ref, claim, loaded) {
      if (process.env.LOADED) loaded?.();
      return null;
    }
  `);
  const script = `
    import { mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
    import { notify } from "./notify.mjs";
    import { enqueue } from "./inbox.mjs";
    const root = ".alter-bridge", id = "${reviewId}";
    mkdirSync(root);
    mkdirSync("sessions");
    const calls = [];
    const event = (type, text) => JSON.stringify({ type:"event_msg", payload:{ type, text } }) + "\\n";
    const file = "sessions/rollout-x-" + id + ".jsonl";
    const send = (source, fail) => enqueue(root, id, source, {}, ref =>
      notify("claude", id, ref, async (name, args) => {
        calls.push([name, ...args]);
        if (fail === name) throw Error("timeout");
      }));
    writeFileSync(file, event("task_started"));
    process.env.ALTER_BRIDGE_BUSY_WAIT_MS = "300";
    const queued = await send("busy");
    const grouped = await send("busy");
    writeFileSync(file, event("task_complete", "x".repeat(300000)));
    const result = await send("busy");
    writeFileSync(file, event("task_complete"));
    process.env.LOADED = "1";
    await send("blocked");
    delete process.env.LOADED;
    const failure = await send("uncertain", "codex");

    const claimed = readdirSync(root).filter(f => f.endsWith(".inbox.json"))
      .map(f => JSON.parse(readFileSync(root + "/" + f)))
      .find(b => JSON.parse(b.key)[1] === "uncertain").signalled;
    console.log(JSON.stringify({ calls, result, failure, claimed, queued, grouped }));
  `;
  const { calls, result, failure, claimed, queued, grouped } = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script],
    { cwd: dir, env: { ...env, LOADED: "" } }));
  assert.match(queued, /queued for the busy Codex chat/);
  assert.match(grouped, /grouped with the notice already queued/);
  assert.match(result, /wake requested/);
  assert.match(failure, /unconfirmed/);
  assert.equal(claimed, true);
  assert.deepEqual(calls.map(c => c[0]), ["codex", "codex", "open", "codex"]);
  assert.deepEqual(calls[0].slice(1,4), ["queue", "--thread", reviewId]);
  assert.deepEqual(calls[1].slice(1,4), ["queue", "--thread", reviewId]);
  assert.deepEqual(calls[2], ["open", "-g", "codex://threads/wake/" + reviewId]);
  assert.notEqual(calls[1].at(-1), calls[3].at(-1));
});

test("an indexed Codex chat with a started turn remains reachable before title metadata catches up", async t => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return t.skip("SQLite not available");
  const { dir } = setup(t);
  const { resolveCodex } = await import("./inbox.mjs");
  const db = new sqlite.DatabaseSync(join(dir, "state_5.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE threads (id TEXT, archived INTEGER, first_user_message TEXT, title TEXT, rollout_path TEXT)");
  const title = "New desktop verification chat";
  const sessions = join(dir, "sessions");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sessions, { recursive: true });
  const path = join(sessions, "rollout-" + reviewId + ".jsonl");
  db.prepare("INSERT INTO threads VALUES (?, 0, '', '', ?)").run(reviewId, path);
  writeFileSync(join(dir, "session_index.jsonl"), JSON.stringify({ id: reviewId, thread_name: title }));
  writeFileSync(path, JSON.stringify({type:"session_meta",payload:{id:reviewId}}) + "\n");
  assert.throws(() => resolveCodex(title, dir), /No Codex/);
  writeFileSync(path, JSON.stringify({type:"event_msg",payload:{type:"task_started"}}) + "\n", {flag:"a"});
  assert.equal(resolveCodex(title, dir), reviewId);
  assert.equal(resolveCodex("New desktop verification…", dir), reviewId);
  db.exec("UPDATE threads SET archived=1");
  assert.throws(() => resolveCodex(title, dir), /No Codex/);
});
