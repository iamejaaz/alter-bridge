import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const install = fileURLToPath(new URL("./install.mjs", import.meta.url));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "bridge user's test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const codex = join(home, "custom codex");
  mkdirSync(codex);
  const config = join(codex, "hooks.json");
  const run = (...args) => {
    const result = spawnSync(process.execPath, [install, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codex },
      stdio: "pipe", encoding: "utf8", timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  return { run, home, config };
}

test("install turns the hook on, --no-hook skips it, and status never installs files", t => {
  const { run, home, config } = fixture(t);
  const hook = join(home, ".local", "share", "alter-bridge", "hook.mjs");
  assert.match(run("--status"), /disabled/);
  assert.equal(existsSync(hook), false);
  run("--no-hook");
  assert.ok(existsSync(hook));
  assert.equal(existsSync(config), false);
  run("--update");
  assert.match(readFileSync(config, "utf8"), /hook\.mjs/);
});

test("hook opt-in and removal preserve user hooks and report activity", t => {
  const { run, home, config } = fixture(t);
  const existing = { description: "Keep me", hooks: {
    PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hello" }] }],
    Stop: [{ hooks: [{ type: "command", command: "echo bye" }] }],
  } };
  writeFileSync(config, JSON.stringify(existing));
  run("--enable-hook");
  run("--enable-hook");
  const read = () => JSON.parse(readFileSync(config, "utf8"));
  const groups = read().hooks.PostToolUse;
  assert.equal(groups.length, 2);
  const { command } = groups[1].hooks[0];
  assert.match(command, /hook\.mjs/);
  if (process.platform !== "win32") assert.ok(command.includes("'\\''"));
  assert.match(run("--status"), /No activity yet/);
  mkdirSync(join(home, ".alter-bridge"), { recursive: true });
  writeFileSync(join(home, ".alter-bridge", ".hook-active"), "");
  assert.match(run("--status"), /Last seen/);
  run("--disable-hook");
  run("--disable-hook");
  assert.deepEqual(read(), existing);
});

test("updates preserve the existing hook position, command and user settings", t => {
  const { run, config } = fixture(t);
  run("--enable-hook");
  const data = JSON.parse(readFileSync(config, "utf8"));
  data.hooks.PostToolUse[0].hooks[0].timeout = 9;
  data.hooks.PostToolUse.push({ hooks: [{ type: "command", command: "echo later" }] });
  const original = JSON.stringify(data);
  writeFileSync(config, original);
  run("--update");
  assert.equal(readFileSync(config, "utf8"), original);
});

test("approval is checked against the exact hook, rather than other trusted hooks", { skip: process.platform === "win32" }, async t => {
  const { home, config } = fixture(t);
  const { hookStatus } = await import("./hook-status.mjs");
  const cli = join(home, "codex");
  writeFileSync(cli, `#!/usr/bin/env node
const input = require("node:readline").createInterface({ input: process.stdin });
input.on("line", line => {
  const { id, method } = JSON.parse(line);
  if (!id) return;
  const row = { eventName: "postToolUse", enabled: true, sourcePath: ${JSON.stringify(config)}, trustStatus: "trusted" };
  const hooks = [{ ...row, command: "approved" }, { ...row, command: "pending", trustStatus: "untrusted" },
    { ...row, command: "off", enabled: false }, { ...row, command: "wrong", sourcePath: "/other" }];
  console.log(JSON.stringify({ id, result: method === "hooks/list" ? { data: [{ hooks }] } : {} }));
});`, { mode: 0o700 });
  for (const [command, expected] of Object.entries({approved:"trusted", pending:"review", off:"disabled", wrong:"unknown"}))
    assert.equal(await hookStatus(config, command, cli), expected);
  assert.equal(await hookStatus(config, "approved", join(home, "missing")), "unknown");
});

test("installed skill can check for approval without a repository or an interactive installer", t => {
  const { run, home } = fixture(t);
  run("--no-hook");
  const probe = join(home, ".local", "share", "alter-bridge", "hook-status.mjs");
  const result = spawnSync(process.execPath, [probe], { env: {
    ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, "custom codex"),
  }, stdio: "pipe", encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /disabled/);
  assert.doesNotMatch(result.stdout, /review/);
});
