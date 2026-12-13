import { hookStatus } from "./hook-status.mjs";
import { copyFileSync, existsSync, mkdirSync, readFileSync, lstatSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { randomUUID } from "node:crypto";

const home = homedir();
const codex = resolve(process.env.CODEX_HOME || join(home, ".codex"));
const script = join(home, ".local", "share", "alter-bridge");
const config = join(codex, "hooks.json");
const active = join(home, ".alter-bridge", ".hook-active");
const quote = s => process.platform === "win32" ? '"' + s + '"' : "'" + s.replaceAll("'", "'\\''") + "'";
const command = quote(process.execPath) + " " + quote(join(script, "hook.mjs"));
function managed(h) {
  if (h.type !== "command" || typeof h.command !== "string") return false;
  const suffix = " " + quote(join(script, "hook.mjs"));
  if (!h.command.endsWith(suffix)) return false;
  const binary = h.command.slice(0, -suffix.length);
  return binary === quote(process.execPath) || /^['"][^'"\r\n]+[\\/]node(?:[.]exe)?['"]$/.test(binary);
}
const flags = new Set(process.argv.slice(2));
const choices = ["--enable-hook", "--disable-hook", "--status", "--no-hook"];
if ([...flags].some(f => f !== "--update" && !choices.includes(f)) || choices.filter(f => flags.has(f)).length > 1)
  throw Error("Usage: node install.mjs [--update] [--enable-hook | --disable-hook | --status | --no-hook]");

async function ask() {
  const question = "Let Codex check for Alter Bridge updates after each tool call in all chats? Review the hook in Codex before it runs.";
  if (process.platform === "darwin") {
    const result = spawnSync("/usr/bin/osascript", ["-e",
      'button returned of (display dialog "' + question + '" with title "Alter Bridge" buttons {"Not now", "Enable"} default button "Not now" cancel button "Not now")'
    ], { encoding: "utf8" });
    if (result.status === 0 || result.stderr?.includes("(-128)")) return result.stdout.trim() === "Enable";
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await terminal.question(question + " [y/N] ")).trim()); }
  finally { terminal.close(); }
}

function configure(enable, data, groups) {
  const next = [];
  for (const group of groups) {
    const rest = group.hooks.filter(h => !managed(h));
    if (rest.length === group.hooks.length) next.push(group);
    else if (rest.length) next.push({ ...group, hooks: rest });
  }
  if (enable) next.push({ hooks: [{ type: "command", command, timeout: 5 }] });
  if (JSON.stringify(next) === JSON.stringify(groups)) return;
  data.hooks ??= {};
  data.hooks.PostToolUse = next;
  mkdirSync(codex, { recursive: true, mode: 0o700 });
  const tmp = config + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, config); }
  finally { rmSync(tmp, { force: true }); }
  rmSync(active, { force: true });
}

async function review(command, interactive) {
  for (;;) {
    const status = await hookStatus(config, command);
    const stamp = lstatSync(active, { throwIfNoEntry: false });
    if (status === "trusted") {
      console.log("Codex approved Alter Bridge. No further approval is needed while the hook stays unchanged.");
    } else if (status === "disabled") {
      console.log("Codex has disabled this hook. Live notices are off.");
    } else if (status === "unknown") {
      console.log("Could not verify approval. Check Alter Bridge in Codex Settings → Hooks or run /hooks in the Codex CLI.");
    } else {
      console.log("Waiting for one-time approval in Codex. Open Settings → Hooks or /hooks and review the Alter Bridge command.");
      console.log(command);
    }
    console.log(stamp?.isFile() ? "Last seen " + stamp.mtime.toISOString() : "No activity yet.");
    if (!interactive || status !== "review") return;
    const question = "Codex needs your approval once. In Codex, open Settings → Hooks or type /hooks in the CLI. Review the Alter Bridge hook.mjs command and trust it if it matches. Then choose Check again. Until then, messages may wait in the queue.";
    if (process.platform === "darwin") {
      const result = spawnSync("/usr/bin/osascript", ["-e",
        'button returned of (display dialog "' + question + '" with title "Finish Alter Bridge setup" buttons {"Later", "Check again"} default button "Check again" cancel button "Later")'
      ], { encoding: "utf8" });
      if (result.status === 0 && result.stdout.trim() === "Check again") continue;
      if (result.status === 0 || result.stderr?.includes("(-128)")) return;
    }
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^y(es)?$/i.test((await terminal.question("Check approval again? [y/N] ")).trim())) return;
    } finally { terminal.close(); }
  }
}

async function setupHook() {
  const file = lstatSync(config, { throwIfNoEntry: false });
  if (file && !file.isFile()) throw Error("Expected a regular file at " + config);
  const data = file ? JSON.parse(readFileSync(config, "utf8")) : {};
  const groups = data?.hooks?.PostToolUse ?? [];
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      ("hooks" in data && (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks))) ||
      !Array.isArray(groups) || groups.some(g => !Array.isArray(g?.hooks)))
    throw Error("Invalid hooks configuration at " + config);
  const enabled = groups.flatMap(g => g.hooks).find(managed);
  if (flags.has("--status")) {
    console.log("Codex hook " + (enabled ? "configured" : "disabled"));
    if (enabled) await review(enabled.command, false);
    return;
  }
  if (flags.has("--disable-hook")) {
    configure(false, data, groups);
    console.log("Codex hook disabled. Reopen Codex to reload.");
    return;
  }
  if (enabled || flags.has("--enable-hook") || (process.stdin.isTTY && process.stdout.isTTY && await ask())) {
    // Preserve the approved definition, including its position and Node path.
    const prior = enabled?.command.slice(0, -quote(join(script, "hook.mjs")).length - 1);
    const keep = prior && (enabled.command === command || existsSync(prior.slice(1, -1)));
    if (!keep) configure(true, data, groups);
    await review(keep ? enabled.command : command, process.stdin.isTTY && process.stdout.isTTY);
  } else console.log("Optional live updates for Codex: node install.mjs --enable-hook");
}

if (!flags.has("--disable-hook") && !flags.has("--status")) {
  const targets = [
    [script, "hook.mjs"],
    [script, "inbox.mjs"],
    [script, "bridge.mjs"],
    [script, "notify.mjs"],
    [join(codex, "skills", "alter-bridge"), "SKILL.md"],
    [join(home, ".claude", "skills", "alter-bridge"), "SKILL.md"],
  ];
  for (const [dir, file] of targets) {
    const dest = join(dir, file);
    if (existsSync(dest) && !readFileSync(dest).equals(readFileSync(new URL(file, import.meta.url))) && !process.argv.includes("--update")) {
      throw new Error(`Review existing file ${dest} before running with --update`);
    }
  }
  for (const [dir, file] of targets) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileSync(new URL(file, import.meta.url), join(dir, file));
  }
  const path = join(script, "bridge.mjs");
  console.log("Run these commands to register the clients you use:");
  console.log(`codex mcp add alter-bridge -- ${quote(process.execPath)} ${quote(path)} codex`);
  console.log(`claude mcp add --scope user --transport stdio alter-bridge -- ${quote(process.execPath)} ${quote(path)} claude`);
  console.log("For Claude Desktop, merge this entry into your existing configuration:");
  console.log(JSON.stringify({ mcpServers: { "alter-bridge": { command: process.execPath, args: [path, "claude"] } } }, null, 2));
}
if (!flags.has("--no-hook")) await setupHook();
