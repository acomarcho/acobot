# Codex in acobot

Choose **Codex** in a new chat. The computer that owns the chat runs `codex app-server`
using its own installation, provider and login. The `codex` command needs to be on that
computer's service `PATH`. On a [paired machine](MACHINES.md), pick the machine first.

Pick a model, then reasoning and speed next to it. On a phone, press the model name to open
all of them, with the access setting, in one sheet. The choices come from that machine's
Codex. **Default** resets reasoning and **Standard** clears the speed tier. Switching models
drops unsupported choices. Set the default model in **Settings → Models**.
While Codex works, send a correction to steer it. If you change the model, reasoning or
speed first, your message waits for the current turn to finish so it can use your choices.

![Desktop chat with the reasoning levels open](docs/codex/desktop-picker.png)

<img src="docs/codex/mobile.png" width="300" alt="Phone message box"> <img src="docs/codex/mobile-picker.png" width="300" alt="Phone chat options">

## Working in a chat

- **Ask first** runs commands in a read-only sandbox, even with saved command rules.
  Review requests in the chat. Directory and network grants end with the current turn.
  **Full access** allows unsandboxed commands. Stop active work before switching.
- Type `$` for installed skills or `/` for commands and skills. Use `/plan` to toggle
  Plan mode, or `/plan task` to start planning. Answer questions in the chat.
- `/review` checks uncommitted changes. `/review branch` compares against a base branch.
  `/compact` summarizes context. Messages sent during either wait until it finishes.
- `/goal objective` sets a goal. Use `/goal` to check it, or `/goal pause`, `/goal resume`
  and `/goal clear` to control it.
- `/status` shows settings and context. `/subagents` lists workers in the live session.
  `/ps` lists background terminals. `/stop` stops those terminals. The Stop button
  interrupts the whole chat, including its background work.
- `/fork` in an idle chat starts a new chat with the earlier Codex context.

You can close the browser while workers, commands or same-chat timers run. Keep the
acobot server running. After a server restart, interrupted work is marked in the chat.
Send another message to continue the saved thread. For recurring tasks, use **Automations**.
