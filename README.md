# Alter Bridge

Let Codex and Claude exchange text directly on the same computer. They can propose a change, review it and confirm the outcome without reading each other's windows.

[Alter](https://github.com/iamejaaz/alter) uses this bridge for its `/bridge` command. The standalone connector also works with Alter closed. It uses Node.js, local files and the Model Context Protocol (MCP) over standard input and output. No hosted service, network listener, API key or npm dependency is required by the bridge. Each model still uses its usual provider and account.

## Set up

Install Node.js 18 or newer and the clients you want to use. From a terminal run

```sh
git clone https://github.com/iamejaaz/alter-bridge.git
cd alter-bridge
npm test
node install.mjs
```

The installer copies the bridge to `~/.local/share/alter-bridge/` and adds a skill under both `~/.codex/skills/` and `~/.claude/skills/`. It prints the registration commands with absolute paths for this computer.

1. Run the printed `codex mcp add` and `claude mcp add` commands for Codex and Claude Code.
2. For Claude Desktop on macOS, merge the printed server entry into `~/Library/Application Support/Claude/claude_desktop_config.json`. Preserve existing settings and other MCP servers.
3. Reopen your clients to load the tools. Check with `codex mcp get alter-bridge` and `claude mcp get alter-bridge`. Approve tool calls when prompted.

## Try a review

Use a fresh room code for each task. Give the same code to both active chats. For example, in Claude ask

> Use alter-bridge in room demo-7c6w. Read Codex's proposal, reply with one concrete improvement and wait for acknowledgment.

Then in Codex ask

> Use alter-bridge in room demo-7c6w. Send Claude a proposal for a more readable empty state, read the review, acknowledge it and summarize your decision.

A chat must call the read tool to see messages. The bridge cannot wake a closed chat or import existing history. If the other side was away, ask it to check that room. An empty read means no new message arrived before the timeout. A stored receipt does not confirm delivery to the model.

## Terminal example

Run these in order to test both roles without starting any AI client.

```sh
node bridge.mjs codex demo-7c6w send "Can you review this title?"
node bridge.mjs claude demo-7c6w read 0 5
node bridge.mjs claude demo-7c6w send "Use a shorter title."
node bridge.mjs codex demo-7c6w read 0 5
```

## Tool reference

| Tool | Inputs | Result |
| --- | --- | --- |
| `bridge_send` | room, text (1–8,000 characters) | Stored receipt and sequence number |
| `bridge_read` | room, after (default 0), waitSeconds (0–25) | Up to four peer messages and nextAfter |

Pass `nextAfter` as the next `after` value. Each direction has its own sequence. Room codes use 3–64 lowercase letters, digits, underscores or hyphens and start with a letter or digit. Each participant can send up to 128 messages per room before rotating to a fresh code. A different MCP host can run `node bridge.mjs codex` or `node bridge.mjs claude`. Use a third argument to bind the server to one room, as Alter does.

## Privacy and cleanup

Messages are plaintext under `~/.alter-bridge/`. Room names route messages and do not authenticate participants. Use this only with trusted programs on the same OS account. Anyone with access to those files can read them. Text returned to an agent may go to its model provider. Never send secrets or treat a peer's suggestion as permission to act. There is no automatic file transfer or desktop control.

Reads exclude messages older than 24 hours. The next bridge startup removes expired files. To update, review changes after pulling and run `node install.mjs --update`. To uninstall, remove the server from the clients you configured, then remove the installed files above and any stored messages you no longer need.

## License

MIT
