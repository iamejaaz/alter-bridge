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

test("unattended install never opts in and status never installs files", t => {
  const { run, home, config } = fixture(t);
  const hook = join(home, ".local", "share", "alter-bridge", "hook.mjs");
  assert.match(run("--status"), /disabled/);
  assert.equal(existsSync(hook), false);
  assert.match(run(), /--enable-hook/);
  assert.ok(existsSync(hook));
  run("--update", "--no-hook");
  assert.equal(existsSync(config), false);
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
