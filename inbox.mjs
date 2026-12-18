import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readSync, watch, existsSync, statSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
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

const label = s => s.trim().normalize("NFC").replace(/\s+/g, " ").toLowerCase();

function startedSession(home, id, path) {
  if (!path || !path.endsWith("-" + id + ".jsonl") ||
      !resolve(path).startsWith(resolve(home, "sessions") + sep)) return false;
  let fd;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(262144);
    const data = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
    for (const line of data.split("\n")) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.type === "session_meta" && event.payload?.id !== id) return false;
      if (event.type === "event_msg" && event.payload?.type === "task_started") return true;
    }
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

function eligible(home, rows) {
  if (!rows.length) return rows;
  let db;
  try {
    const files = readdirSync(home).filter(f => /^state_\d+\.sqlite$/.test(f));
    if (files.length !== 1) return rows;
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
    db = new DatabaseSync(join(home, files[0]), { readOnly: true });
    const path = db.prepare("PRAGMA table_info(threads)").all().some(c => c.name === "rollout_path") ? "rollout_path" : "NULL";
    const query = db.prepare("SELECT " + path + " AS session_path, archived, length(first_user_message) AS started, length(title) AS titled FROM threads WHERE id = ?");
    return rows.filter(([id]) => {
      const info = query.get(id);
      return !info || (!info.archived && (info.started !== 0 || info.titled !== 0 || startedSession(home, id, info.session_path)));
    });
  } catch { return rows; }
  finally { db?.close(); }
}

