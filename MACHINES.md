# Pair two acobot installations

Run acobot on both computers. Linux, WSL and macOS work. On a Mac, turn on
**System Settings → General → Sharing → Remote Login**. Each acobot service account needs `ssh` and
`curl`, and must already be able to SSH into the other account without prompts. Use known SSH
hosts with Unix socket forwarding enabled. Tailscale addresses work; no extra port is exposed.

Only link computers you trust with each other's chats, files and command execution. Anyone with
access to one acobot UI can use the paired chats. Restrict ordinary access to both installations.

## Settings or CLI

In **Settings → Machines**, enter the destination SSH host and the SSH name the destination
uses to reach this computer. The return name defaults to this computer's hostname.
With the [installed CLI](README.md), use the commands below. From a checkout, use `node apps/server/src/cli.ts` instead of `acobot`.

```sh
acobot machines pair --ssh work-laptop --back my-vm --json
acobot machines list --json
acobot machines status --json
acobot machines disconnect MACHINE_UUID --json
```

Use `--json` for scripts. Use `ACOBOT_PORT` for a local port other than 5375 and `--port` on
`pair` if the remote port differs. Pair once. Each side remembers the other in
`~/.acobot/links-PORT/machines.json` and reconnects over SSH on restart. No keys are copied.
Disconnect before changing SSH aliases. Disconnect removes the local link even when the other side is offline. Remove a stale offline
entry on the other computer too. Disconnecting acobot does not revoke SSH access.

## Run a chat

Choose the machine on a new chat **before attaching files**. Pick OpenCode, Codex or Claude Code and
a model available there. Open an existing chat to continue on its original machine. Search covers
connected chats; uploads, approvals, stop and file previews go to the chat's owner. Each owner keeps
its database, models and bot memory. If a computer sleeps, its chats disappear until it reconnects.
If delivery is uncertain, check the chat before sending again.

For agent handoffs, ask “Have work-laptop check the latest commit with Claude Code and reply here.”
The agent uses `list_machines`, then `start_chat` with a `machine` and optional `engine`, or
`list_chats` with a `machine` to find an existing chat. `send_message` takes the complete
`machineUUID:chatUUID` address, including for replies. `read_chat`, `rename_chat` and `delete_chat` take the same address, and `search_chats` takes a `machine`.
Changing a remote chat needs matching access. Only
direct pairs are listed; a third machine requires a separate link.

## Automations

Ask “Schedule a daily disk check on work-laptop.” `list_automations`, `create_automation`, `edit_automation` and
`delete_automation` take a `machine`, and so do the `acobot automations` commands (`--machine work-laptop`). The
schedule lives on that machine, follows its clock and uses its bot. If it lacks the calling chat's model, it uses its
own default. Changing one needs matching access. Both machines need an acobot version with this feature.

## Group related chats

Ask “Group the database experiments on work-laptop under Storage, including the coordinator.”
OpenCode, Codex and Claude Code can manage groups. Each group lives on one machine; two groups
with the same name on different machines stay separate. Use the same `machine` for `list_groups`,
`create_group`, `rename_group`, `move_chat`, `remove_chat_from_group`, `delete_group` and
`start_chat` with a `group`. Pass remote chats as full `machineUUID:chatUUID` addresses in `chats`.

Deleting a group keeps its chats at the top level. Explicitly asking to delete the chats too
(`deleteChats: true`) stops and deletes all members, including the calling chat last if it belongs
to that group.
