import { randomBytes } from "node:crypto";
import { statSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const name = /^[a-f0-9]{16}\.inbox\.json$/;
const day = 86400000;

async function locked(root, fn) {
  const lock = join(root, ".inbox-lock");
  for (let i = 0; ; i++) {
    try {
      writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST" || i >= 100) throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30000) unlinkSync(lock);
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      await sleep(15);
    }
  }
  try { return fn(); } finally { unlinkSync(lock); }
}

function save(root, batch) {
  const path = join(root, batch.id + ".inbox.json");
  const tmp = path + "." + randomBytes(8).toString("hex");
  writeFileSync(tmp, JSON.stringify(batch), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function destination(chat, home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  if (uuid.test(chat)) return chat.toLowerCase();
  try {
    const latest = new Map();
    for (const line of readFileSync(join(home, "session_index.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const { id, thread_name } = JSON.parse(line);
      if (uuid.test(id)) latest.set(id.toLowerCase(), thread_name);
    }
    const matches = [...latest].filter(([, title]) => title === chat);
    if (matches.length === 1) return matches[0][0];
  } catch { /* Let Codex handle the literal title if the optional index is unavailable. */ }
  return chat;
}

export async function enqueue(root, chat, source, item, deliver) {
  const key = JSON.stringify([destination(chat), source]);
  let batch;
  while (!batch) {
    batch = await locked(root, () => {
      for (const file of readdirSync(root).filter(f => name.test(f))) {
        const b = JSON.parse(readFileSync(join(root, file), "utf8"));
        if (b.key !== key || b.closed || b.items.length >= 8 || Date.now() - b.at > 3600000) continue;
        if (!b.queued) {
          if (b.pending && Date.now() - b.at < 46000) return null;
          continue;
        }
        b.items.push(item);
        save(root, b);
        return b;
      }
      const b = { id: randomBytes(8).toString("hex"), key, at: Date.now(), pending: true, items: [item] };
      save(root, b);
      return b;
    });
    if (!batch) await sleep(100);
  }
  if (batch.queued) return "grouped with pending notice";
  let queued = false;
  try {
    const status = await deliver(batch.id);
    queued = true;
    return status;
  } finally {
    await locked(root, () => {
      const b = JSON.parse(readFileSync(join(root, batch.id + ".inbox.json"), "utf8"));
      save(root, { ...b, pending: false, queued });
    });
  }
}

export async function openInbox(root, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{16}$/.test(id)) throw Error("Invalid inbox reference");
  return locked(root, () => {
    const batch = JSON.parse(readFileSync(join(root, id + ".inbox.json"), "utf8"));
    if (Date.now() - batch.at > day) throw Error("Notice expired");
    if (!batch.closed) save(root, { ...batch, closed: true });
    return batch.items;
  });
}
