import { hookStatus } from "./hook-status.mjs";
import { readdirSync, copyFileSync, existsSync, mkdirSync, readFileSync, lstatSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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
if (flags.has("--claude-login")) {
  if (flags.size > 1) throw Error("Usage: node install.mjs --claude-login");
  const { claudeHome, executable } = await import("./notify.mjs");
  const { spawnSync } = await import("node:child_process");
  const dir = claudeHome(true);
  console.log("Sign in with the Claude account whose chats the bridge should wake. Your other Claude logins are not changed.");
  const result = spawnSync(executable("claude"), ["auth", "login"], { stdio: "inherit", env: { ...process.env, CLAUDE_CONFIG_DIR: dir } });
  process.exit(result.status ?? 1);
}
const choices = ["--enable-hook", "--disable-hook", "--status", "--no-hook"];
if ([...flags].some(f => f !== "--update" && !choices.includes(f)) || choices.filter(f => flags.has(f)).length > 1)
  throw Error("Usage: node install.mjs [--update] [--enable-hook | --disable-hook | --status | --no-hook | --claude-login]");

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

async function openReview() {
  try {
    const { executable } = await import("./notify.mjs");
    const { execFileSync } = await import("node:child_process");
    const line = quote(executable("codex")).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    execFileSync("osascript", ["-e", 'tell application "Terminal" to activate', "-e", 'tell application "Terminal" to do script "' + line + '"'], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function review(command, interactive) {
  let status = await hookStatus(config, command);
  if (status === "review") {
    console.log("One step left: trust the Alter Bridge hook in Codex, so messages reach a busy Codex chat during its task.");
    if (interactive && process.platform === "darwin" && await openReview())
      console.log("Codex opened in Terminal. Choose Review hooks, trust Alter Bridge, then press Ctrl+C twice.");
    else console.log("Run codex in a terminal, or type /hooks in a Codex chat, and trust this command:");
    console.log(command);
    if (interactive) {
      console.log("Checking automatically for one minute. You can keep using queued messages without approval.");
      const until = Date.now() + 60000;
      while (Date.now() < until && status === "review") {
        await new Promise(resolve => setTimeout(resolve, 4000));
        status = await hookStatus(config, command);
      }
      if (status === "review") console.log("Approval is still pending. Queued messages remain available.");
    }
  }
  if (status === "trusted") {
    console.log("Codex approved Alter Bridge. No further approval is needed while the hook stays unchanged.");
  } else if (status === "disabled") {
    console.log("Codex has disabled this hook. Live notices are off.");
  } else if (status === "unknown") {
    console.log("Could not verify approval. Check Alter Bridge in Codex Settings → Hooks or run /hooks in the Codex CLI.");
  }
  const stamp = lstatSync(active, { throwIfNoEntry: false });
  console.log(stamp?.isFile() ? "Last seen " + stamp.mtime.toISOString() : "No activity yet.");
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
  // Preserve the approved definition, including its position and Node path.
  const prior = enabled?.command.slice(0, -quote(join(script, "hook.mjs")).length - 1);
  const keep = prior && (enabled.command === command || existsSync(prior.slice(1, -1)));
  if (!keep) configure(true, data, groups);
  await review(keep ? enabled.command : command, process.stdin.isTTY && process.stdout.isTTY);
}

if (!flags.has("--disable-hook") && !flags.has("--status")) {
  const ws = join(script, "node_modules", "ws");
  if (!existsSync(new URL("./node_modules/ws/index.js", import.meta.url))) {
    throw Error("Run npm ci --ignore-scripts before installing Alter Bridge.");
  }
  const targets = [
    ...["package.json", "LICENSE", "index.js", "wrapper.mjs"].map(file => [ws, "node_modules/ws/" + file]),
    ...readdirSync(new URL("./node_modules/ws/lib/", import.meta.url)).filter(f => f.endsWith(".js"))
      .map(file => [join(ws, "lib"), "node_modules/ws/lib/" + file]),
    [script, "direct.mjs"],
    [script, "hook-status.mjs"],
    [script, "hook.mjs"],
    [script, "inbox.mjs"],
    [script, "bridge.mjs"],
    [script, "notify.mjs"],
    [join(codex, "skills", "alter-bridge"), "SKILL.md"],
    [join(home, ".claude", "skills", "alter-bridge"), "SKILL.md"],
  ];
  for (const [dir, file] of targets) {
    const dest = join(dir, file.split("/").pop());
    if (existsSync(dest) && !readFileSync(dest).equals(readFileSync(new URL(file, import.meta.url))) && !process.argv.includes("--update")) {
      throw new Error(`Review existing file ${dest} before running with --update`);
    }
  }
  for (const [dir, file] of targets) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    copyFileSync(new URL(file, import.meta.url), join(dir, file.split("/").pop()));
  }
  const path = join(script, "bridge.mjs");
  console.log("Run these commands to register the clients you use:");
  console.log(`codex mcp add alter-bridge -- ${quote(process.execPath)} ${quote(path)} codex`);
  console.log(`claude mcp add --scope user --transport stdio alter-bridge -- ${quote(process.execPath)} ${quote(path)} claude`);
  console.log('For two terminals on macOS or Linux, use codex --remote unix:// with the local daemon and claude --name "Search design". See README for setup.');
  console.log("For Claude Desktop, merge this entry into your existing configuration:");
  console.log(JSON.stringify({ mcpServers: { "alter-bridge": { command: process.execPath, args: [path, "claude"] } } }, null, 2));
}
if (!flags.has("--no-hook")) await setupHook();
