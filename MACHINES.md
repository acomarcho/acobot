# Pair two Acobot installations

Run Acobot on both computers. Linux and WSL work. Each Acobot service account needs `ssh` and
`curl`, and must already be able to SSH into the other account without prompts. Use known SSH
hosts with Unix socket forwarding enabled. Tailscale addresses work; no extra port is exposed.

Only link computers you trust with each other's chats, files and command execution. Anyone with
access to one Acobot UI can use the paired chats. Restrict ordinary access to both installations.

## Settings or CLI

In **Settings → Machines**, enter the destination SSH host and the SSH name the destination
uses to reach this computer. The return name defaults to this computer's hostname.
Alternatively, from the checkout or `~/acobot-stable`:

```sh
scripts/acobot machines pair --ssh work-laptop --back my-vm
scripts/acobot machines list
scripts/acobot machines status
scripts/acobot machines disconnect MACHINE_UUID
```

The CLI returns JSON. Use `ACOBOT_PORT` for a local port other than 5375 and `--port` on
`pair` if the remote port differs. Pair once. Each side remembers the other in
`~/.acobot/links-PORT/machines.json` and reconnects over SSH on restart. No keys are copied.
Disconnect before changing SSH aliases. Disconnect removes the local link even when the other side is offline. Remove a stale offline
entry on the other computer too. Disconnecting Acobot does not revoke SSH access.

## Run a chat

Choose the machine on a new chat **before attaching files**. Pick OpenCode or Claude Code and
a model available there. Open an existing chat to continue on its original machine. Search covers
connected chats; uploads, approvals, stop and file previews go to the chat's owner. Each owner keeps
its database, models and bot memory. If a computer sleeps, its chats disappear until it reconnects.
If delivery is uncertain, check the chat before sending again.

For agent handoffs, ask “Have work-laptop check the latest commit with Claude Code and reply here.”
The agent uses `list_machines`, then `start_chat` with a `machine` and optional `engine`, or
`list_chats` with a `machine` to find an existing chat. `send_message` takes the complete
`machineUUID:chatUUID` address, including for replies. `delete_chat` takes the same address. Remote chats need matching access. Only
direct pairs are listed; a third machine requires a separate link.

## Group related chats

Ask “Group the database experiments on work-laptop under Storage, including the coordinator.”
OpenCode and Claude Code can both manage groups. Each group lives on one machine; two groups
with the same name on different machines stay separate. Use the same `machine` for `list_groups`,
`create_group`, `rename_group`, `move_chat`, `remove_chat_from_group`, `delete_group` and
`start_chat` with a `group`. Pass remote chats as full `machineUUID:chatUUID` addresses in `chats`.

Deleting a group keeps its chats at the top level. Explicitly asking to delete the chats too
(`deleteChats: true`) stops and deletes all members, including the calling chat last if it belongs
to that group.
