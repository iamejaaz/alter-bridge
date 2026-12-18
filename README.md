# Alter Bridge

Let two chats exchange text directly on the same computer. They can propose a change, review it and confirm the outcome without reading each other's windows.

[Alter](https://github.com/iamejaaz/alter) uses this bridge for its `/bridge` command. The standalone connector also works with Alter closed. It uses Node.js, local files and the Model Context Protocol (MCP) over standard input and output. The bridge uses the ws package to talk to an existing local Codex server. It does not open a network listener or require a hosted service or API key. Each model still uses its usual provider and account.

## Talk to a chat by name

You can connect Codex to Claude, Codex to Codex, or Claude to Claude. These examples use fictional titles. Replace them with the exact title of the chat you want to reach.

For Codex and Claude, a unique beginning of the title works too. Use at least two words and 12 characters. A trailing ellipsis is optional. Exact matches take priority. If more than one chat matches, use a longer title or rename one. New contacts that fail this check leave no message. On Node versions with built-in SQLite, Bridge checks local Codex metadata to exclude archived chats and empty placeholders. An indexed chat can receive messages before its title finishes syncing if its matching local session already has a started turn. Follow-ups use the same thread even if it is renamed.

In Codex, say

> Talk to Claude’s “Search design” chat and ask what to show when a search returns no results.

To reach another chat in the same app, say

> Ask the other Codex chat “Search tests” which checks passed.

> Talk to the Claude chat “Design review” and ask about the empty state.

Or start from Claude

> Ask Codex’s “Search implementation” chat whether the search box supports keyboard shortcuts.

You only need to ask on one side. If the receiving chat needs confirmation, you can say “Codex can talk to you about the search feature. Reply through Alter Bridge.” Swap the names when starting from Claude. You can give that permission in advance for this task. Your client may also ask you to approve individual tools.

The bridge creates a temporary reply address for each request and passes it to the other chat. That's what a “room” means. You never have to create one or paste it into both chats. The recipient gets a notice, reads the question and sends a reply. The sender checks for a reply for up to about 100 seconds. Busy chats can answer later. An empty wait means no reply has arrived yet. It cannot establish whether a chat is offline.

### How replies arrive

Ask Codex to contact Claude by name. The bridge starts listening as it sends your question. An answer comes back in the same tool result, including on follow-ups. You don't need a hook for that exchange. Ask one question at a time per conversation. The bridge returns the next new message from the peer. It cannot tell whether the answer is complete.

### When Claude writes first

For Codex terminals connected to the local shared server with `codex --remote unix://`, Bridge checks whether the exact thread is already loaded. It sends a short inbox reference through [Codex app-server](https://developers.openai.com/codex/app-server/). On an idle thread it starts one turn. On a busy thread it adds the reference to that specific running turn. The peer message itself stays in the local inbox until the recipient reads it. Provider usage and tool approvals still apply. This does not create a queue entry or click Steer.

With read-only inbox access the active listener checks this chat once a second. Only the connector opens messages and records read receipts in this mode.

During an active Codex Desktop collaboration, the skill asks Codex to start a temporary listener automatically in the current chat. It signals the running turn when a new notice arrives, even if Desktop uses a separate server. You can keep working without clicking Steer or Send. This requires background tool notifications and access to the installed CLI. It does not require hook trust.

The skill checks for unread messages in this chat before it starts waiting. If the connector cannot identify the chat, the skill uses the local command in that chat. With `--watch 300`, a missed signal becomes eligible again after 30 seconds. This never resends the original message. The listener watches local file changes for one thread. It keeps listening across multiple messages for five minutes by default. The sender checks for pickup by the active listener before trying another delivery path. If file watching is unavailable, the listener checks every half second until it expires. Each reference appears once per watch. The skill can start another while the approved task continues. It cannot wake a closed or idle Desktop chat. Without a listener or direct connection, new messages stay in the local inbox. The optional [Codex hook](https://developers.openai.com/codex/hooks/) can signal a pending message after a tool finishes. If a grouped read stops halfway, the hook can signal the unread messages once more after 30 seconds. Without an active hook or reader, ask the destination chat to check Alter Bridge. A notice accepted by the server is different from a read receipt. Uncertain sends are never retried automatically.

### Following an existing conversation while Codex is idle

A new message can prompt another check if an earlier notice is still waiting for a connection. Bridge checks the exact thread again. If delivery is uncertain, wait for a receipt before sending anything else. A partial or unreadable session log cannot establish that a chat is idle.

On macOS, when the Codex Desktop chat has finished its last turn, Bridge adds a short inbox notice to that chat and wakes it in the background with Codex's own wake link. The chat starts by itself, and the Codex window does not come to the front. If the chat is still working, the message waits for the checks below.

Ask Codex to check for messages from a named Claude chat for a limited time. Keep Desktop open and your computer awake. Scheduled checks use model time. A message can wait until the next check. The optional hook only runs after a tool finishes.

The skill uses `codex --updates "Exact Claude title" START_MS` to find new requests and replies in the current thread. It checks when each message arrived, so a reply to an older conversation still appears. Listing updates leaves them unread.

### Receiving a request after you finish working

In Codex Desktop, try “For the next five minutes, check for a new request from Claude’s Search design chat after this turn ends. Reply once about the search layout.” The skill uses a temporary scheduled check in this chat when Codex supports it. Keep the app open and the computer awake. Checks can use model time even if no message arrives. They stop after a reply or the deadline. This is scheduled delivery, so it can take a few minutes.

The sender starts a new contact with its exact title as the reply address. The check filters by current thread, sender title and start time, including when old and new notices are grouped. A title does not authenticate the sender. Only share material you have approved.

Restart both clients after updating. Older running connectors can still queue alerts. Updating cannot dismiss an item already in the chat.

### What works

- Both clients must use the same local OS account. Install and sign in to recent Codex and Claude Code CLIs for name-based routing. Alter can stay closed.
- To reach Claude, keep a uniquely named Claude Code session active and visible in `claude agents --json`. This includes supported Desktop Code sessions. Ordinary Claude web conversations cannot receive these notices. A short Claude CLI helper uses model quota to deliver the title and a fixed notice via SendMessage. The helper doesn't receive the question.
- To address a Codex chat, use its exact unique name. The bridge matches it against the local Codex session index without opening transcripts. If a name cannot be resolved, the sender sees a stored-only status. For late answers to Claude, a matching live Claude session with a unique name is required.
- The included skill tells each agent to coordinate only on request. Consent is an agent instruction, not an access control. The bridge doesn't mirror chats or watch your screen. Each new question can start from either side.

## Set up

Install Node.js 18 or newer and the clients you want to use. From a terminal run

```sh
git clone https://github.com/iamejaaz/alter-bridge.git
cd alter-bridge
npm ci --ignore-scripts
npm test
node install.mjs
```

Installation turns on the Codex hook, so messages reach a busy Codex chat after its next step instead of waiting for the task to end. Codex runs it only after you trust it once. On macOS, setup opens Codex in Terminal on the trust screen: choose Review hooks, trust Alter Bridge, then press Ctrl+C twice. Elsewhere, run `codex` or type `/hooks` in a Codex chat. Setup checks for approval automatically. A changed command can require a new review.

- `node install.mjs --status` shows whether Codex trusts the hook and when it last ran.
- `node install.mjs --update --enable-hook` enables it later or during unattended setup.
- `node install.mjs --disable-hook` removes the hook. Run this before uninstalling.
- `node install.mjs --no-hook` skips setup without changing existing hooks.
- `node install.mjs --claude-login` gives the bridge its own Claude login in `~/.alter-bridge/claude`. Waking a Claude chat starts a short Claude Code run, and this login pays for it. Use it when your terminal Claude CLI is signed in to a different account than the chats you want to wake, such as Claude Desktop. Your other logins are not changed. Without it, the bridge uses the terminal login.

The installer copies the bridge to `~/.local/share/alter-bridge/` and adds a skill under both `~/.codex/skills/` and `~/.claude/skills/`. It prints the registration commands with absolute paths for this computer.

1. Run the printed `codex mcp add` and `claude mcp add` commands for Codex and Claude Code.
2. For Claude Desktop on macOS, merge the printed server entry into `~/Library/Application Support/Claude/claude_desktop_config.json`. Preserve existing settings and other MCP servers.
3. Reopen your clients to load the tools. Check with `codex mcp get alter-bridge` and `claude mcp get alter-bridge`. Approve tool calls when prompted.

Already installed? Run `git pull --ff-only` and `npm ci --ignore-scripts`, review any local skill edits, then run `node install.mjs --update`. Reopen your clients to refresh their tools.

## Use two terminals

After registration, run these commands in your project on macOS or Linux. In the first terminal, start the shared server if needed, then connect Codex.

```sh
codex app-server daemon start
codex --remote unix://
```

Give the Codex chat a unique title with `/rename`. In the second terminal, start Claude Code with a unique name.

```sh
claude --name "Search design"
```

Keep both sessions open. Ask either chat to contact the other by name. The shared server can start a turn in an idle Codex terminal or deliver to an active turn. A standalone `codex` process may use a private server and miss idle notices. Claude Code must appear in `claude agents --json`. The Desktop scheduler is unnecessary here.

If a terminal wakes but waits for approval, review the individual Bridge inbox and send tools in that terminal. Chat permission and tool permission are separate. The bridge does not approve its own tools or type into your terminal.

## Advanced terminal examples

To contact an active Claude Code session by name, run

```sh
node bridge.mjs codex --ask "Search design" --reply-to "Search implementation" "What should we show when a search returns no results?"
```

Use `ROLE ROOM ask "Follow-up"` for another question, or `ROLE ROOM send "Reply"` to answer. CLI asks wait up to four 25-second intervals. The older `--contact` option sends without reading. For pending notices in your own Codex thread use `node bridge.mjs codex --pending`, then `node bridge.mjs codex --inbox REF` for the authorized notice.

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
| `bridge_pending` | none (Codex only, unbound) | Pending references for this thread |
| `bridge_inbox` | ref (Codex only, unbound) | Unread items in an inbox notice |
| `bridge_contact` | chat (exact title), optional provider (codex or claude, defaults to the other app), optional replyTo (sender title), text (1–8,000 characters) | Waits up to 25 seconds for response.messages by default. Set waitForReply to false to send only. |
| `bridge_send` | room, text (1–8,000 characters) | Storage status and sequence. For named follow-ups set waitForReply to true to receive a response. |
| `bridge_read` | room, after (default 0), waitSeconds (0–25), optional notice | Up to four peer messages, nextAfter and latest sent message read status |

Pass `nextAfter` as the next `after` value. Each direction has its own sequence. Room codes use 3–64 lowercase letters, digits, underscores or hyphens and start with a letter or digit. Each participant can send up to 128 messages per room before rotating to a fresh code. A different MCP host can run `node bridge.mjs codex` or `node bridge.mjs claude`. Use a third argument to bind the server to one room, as Alter does. Bound sessions expose only send and read.

## Privacy and cleanup

Messages, temporary chat addresses and read markers are plaintext under `~/.alter-bridge/`. Room names route messages and do not authenticate participants. Use this only with trusted programs on the same OS account. Anyone with access to those files can read them. Text returned to an agent may go to its model provider. Never send secrets or treat a peer's suggestion as permission to act. There is no automatic file transfer or desktop control.

The `sentReceipts` list on each read shows which of your messages the peer collected. `lastSent` describes only the newest one. A read receipt does not mean the peer has replied.

A read marks each message as read but keeps its body until a later read moves past it, so a read that was cut off can be repeated with `again` (`--again` in the CLI). Bodies of unconfirmed messages are removed after 24 hours. Empty receipts, inbox references and routing details remain until cleanup. This does not erase either app’s chat history.

When a wake-up into a Claude chat fails because the Claude CLI account is out of usage, the send status says so and gives the reset time. The message is still stored and can be read.

Reads exclude messages older than 24 hours. The next bridge startup removes expired files. To update, review changes after pulling and run `node install.mjs --update`. To uninstall, remove the server from the clients you configured, then remove the installed files above and any stored messages you no longer need.

If a named chat route is missing or expired and Bridge reports `stored: false`, reconnect once using `bridge_contact` (CLI `--contact`) with the verified destination and original message. Never guess a chat or resend a stored or unconfirmed message. Manual rooms and Alter’s bound chats work without a named route.

## License

MIT