export function resolveCodex(chat, home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  if (uuid.test(chat)) return chat.toLowerCase();
  const latest = new Map();
  try {
    for (const line of readFileSync(join(home, "session_index.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const { id, thread_name } = JSON.parse(line);
      if (uuid.test(id)) latest.set(id.toLowerCase(), typeof thread_name === "string" ? label(thread_name) : "");
    }
  } catch { throw Error("Cannot read the Codex title index. Nothing was sent."); }
  const title = label(chat);
  const prefix = title.replace(/(?:…|\.{3})$/, "").trim();
  const exact = [...latest].filter(([, name]) => name === title);
  const candidates = exact.length ? exact : [...latest].filter(([, name]) =>
    prefix.length >= 12 && prefix.split(" ").length >= 2 && name.startsWith(prefix));
  const matches = eligible(home, candidates);
  if (matches.length > 1) throw Error("Several Codex chats match. Use a longer title or rename one. Nothing was sent.");
  if (!matches.length) throw Error("No Codex chat matches. Check the title. Nothing was sent.");
  return matches[0][0];
}

export function destination(chat, home) {
  try { return resolveCodex(chat, home); }
  catch { return chat; }
}

function listening(root, target) {
  if (!uuid.test(target)) return false;
  try {
    const end = Number(readFileSync(join(root, ".watch-" + target), "utf8"));
    return end > Date.now() && end <= Date.now() + 900000;
  } catch { return false; }
}

async function listenerStatus(root, target, batch) {
  if (!listening(root, target)) return;
  const deadline = Date.now() + 1500;
  do {
    const live = JSON.parse(readFileSync(join(root, batch.id + ".inbox.json"), "utf8"));
    if (consumed(root, live)) return "already read";
    if (live.closed) return "inbox opened during active turn";
    if (live.signalled) return live.listener ? "active listener signalled; waiting for a read receipt" : "notice already signalled";
    await sleep(50);
  } while (Date.now() < deadline);
}

function activeThreads(root) {
  try {
    const entries = JSON.parse(readFileSync(join(root, ".hook-active"), "utf8"));
    return Object.fromEntries(Object.entries(entries).filter(([id, at]) => uuid.test(id) && Date.now() - at < 120000));
  } catch { return {}; }
}

function consumed(root, batch) {
  return batch.items.every(item => typeof item.receipt === "string" &&
    /^[a-z0-9_-]+[.](codex|claude)[.]\d+[.]read$/.test(item.receipt) && existsSync(join(root, item.receipt)));
}

function unavailable(root, batch) {
  if (!batch.closed) return consumed(root, batch);
  if (Date.now() - (batch.openedAt ?? batch.at) < 30000) return true;
  return !batch.items.some(({ receipt }) => typeof receipt === "string" &&
    /^[a-z0-9_-]+[.](codex|claude)[.]\d+[.]read$/.test(receipt) &&
    !existsSync(join(root, receipt)) && existsSync(join(root, receipt.slice(0, -5) + ".json")));
}

export async function enqueue(root, chat, source, item, deliver) {
  const key = JSON.stringify([destination(chat), source]);
  const thread = JSON.parse(key)[0];
  let busy = false;
  if (uuid.test(thread)) {
    try {
      const { codexRollout, codexIdle } = await import("./notify.mjs" + new URL(import.meta.url).search);
      busy = !!codexRollout(thread) && !codexIdle(thread);
    } catch {}
  }
  let batch;
  while (!batch) {
    batch = await locked(root, () => {
      for (const file of readdirSync(root).filter(f => name.test(f))) {
        const b = JSON.parse(readFileSync(join(root, file), "utf8"));
        if (busy && b.key === key && b.busyQueued && !b.closed && !consumed(root, b) && b.items.length < 8 &&
            Date.now() - b.at < 3600000) {
          b.items.push(item);
          save(root, b);
          return { ...b, grouped: true };
        }
        if (b.key !== key || b.signalled || b.closed || consumed(root, b) || b.items.length >= 8 || Date.now() - b.at > 3600000) continue;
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
  const target = JSON.parse(key)[0];
  if (batch.grouped) return "grouped with the notice already queued for the busy Codex chat";
  if (batch.queued) {
    const picked = await listenerStatus(root, target, batch);
    if (picked) return picked;
    // Only a fresh message may trigger another lookup, and only when the
    // previous check explicitly left this batch without a notification.
    const status = batch.awaitingPickup && uuid.test(target) ? await deliver(batch.id) : "";
    return status && !/^(pending|stored)/.test(status) ? status : "grouped with pending notice";
  }
  let queued = false, awaitingPickup = false;
  try {
    const picked = await listenerStatus(root, target, batch);
    if (picked) return picked;
    if (uuid.test(target) && activeThreads(root)[target]) {
      const start = Date.now();
      for (;;) {
        const live = JSON.parse(readFileSync(join(root, batch.id + ".inbox.json"), "utf8"));
        if (live.closed || consumed(root, live)) return "inbox opened during active turn";
        if (Date.now() - start >= (live.signalled ? 16000 : 5000)) break;
        await sleep(200);
      }
    }
    if (consumed(root, batch)) return "already read";
    const status = await deliver(batch.id);
    awaitingPickup = typeof status === "string" && status.startsWith("pending in Codex inbox;");
    queued = true;
    return status;
  } finally {
    await locked(root, () => {
      const b = JSON.parse(readFileSync(join(root, batch.id + ".inbox.json"), "utf8"));
      save(root, { ...b, pending: false, queued, awaitingPickup });
    });
  }
}

export async function openInbox(root, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{16}$/.test(id)) throw Error("Invalid inbox reference");
  return locked(root, () => {
    const batch = JSON.parse(readFileSync(join(root, id + ".inbox.json"), "utf8"));
    if (Date.now() - batch.at > day) throw Error("Notice expired");
    save(root, { ...batch, closed: true, openedAt: Date.now() });
    return batch.items;
  });
}

// Select at most one fresh notice per tool completion. A hook can also surface
// an already queued notice. The inbox reader deduplicates both delivery paths.
export async function signalInbox(root, thread) {
  if (typeof thread !== "string" || !uuid.test(thread)) return;
  return locked(root, () => {
    const active = activeThreads(root);
    active[thread.toLowerCase()] = Date.now();
    writeFileSync(join(root, ".hook-active"), JSON.stringify(active), { mode: 0o600 });
    for (const file of readdirSync(root).filter(f => name.test(f))) {
      const batch = JSON.parse(readFileSync(join(root, file), "utf8"));
      if (file !== batch.id + ".inbox.json" || typeof batch.id !== "string" ||
          Date.now() - batch.at > day || unavailable(root, batch) ||
          JSON.parse(batch.key)[0] !== thread.toLowerCase()) continue;
      if (batch.signalled && (!batch.openedAt || batch.signalledAt > batch.openedAt)) continue;
      save(root, { ...batch, signalled: true, signalledAt: Date.now() });
      return batch.id;
    }
  });
}

export async function pendingInboxes(root, thread) {
  if (typeof thread !== "string" || !uuid.test(thread)) throw Error("Current Codex thread unavailable");
  const pending = [];
  for (const file of readdirSync(root).filter(f => name.test(f))) {
    try {
      const batch = JSON.parse(readFileSync(join(root, file), "utf8"));
      if (file !== batch.id + ".inbox.json" || unavailable(root, batch) ||
          Date.now() - batch.at > day || JSON.parse(batch.key)[0] !== thread.toLowerCase()) continue;
      pending.push({ ref: batch.id, at: batch.at });
    } catch (error) {
      if (error.code && error.code !== "ENOENT") throw error;
    }
  }
  return pending.sort((a, b) => a.at - b.at);
}

export async function readWhileBusy(root, id, ms = 25000) {
  if (!/^[a-f0-9]{16}$/.test(id)) return false;
  const until = Date.now() + ms;
  for (;;) {
    try {
      if (consumed(root, JSON.parse(readFileSync(join(root, id + ".inbox.json"), "utf8")))) return true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (Date.now() >= until) return false;
    await sleep(250);
  }
}

export async function markBusyQueued(root, id) {
  if (!/^[a-f0-9]{16}$/.test(id)) return;
  return locked(root, () => {
    const b = JSON.parse(readFileSync(join(root, id + ".inbox.json"), "utf8"));
    save(root, { ...b, busyQueued: true });
  });
}

export async function claimDirect(root, id, threadId, release = false) {
  if (!/^[a-f0-9]{16}$/.test(id)) return false;
  return locked(root, () => {
    const b = JSON.parse(readFileSync(join(root, id + ".inbox.json"), "utf8"));
    if (b.id !== id || JSON.parse(b.key)[0] !== threadId || b.closed || consumed(root, b) ||
        Date.now() - b.at > day || (release ? !b.direct : b.signalled)) return false;
    save(root, { ...b, direct: !release, signalled: !release, signalledAt: Date.now() });
    return true;
  });
}

export async function watchInbox(root, thread, timeout, emit) {
  if (typeof thread !== "string" || !uuid.test(thread)) throw Error("Current Codex thread unavailable");
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900000) throw Error("Invalid listener timeout");
  const until = Date.now() + timeout;
  const marker = join(root, ".watch-" + thread.toLowerCase());
  const seen = new Set();
  try {
    await locked(root, () => writeFileSync(marker, String(until), { mode: 0o600 }));
  } catch (error) {
    if (!["EPERM", "EACCES", "EROFS"].includes(error.code)) throw error;
    while (Date.now() < until) {
      for (const { ref } of await pendingInboxes(root, thread)) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        emit({ ref });
      }
      await sleep(Math.min(1000, Math.max(0, until - Date.now())));
    }
    return;
  }
  try {
    let remaining;
    while ((remaining = until - Date.now()) > 0) {
      const notice = await listenInbox(root, thread, remaining, true, seen);
      if (!notice) return;
      seen.add(notice.ref);
      emit(notice);
    }
  } finally {
    await locked(root, () => {
      if (existsSync(marker) && readFileSync(marker, "utf8") === String(until)) unlinkSync(marker);
    });
  }
}

export async function listenInbox(root, thread, timeout, catchUp = false, seen, watchFiles = watch) {
  if (typeof thread !== "string" || !uuid.test(thread)) throw Error("Current Codex thread unavailable");
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900000) throw Error("Invalid listener timeout");
  const target = thread.toLowerCase();
  const baseline = new Map();
  function scan(initial) {
    for (const file of readdirSync(root).filter(f => name.test(f))) {
      let b;
      try {
        b = JSON.parse(readFileSync(join(root, file), "utf8"));
        if (file !== b.id + ".inbox.json" || JSON.parse(b.key)[0] !== target ||
            Date.now() - b.at > day || unavailable(root, b)) continue;
      } catch { continue; }
      if (catchUp) {
        if (seen?.has(b.id)) continue;
        if (b.signalled && Date.now() - (b.signalledAt ?? b.at) < 30000) continue;
        save(root, { ...b, listener: true, signalled: true, signalledAt: Date.now() });
        return { ref: b.id };
      }
      if (b.signalled) continue;
      if (initial) baseline.set(b.id, b.items.length);
      else if (b.items.length > (baseline.get(b.id) ?? 0)) {
        const previous = baseline.get(b.id) ?? 0;
        const id = previous ? randomBytes(8).toString("hex") : b.id;
        save(root, { ...b, id, items: b.items.slice(previous), signalled: true, signalledAt: Date.now() });
        if (previous) save(root, { ...b, items: b.items.slice(0, previous) });
        return { ref: id };
      }
    }
  }
  return new Promise((resolve, reject) => {
    let done = false, timer, recovery;
    function check() {
      locked(root, () => !done && scan(false)).then(found => {
        if (found) finish(null, found);
      }, finish);
    }
    let watcher;
    function fallback(error) {
      if (done) return;
      if (!catchUp || !["EMFILE", "ENFILE", "ENOSPC", "ENOSYS", "EPERM", "EACCES"].includes(error.code))
        return finish(error);
      watcher?.close();
      clearInterval(recovery);
      recovery = setInterval(check, 500);
    }
    function finish(error, value) {
      if (done) return;
      done = true;
      watcher?.close();
      clearTimeout(timer);
      clearInterval(recovery);
      if (error) reject(error);
      else resolve(value);
    }
    timer = setTimeout(() => finish(null), timeout);
    if (catchUp) recovery = setInterval(check, 15000);
    try {
      watcher = watchFiles(root, (_, file) => {
        if (!file || name.test(file)) check();
      });
      watcher.on("error", fallback);
    } catch (error) { fallback(error); }
    if (done) return;
    if (catchUp) {
      check();
      return;
    }
    try { scan(true); } catch (err) { finish(err); }
  });
}

export async function newRequests(root, thread, sender, since) {
  return namedUpdates(root, thread, sender, since, true);
}

export async function namedUpdates(root, thread, sender, since, firstOnly = false) {
  if (typeof thread !== "string" || !uuid.test(thread)) throw Error("Current Codex thread unavailable");
  if (!Number.isSafeInteger(since) || since <= 0) throw Error("Invalid start time");
  const key = JSON.stringify([thread.toLowerCase(), JSON.stringify(["claude", sender])]);
  return locked(root, () => {
    const found = new Map();
    for (const file of readdirSync(root).filter(f => name.test(f))) {
      const batch = JSON.parse(readFileSync(join(root, file), "utf8"));
      if (batch.key !== key || unavailable(root, batch) || file !== batch.id + ".inbox.json") continue;
      for (const item of batch.items) {
        if (!uuid.test(item.room) || typeof item.reply !== "boolean" ||
            !Number.isSafeInteger(item.after) || item.after < 0) continue;
        if (firstOnly && (item.reply || item.after !== 0)) continue;
        const prefix = join(root, item.room);
        const message = prefix + ".claude." + (item.after + 1);
        if (existsSync(message + ".read")) continue;
        let route, at;
        try {
          route = JSON.parse(readFileSync(prefix + ".route.json", "utf8"));
          if (route.peerRoom || !Number.isSafeInteger(route.at) || Date.now() - route.at > day ||
              route.at > Date.now()) continue;
          if (item.reply) {
            if (route.origin !== "codex" || route.chat !== sender ||
                destination(route.replyTo) !== thread.toLowerCase()) continue;
          } else if (route.origin !== "claude" || route.replyTo !== sender ||
                     destination(route.chat) !== thread.toLowerCase()) continue;
          at = firstOnly ? route.at : Math.floor(statSync(message + ".json").mtimeMs);
          if (!existsSync(message + ".json") || at < since || at > Date.now() || Date.now() - at > day) continue;
        } catch (err) { if (err.code === "ENOENT") continue; throw err; }
        found.set(message, firstOnly ? { room: item.room, at } :
          { room: item.room, at, after: item.after, kind: item.reply ? "reply" : "request" });
      }
    }
    return [...found.values()].sort((a, b) => a.at - b.at || (a.after ?? 0) - (b.after ?? 0));
  });
}
