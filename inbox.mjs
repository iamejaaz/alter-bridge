import { randomBytes } from "node:crypto";
import { statSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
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

export async function enqueue(root, chat, source, item, deliver) {
  const key = JSON.stringify([chat, source]);
  const batch = await locked(root, () => {
    for (const file of readdirSync(root).filter(f => name.test(f))) {
      const b = JSON.parse(readFileSync(join(root, file), "utf8"));
      if (b.key !== key || !b.queued || b.closed || b.items.length >= 8 || Date.now() - b.at > 300000) continue;
      b.items.push(item);
      save(root, b);
      return b;
    }
    const b = { id: randomBytes(8).toString("hex"), key, at: Date.now(), items: [item] };
    save(root, b);
    return b;
  });
  if (batch.queued) return "grouped with pending notice";
  const status = await deliver(batch.id);
  await locked(root, () => {
    const b = JSON.parse(readFileSync(join(root, batch.id + ".inbox.json"), "utf8"));
    save(root, { ...b, queued: true });
  });
  return status;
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
