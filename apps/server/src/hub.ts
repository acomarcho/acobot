import type { ServerEvent } from '@acobot/shared';

type Socket = { send(data: string, options: { compress: boolean }): void };

// Keeps track of connected browsers and which chat each one has open.
export function createHub() {
  const sockets = new Map<Socket, string | null>();
  const chatOnly = new WeakSet<Socket>();
  // Older tabs and paired browsers only understand the original chat events.
  const groupUpdates = new WeakSet<Socket>();
  const artifactUpdates = new WeakSet<Socket>();
  const send = (socket: Socket, event: ServerEvent) => {
    if (event.type === 'artifacts' && !artifactUpdates.has(socket)) return;
    // Unless asked for each message, nothing is compressed. The server's threshold still leaves small ones alone.
    socket.send(JSON.stringify(event), { compress: true });
  };
  return {
    send,
    connected: () => sockets.size > 0,
    add(socket: Socket, remote: boolean, knows: { groups: boolean; artifacts: boolean }) {
      if (remote) chatOnly.add(socket);
      if (knows.groups) groupUpdates.add(socket);
      if (knows.artifacts) artifactUpdates.add(socket);
      sockets.set(socket, null);
    },
    remove: (socket: Socket) => sockets.delete(socket),
    open: (socket: Socket, chatId: string | null) => sockets.set(socket, chatId),
    opened: (socket: Socket) => sockets.get(socket),
    // A page has this chat open, whether or not anyone is at it.
    watching: (chatId: string) => [...sockets.values()].includes(chatId),
    toAll(event: ServerEvent) {
      for (const socket of sockets.keys()) {
        if ((event.type === 'automation' || event.type === 'automation-gone') && chatOnly.has(socket)) continue;
        if (event.type === 'groups' && !groupUpdates.has(socket)) continue;
        send(socket, event);
      }
    },
    toChat(chatId: string, event: ServerEvent) {
      for (const [socket, open] of sockets) if (open === chatId) send(socket, event);
    },
  };
}

export type Hub = ReturnType<typeof createHub>;
