# acobot

Use the same chats from the web app, a terminal, an MCP client or an agent working inside acobot. The server runs in the background under your own account on Linux or macOS.

## Install

Run as your own user, with Node.js 24 or newer and npm.

- **Linux or WSL**: systemd and a user session. Your account needs permission to enable lingering, which lets user services run at boot and after you log out.
- **macOS**: be logged in at the screen. See [On macOS](#on-macos) for how it differs.

```sh
npx acobot@latest install
acobot status
```

The installer sets up and starts a user service named `acobot-stable`. The UI is at http://127.0.0.1:5375 by default. It installs a command in a writable bin directory on your PATH, preferring `~/.local/bin`. If none is available, add `~/.local/bin` to PATH. The service uses the Node executable and PATH available at install time. Reinstall after removing a Node version.

Install and sign into at least one engine on the machine that runs the chat. Use [Codex](https://github.com/acomarcho/acobot/blob/main/CODEX.md) or Claude Code on PATH, or OpenCode 2 at `~/.opencode/bin/opencode`. Set `OPENCODE_BIN` in `~/.acobot/env` for a different location. Run `acobot restart` after changing service settings.

Upgrading from `scripts/stable.sh` uses the same service name, port, `~/.acobot/env`, database, bots, schedules and paired machines. The old checkout stays on disk. If you set a relative `ACOBOT_DB`, keep that directory in place. Fresh installs resolve relative paths from your home directory. Stop any older standalone server using the port first. Restarting interrupts active work. Finish it first.

```sh
acobot update
acobot restart
acobot logs
acobot uninstall
```

Uninstall removes the managed service, command and installed release. It keeps your data under `~/.acobot` and leaves account-wide lingering alone. Set `ACOBOT_PORT` for the first install or to direct client calls to another port. Lifecycle commands always use the stable service. To change its port, set `ACOBOT_PORT` in `~/.acobot/env` and restart. Machine links are stored per port.

To back up `~/.acobot/acobot.db`, use SQLite's backup or stop acobot first. Do not copy only `acobot.db` while acobot runs, because the newest saves are in `acobot.db-wal` next to it.

### On macOS

The service is a launchd agent, `~/Library/LaunchAgents/acobot-stable.plist`. The commands are the same as on Linux.

- It starts when you log in and stops when you log out. It does not start at boot before that. It runs in your login session because Claude Code keeps its login in your keychain.
- While the Mac sleeps, chats and schedules wait. Keep it awake for work that has to finish.
- The log is `~/Library/Logs/acobot-stable.log`. macOS does not trim it. `acobot uninstall` leaves it in place.
- launchd cannot read `~/.acobot/env`, so the server reads it when it starts. Anything in it wins over the service's own settings, as on Linux. Settings that Node itself reads before it runs any code, like `NODE_OPTIONS`, have no effect there.
- The service names one Node version. Install again after removing or upgrading it, for example with `brew upgrade node`.
- macOS may ask whether `node` can use Desktop, Documents or Downloads when a chat first works there.

## Chats

```sh
acobot --help
acobot threads create --help
acobot models list --engine codex
acobot bots list
acobot threads create "Investigate this bug"
acobot threads list
acobot threads read CHAT
acobot threads send CHAT "Continue working"
acobot threads wait CHAT --timeout 60
acobot threads search "bug"
acobot threads rename CHAT "Investigation"
acobot threads stop CHAT
acobot threads delete CHAT
```

`--json` writes a single JSON value to stdout. Errors go to stderr with a nonzero exit code. For example, with jq installed you can start work and read the result without a browser.

```sh
chat=$(acobot threads create "Run the tests" --engine codex --json | jq -er .chat)
acobot threads wait "$chat" --timeout 120 --json | jq '{status, items}'
```

Read shows live progress and the latest 48 entries. Pass the returned `before` timestamp to `--before` for earlier pages. Use `--limit N` for a short history or `--around ITEM` with a search hit to get that item in full. Wait follows background work until the chat is idle or needs input. It times out after 30 seconds by default and leaves work running. Inspect the returned items for replies or errors. A `needs` status leaves the question or approval for a person in acobot. For a live Codex session, `acobot threads wake CHAT "Check again" --after-seconds 60` schedules one wake. Stopping the session cancels it.

New chats use the target's selected engine and model. Override with `--engine`, `--model`, `--reasoning`, `--speed` and `--bot-id`. Use the IDs returned by models and bots. CLI and MCP default to Ask first even when the UI default is Full access. Add `--access full` only for a trusted caller. Ask first cannot modify Full access chats or schedules. Remote changes require matching access.

## Web app

Chats are on the left. Hover a chat to pin or delete it, or swipe it left on a phone. `Ctrl K` (`⌘ K` on a Mac) searches chats and messages, and also starts a new chat, opens Automations or Settings and switches the theme. Point at an icon to see its name.

With paired machines, the filter icon next to the tabs shows the chats and groups of the machines you pick. It starts on all of them and is remembered on each device. A new chat then starts on a machine you picked, and search still covers every machine.

The mark at the end of a row says how the chat is doing: a turning ring while it works, a dashed ring while only background tasks run, an amber circle when it needs an answer or approval, a red triangle when it failed and a blue dot when it has something new. A group shows the most urgent mark in it.

Click a link in a reply to see where it goes, copy it or open it. `Ctrl` + click (`⌘` + click on a Mac) opens it in a new tab right away.

The message box shows the engine, model, reasoning and access of the chat. Codex adds speed. On a phone these are behind the model name. The goal and background tasks sit on top of the box. A running command or subagent can be stopped there, and pressing one shows the whole command. Settings has a page each for General, Models, Bots, Dictation and Machines.

## Notifications

A phone or computer can get a notification when a chat finishes, fails, or needs an answer or approval, and when an automation could not start. They arrive with acobot closed. Pressing one opens its chat.

1. Open acobot over HTTPS. On a tailnet run `tailscale serve --bg --https=5375 5375` once on the acobot machine and use `https://MACHINE.TAILNET.ts.net:5375`.
2. On an iPhone or iPad (16.4 or later), first open that address in Safari, choose **Share → Add to Home Screen**, and open acobot from there. Safari itself cannot do this. On Android, installing the app is optional.
3. Turn on **Settings → General → Notifications** and allow it. A first notification shows that it works.

Each device has its own switch. A chat you are at waits: touch it after it finished and nothing is sent, leave it untouched for a minute and your devices hear about it. A chat you stopped does not notify, nor does the end of one that only other chats write to. Chats on a paired machine notify through that machine's own address.

Notifications go through the push service of the browser's maker (Google, Apple or Mozilla), so the acobot machine needs internet access. They are encrypted for your device, and the service cannot read them. The phone does not have to be on the tailnet to get one, only to open the chat. The key and the list of devices are in `~/.acobot/push-PORT.json`, which only your account can read. Deleting that file turns every device off. After changing the port or address, turn it on again on each device.

## On a bad connection

After one visit the app opens without a connection, on the chat list and chat that were on screen when you left it. This needs HTTPS, as under Notifications. It reconnects by itself, and right away when you come back to it or the phone changes network. Sending still needs the connection.

`pnpm --filter @acobot/web build && pnpm --filter @acobot/web test:reconnect` cuts the network under the real app in Chrome in eight ways and times how long it takes to recover. It takes about half a minute. Add part of a case's name to run only that one.

## Artifacts

Ask a bot for an HTML page and it appears in the chat as a card. Click it to open the page next to the chat, or over the whole screen on a phone. Point at any element, or hold a finger on it, and write what should change. Comments wait in a queue until you send them all to the chat as one message. The page then updates in place. See [Artifacts](https://github.com/acomarcho/acobot/blob/main/ARTIFACTS.md) for what counts as one and what the agent receives.

## Machines, groups and automations

[Pairing](https://github.com/acomarcho/acobot/blob/main/MACHINES.md) requires trusted, non-interactive SSH and curl in both directions. Update both machines to use the new commands. The CLI and MCP use the same saved direct pairs as the UI.

```sh
acobot machines pair --ssh workstation --back laptop
acobot machines list
acobot machines status
acobot threads list --machine workstation
acobot threads create --machine workstation "Run the tests"
acobot groups create "Checks" --machine workstation
acobot groups move GROUP CHAT1,CHAT2 --machine workstation
acobot groups list --machine workstation
acobot machines disconnect workstation
acobot automations create "Summarize changes" --cron "0 9 * * 1-5"
acobot automations create "Check the build" --cron "0 */6 * * *"
acobot automations edit ID --on false
acobot automations list
acobot automations delete ID
```

Keep the complete `machineUUID:chatUUID` address returned as `chat` for future calls. Groups belong to one machine. Use `--group GROUP` at creation to start inside one. Deleting a group keeps its chats unless you explicitly use `--delete-chats true`. Add `--machine` to an `automations` command for a schedule on that machine. Machine administration stays local. After an uncertain delivery, read the target before retrying.

A schedule is a cron expression with five fields: minute, hour, day of month, month and day of week (Sunday is 0 or 7). The web app writes it for you, or takes one you type.

| Expression      | Runs                           |
| --------------- | ------------------------------ |
| `0 9 * * 1-5`   | Weekdays at 9:00               |
| `0 * * * *`     | Every hour                     |
| `0 */6 * * *`   | At 0:00, 6:00, 12:00 and 18:00 |
| `15 9-17 * * *` | Every hour from 9:15 to 17:15  |

It follows the clock of the machine acobot runs on, so an interval does not count from when you saved it. acobot looks once a minute. Runs missed while the server was off are skipped. When a run is held up, for example while a laptop sleeps, it runs once afterwards. When the clock is put forward, a time that is jumped over runs an hour later. When it is put back, the hour that comes twice counts once.

## MCP

Configure a standard stdio server in your MCP client. It starts a small client of the running service. No web session is needed.

```json
{ "mcpServers": { "acobot": { "command": "acobot", "args": ["mcp"] } } }
```

The client discovers tools including `list_machines`, `list_models`, `start_chat`, `send_message`, `wait_chat`, `search_chats` and `read_chat`. Pass `machine` for remote work. Results are JSON in MCP text content. Failures set `isError`. Set the client timeout above the requested wait.

Only trusted clients should have access to your conversations. Add `"--access","full"` to the server arguments to allow Full access work and expose `pair_machine` and `disconnect_machine`. Tool arguments cannot raise this setting. Full access allows unsandboxed commands. Keep the HTTP service private.

### Over HTTP

For clients that only connect to a URL, the running service has the same tools at `/mcp`, using the Streamable HTTP transport. Nothing else needs to be started.

- On the same machine: `http://127.0.0.1:5375/mcp`
- From another device on your tailnet: `https://MACHINE.TAILNET.ts.net:5375/mcp`, after running `tailscale serve --bg --https=5375 5375` on the acobot machine. The service itself only listens on localhost.

Settings go in `~/.acobot/env`. Run `acobot restart` after a change.

| Setting             | Default | What it does                                                                                                                             |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ACOBOT_MCP_KEY`    | none    | Clients must send this key as `Authorization: Bearer KEY`.                                                                               |
| `ACOBOT_MCP_ACCESS` | `ask`   | `full` allows Full access work and adds `pair_machine` and `disconnect_machine`, making 26 tools instead of 24. Clients cannot raise it. |

**Without a key**, anyone who can reach the address can use the tools. That suits a tailnet where you trust every device. **With a key**, `/mcp` answers 401 unless the key matches. Create one with `openssl rand -hex 32`. The key covers `/mcp` only. The web app and its API stay open to everyone who can reach the service, so keep it off the public internet either way.

Try it with curl. Leave out the `authorization` line if you have not set a key.

```sh
mcp() {
  curl -sS http://127.0.0.1:5375/mcp \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -H "authorization: Bearer $ACOBOT_MCP_KEY" \
    -d "$1"
}
mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
mcp '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

Each reply is an `event: message` line, then a `data:` line with the JSON. There are no sessions, so no `Mcp-Session-Id` is sent or needed.

## Release

Bump `version` in the root `package.json`, merge it, then run `pnpm release` from an up-to-date, clean `main` after `npm login`. It runs typecheck and tests, builds the package into `dist/acobot` with `pnpm package`, publishes it to npm and tags the commit as `v<version>`. npm never takes the same version twice. Run `pnpm release --dry-run` on any branch to build and list the files without publishing. The workspace root is marked private so npm only publishes the built package.

## License

MIT. See [LICENSE](LICENSE).
