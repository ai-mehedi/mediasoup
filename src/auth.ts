import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import type { IceServer } from './protocol.js';

export const RoomIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'roomId: 1-64 chars of A-Z a-z 0-9 _ -');

export const ClaimsSchema = z.object({
  /** Your app's user id. One connection per user per room. */
  sub: z.string().min(1).max(128),
  roomId: RoomIdSchema,
  name: z.string().min(1).max(64),
  avatar: z.string().max(512).nullish(),
  role: z.enum(['host', 'admin', 'user']).default('user'),
  /**
   * Seats managed by your own backend: true = may send mic/camera without taking a partyrtc seat,
   * false = may never send. Leave it out to use partyrtc's seats.
   */
  publish: z.boolean().optional(),
});
export type Claims = z.infer<typeof ClaimsSchema>;

export function verifyToken(token: string): Claims {
  const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  return ClaimsSchema.parse(payload);
}

export interface MintInput {
  userId: string;
  roomId: string;
  name: string;
  avatar?: string | null;
  role?: 'host' | 'admin' | 'user';
  publish?: boolean;
  ttlSec?: number;
}

/** Your app backend can do the same thing with any JWT library and the shared JWT_SECRET. */
export function mintToken(input: MintInput): string {
  const claims = ClaimsSchema.parse({
    sub: input.userId,
    roomId: input.roomId,
    name: input.name,
    avatar: input.avatar ?? null,
    role: input.role ?? 'user',
    ...(input.publish === undefined ? {} : { publish: input.publish }),
  });
  return jwt.sign(claims, config.jwtSecret, { algorithm: 'HS256', expiresIn: input.ttlSec ?? 6 * 3600 });
}

/** Time-limited TURN credentials for coturn's `use-auth-secret` mode (TURN REST API). */
export function iceServersFor(userId: string): IceServer[] {
  if (config.turn.urls.length === 0) return [];
  if (!config.turn.secret) return [{ urls: config.turn.urls }];
  const username = `${Math.floor(Date.now() / 1000) + config.turn.ttlSec}:${userId}`;
  const credential = crypto.createHmac('sha1', config.turn.secret).update(username).digest('base64');
  return [{ urls: config.turn.urls, username, credential }];
}
