import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

// Ask Codex for its decision. Never read or modify its trust store.
export function hookStatus(config, command, executable = "codex") {
  return new Promise(resolveStatus => {
    const child = spawn(executable, ["app-server"], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let done = false;
    const timer = setTimeout(() => finish("unknown"), 3500);
    function finish(status) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      resolveStatus(status);
    }
    child.on("error", () => finish("unknown"));
    child.stdin.on("error", () => finish("unknown"));
    child.on("close", () => finish("unknown"));
    function send(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    }
    send(1, "initialize", { clientInfo: { name: "alter_bridge_setup", title: "Alter Bridge", version: "1" },
      capabilities: { experimentalApi: true } });
    createInterface({ input: child.stdout }).on("line", line => {
      if (done) return;
      try {
        const response = JSON.parse(line);
        if (response.id === 1 && response.result) {
          send(undefined, "initialized", {});
          send(2, "hooks/list", { cwds: [process.cwd()] });
        } else if (response.id === 2 && response.result) {
          const matches = response.result.data.flatMap(d => d.hooks).filter(h =>
            h.eventName === "postToolUse" && h.command === command && h.sourcePath &&
            resolve(h.sourcePath) === resolve(config));
          if (matches.length !== 1) return finish("unknown");
          const hook = matches[0];
          if (!hook.enabled) return finish("disabled");
          finish(hook.trustStatus === "trusted" ? "trusted" : "review");
        } else if (response.error) finish("unknown");
      } catch { finish("unknown"); }
    });
  });
}
