import type { ServerEvent } from '@acobot/shared';

type Socket = { send(data: string): void };

// Keeps track of connected browsers and which chat each one has open.
export function createHub() {
  const sockets = new Map<Socket, string | null>();
  const chatOnly = new WeakSet<Socket>();
  // Older tabs and paired browsers only understand the original chat events.
  const groupUpdates = new WeakSet<Socket>();
  const artifactUpdates = new WeakSet<Socket>();
  // Pages that are open with nobody at them.
  const away = new WeakSet<Socket>();
  const send = (socket: Socket, event: ServerEvent) => {
    if (event.type === 'artifacts' && !artifactUpdates.has(socket)) return;
    socket.send(JSON.stringify(event));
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
    // A page has this chat open.
    watching: (chatId: string) => [...sockets.values()].includes(chatId),
    away: (socket: Socket, gone: boolean) => void (gone ? away.add(socket) : away.delete(socket)),
    // A page has this chat open and someone is at it.
    attended: (chatId: string) => [...sockets].some(([socket, open]) => open === chatId && !away.has(socket)),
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
