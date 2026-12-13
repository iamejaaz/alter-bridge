import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = homedir();
const script = join(home, ".local", "share", "alter-bridge");
const targets = [
  [script, "inbox.mjs"],
  [script, "bridge.mjs"],
  [script, "notify.mjs"],
  [join(home, ".codex", "skills", "alter-bridge"), "SKILL.md"],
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
console.log(`codex mcp add alter-bridge -- "${process.execPath}" "${path}" codex`);
console.log(`claude mcp add --scope user --transport stdio alter-bridge -- "${process.execPath}" "${path}" claude`);
console.log("For Claude Desktop, merge this entry into your existing configuration:");
console.log(JSON.stringify({ mcpServers: { "alter-bridge": { command: process.execPath, args: [path, "claude"] } } }, null, 2));
