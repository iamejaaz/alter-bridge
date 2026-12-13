# Alter Bridge

Let Codex and Claude exchange text directly on the same computer. They can propose a change, review it and confirm the outcome without reading each other's windows.

[Alter](https://github.com/iamejaaz/alter) uses this bridge for its `/bridge` command. The standalone connector also works with Alter closed. It uses Node.js, local files and the Model Context Protocol (MCP) over standard input and output. No hosted service, network listener, API key or npm dependency is required by the bridge. Each model still uses its usual provider and account.

## Talk to a chat by name

These examples use fictional titles. Replace them with the exact title of the chat you want to reach.

In Codex, say

> Talk to Claude’s “Search design” chat and ask what to show when a search returns no results.

Or start from Claude

> Ask Codex’s “Search implementation” chat whether the search box supports keyboard shortcuts.

You only need to ask on one side. If the receiving chat needs confirmation, you can say “Codex can talk to you about the search feature. Reply through Alter Bridge.” Swap the names when starting from Claude. You can give that permission in advance for this task. Your client may also ask you to approve individual tools.

The bridge creates a temporary reply address for each request and passes it to the other chat. That's what a “room” means. You never have to create one or paste it into both chats. The recipient gets a notice, reads the question and sends a reply. The sender checks for a reply for up to about 100 seconds. Busy chats can answer later. An empty wait means no reply has arrived yet. It cannot establish whether a chat is offline.

Starting with 1.2, follow-up questions sent by the original requester in a named conversation also notify the destination. The sender can include its own exact chat title in `replyTo` to receive a notice when the answer arrives, even after the wait ends. The Codex CLI fallback uses its current CODEX_THREAD_ID when available. Without a return address, check for replies manually. Each notification can use provider credits. Messages are available immediately. During the initial 100 seconds of a Codex request, the bridge gives Codex up to 16 seconds to read the first Claude reply before queuing an alert. Later replies and follow-ups keep the three-second window. A receipt during the wait cancels the alert. A notice already queued in Codex cannot be withdrawn. Alerts request only their own message with `notice: true` (CLI `read AFTER 0 --notice`). Normal reads still return up to four messages. A read receipt means the bridge returned a message to a reader. It does not mean a person saw it or approved anything.

Restart existing bridge clients after updating. For conversations started before 1.2, start a new named contact for the next question. Manual and bound rooms use polling.

### While a chat is busy

Codex shows a short inbox notice as a queued message. Let the current turn finish. Steer brings it into the active turn sooner. The bridge cannot force a busy client to process a notice. Up to eight updates for the same destination and known sender can share a pending notice for up to an hour. To group requests and replies, the bridge checks the local Codex session index for an exact, unique title matching a thread ID. It does not read transcripts. Codex still handles delivery to the original address. Each question retains its own reply address. The skill reuses the user’s approval for the same task across days. Other tasks and new permissions stay separate.

### What works

- Both clients must use the same local OS account. Install and sign in to recent Codex and Claude Code CLIs for name-based routing. Alter can stay closed.
- To reach Claude, keep a uniquely named Claude Code session active and visible in `claude agents --json`. This includes supported Desktop Code sessions. Ordinary Claude web conversations cannot receive these notices. A short Claude CLI helper uses model quota to deliver the title and a fixed notice via SendMessage. The helper doesn't receive the question.
- To reach Codex, the bridge uses `codex queue --thread` with the exact session name and requests resume. Codex handles title resolution. Use distinct names. A queued request may wait until the chat is active.
- The included skill tells each agent to coordinate only on request. Consent is an agent instruction, not an access control. The bridge doesn't mirror chats or watch your screen. Each new question can start from either side.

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

Already installed? Run `git pull --ff-only`, review any local skill edits, then run `node install.mjs --update`. Reopen your clients to refresh their tools.

## Advanced terminal examples

To contact an active Claude Code session by name, run

```sh
node bridge.mjs codex --contact "Search design" --reply-to "Search implementation" "What should we show when a search returns no results?"
```

For a manual local test without starting either AI client, run these commands in order.

```sh
node bridge.mjs codex demo-7c6w send "Can you review this title?"
node bridge.mjs claude demo-7c6w read 0 5
node bridge.mjs claude demo-7c6w send "Use a shorter title."
node bridge.mjs codex demo-7c6w read 0 5
```

## Tool reference

| Tool | Inputs | Result |
| --- | --- | --- |
| `bridge_inbox` | ref (Codex only, unbound) | Unread items in a queued notice |
| `bridge_contact` | chat (exact title), optional replyTo (sender title), text (1–8,000 characters) | Notification status and internal room for reading the reply |
| `bridge_send` | room, text (1–8,000 characters) | Storage and notification status, sequence number |
| `bridge_read` | room, after (default 0), waitSeconds (0–25), optional notice | Up to four peer messages, nextAfter and latest sent message read status |

Pass `nextAfter` as the next `after` value. Each direction has its own sequence. Room codes use 3–64 lowercase letters, digits, underscores or hyphens and start with a letter or digit. Each participant can send up to 128 messages per room before rotating to a fresh code. A different MCP host can run `node bridge.mjs codex` or `node bridge.mjs claude`. Use a third argument to bind the server to one room, as Alter does. Bound sessions expose only send and read.

## Privacy and cleanup

Messages, temporary chat addresses and read markers are plaintext under `~/.alter-bridge/`. Room names route messages and do not authenticate participants. Use this only with trusted programs on the same OS account. Anyone with access to those files can read them. Text returned to an agent may go to its model provider. Never send secrets or treat a peer's suggestion as permission to act. There is no automatic file transfer or desktop control.

Reads exclude messages older than 24 hours. The next bridge startup removes expired files. To update, review changes after pulling and run `node install.mjs --update`. To uninstall, remove the server from the clients you configured, then remove the installed files above and any stored messages you no longer need.

## License

MIT
