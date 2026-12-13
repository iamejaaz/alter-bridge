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
