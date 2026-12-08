import type { Server as IoServer } from 'socket.io';
import { Room } from './Room.js';

const rooms = new Map<string, Room>();
const creating = new Map<string, Promise<Room>>();

export async function getOrCreateRoom(id: string, io: IoServer): Promise<Room> {
  const existing = rooms.get(id);
  if (existing && !existing.closed) return existing;
  let pending = creating.get(id);
  if (!pending) {
    pending = Room.create(id, io, (room) => {
      if (rooms.get(room.id) === room) rooms.delete(room.id);
    })
      .then((room) => {
        rooms.set(id, room);
        return room;
      })
      .finally(() => creating.delete(id));
    creating.set(id, pending);
  }
  return pending;
}

export function getRoom(id: string): Room | undefined {
  return rooms.get(id);
}

export function allRooms(): Room[] {
  return [...rooms.values()];
}
