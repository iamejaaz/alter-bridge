import { test } from "node:test";
import assert from "node:assert/strict";
import { deliver } from "./direct.mjs";
import { enqueue, claimDirect, signalInbox } from "./inbox.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const id = "11111111-1111-4111-8111-111111111111";
const ref = "ffeeddccbbaa9988";
function server(type, { reference = ref, turnStatus = "inProgress", flags = [], error } = {}) {
  const methods = [];
  async function rpc(method, p) {
    methods.push(method);
    if (method === "thread/loaded/list") return { data: type === "missing" ? [] : [id] };
    assert.equal(p.threadId, id);
    if (method === "thread/read") {
      assert.equal(p.includeTurns, false);
      return { thread: { id, status: { type, activeFlags: flags } } };
    }
    if (method === "thread/turns/list") {
      assert.equal(p.itemsView, "notLoaded");
      return { data: [{ status: turnStatus, id: "active-id" }] };
    }
    if (error) throw error;
    assert.equal(p.input.length, 1);
    assert.ok(p.input[0].text.includes(reference));
    if (method === "turn/start") return { turn: { id: "new" } };
    assert.equal(method, "turn/steer");
    assert.equal(p.expectedTurnId, "active-id");
    return { turnId: "active-id" };
  }
  return { rpc, methods };
}
test("idle and active delivery use the matching turn operation once", async () => {
  for (const [type, method] of [["idle","turn/start"], ["active","turn/steer"]]) {
    const s = server(type);
    assert.match(await deliver(s.rpc, id, ref), /accepted/);
    assert.deepEqual(s.methods.filter(m => m.startsWith("turn/")), [method]);
  }
});
test("missing, blocked, stale and claimed targets get no injected turn", async () => {
  for (const s of [server("missing"), server("systemError"), server("active", {flags:["waitingOnApproval"]}),
    server("active",{turnStatus:"completed"}),server("idle")]) {
    await deliver(s.rpc, id, ref, async () => false);
    assert.equal(s.methods.some(m => m.startsWith("turn/")), false);
  }
});
test("a rejected or uncertain steer never starts a second turn", async () => {
  for (const rejected of [true, false]) {
    const s = server("active", {error:{rejected}});
    const result = await deliver(s.rpc, id, ref);
    if (rejected) assert.equal(result, null);
    else assert.match(result, /unconfirmed/);
    assert.deepEqual(s.methods.filter(m => m.startsWith("turn/")), ["turn/steer"]);
  }
});
test("only one of hook and direct notice can claim a pending batch", async t => {
  const root = mkdtempSync(join(tmpdir(), "bridge-claim-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let key;
  await enqueue(root,id,"sender",{room:"test"}, async r=>{key=r; return "sent";});
  assert.equal(await claimDirect(root,key,id),true);
  assert.equal(await signalInbox(root,id),undefined);
  assert.equal(await claimDirect(root,key,id,true),true);
  assert.equal(await signalInbox(root,id),key);
  assert.equal(await claimDirect(root,key,id),false);
});

test("a terminal on a later page wakes once and repeated cursors stop safely", async () => {
  for (const found of [true, false]) {
    const s = server("idle");
    let pages = 0;
    const result = await deliver(async (method, params) => {
      if (method !== "thread/loaded/list") return s.rpc(method, params);
      assert.ok(++pages <= 2);
      return { data: found && params.cursor === "next" ? [id] : [], nextCursor: "next" };
    }, id, ref);
    assert.equal(pages, 2);
    assert.equal(Boolean(result), found);
    assert.equal(s.methods.filter(m => m === "turn/start").length, Number(found));
  }
});

test("a new grouped request checks again for a newly available shared server", async t => {
  const root = mkdtempSync(join(tmpdir(), "bridge-regroup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let first;
  await enqueue(root, id, "sender", { room: "one" }, key => {
    first = key;
    return "pending in Codex inbox; hook pickup is off";
  });
  const s = server("idle", { reference: first });
  const result = await enqueue(root, id, "sender", { room: "two" }, key => {
    assert.equal(key, first);
    return deliver(s.rpc, id, key, () => claimDirect(root, key, id));
  });
  assert.match(result, /accepted by new Codex turn/);
  assert.equal(s.methods.filter(m => m === "turn/start").length, 1);
});
