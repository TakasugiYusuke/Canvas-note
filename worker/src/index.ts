import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  type CreateRoomResponse,
  type RoomStatusResponse,
} from '../../src/types/realtimeSync';
import { SyncRoom } from './syncRoom';

export { SyncRoom };

export interface Env {
  SYNC_ROOM: DurableObjectNamespace;
  ALLOWED_ORIGINS: string;
}

const ROOM_LIFETIME_MS = 3 * 60 * 60 * 1000;
const MAX_ROOM_CODE_ATTEMPTS = 6;
const ROOM_CODE_PATTERN = new RegExp(`^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`);

/**
 * 第1段階では匿名一時セッション（null）を返す。
 * 第2段階では同期パスフレーズから固定 ownerId、第3段階では JWT からユーザー別 ownerId を返す。
 */
export async function resolveOwnerId(_request: Request, _env: Env): Promise<string | null> {
  return null;
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  const allowed = env.ALLOWED_ORIGINS.split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (!allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...headers,
    },
  });
}

function withHeaders(response: Response, extra: Record<string, string>): Response {
  const keys = Object.keys(extra);
  if (keys.length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function generateRoomCode(): string {
  const bytes = new Uint8Array(ROOM_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

function getRoomStub(env: Env, roomCode: string): DurableObjectStub {
  const id = env.SYNC_ROOM.idFromName(roomCode);
  return env.SYNC_ROOM.get(id);
}

async function handleCreateRoom(env: Env, cors: Record<string, string>): Promise<Response> {
  for (let attempt = 0; attempt < MAX_ROOM_CODE_ATTEMPTS; attempt += 1) {
    const roomCode = generateRoomCode();
    const hostToken = crypto.randomUUID();
    const createdAt = Date.now();
    const expiresAt = createdAt + ROOM_LIFETIME_MS;

    const stub = getRoomStub(env, roomCode);
    const initResponse = await stub.fetch('https://sync-room.internal/internal/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomCode, hostToken, createdAt, expiresAt }),
    });

    if (initResponse.status === 409) continue;
    if (!initResponse.ok) {
      return jsonResponse({ error: 'Failed to initialize room' }, 500, cors);
    }

    const body: CreateRoomResponse = { roomCode, hostToken, expiresAt };
    return jsonResponse(body, 201, cors);
  }

  return jsonResponse({ error: 'Failed to allocate room code' }, 500, cors);
}

function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get('Upgrade');
  return upgrade !== null && upgrade.toLowerCase() === 'websocket';
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    await resolveOwnerId(request, env);

    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      return handleCreateRoom(env, cors);
    }

    const statusMatch = /^\/api\/rooms\/([^/]+)$/.exec(url.pathname);
    if (statusMatch && request.method === 'GET') {
      const roomCode = statusMatch[1];
      if (!ROOM_CODE_PATTERN.test(roomCode)) {
        const notFound: RoomStatusResponse = { exists: false, joinable: false };
        return jsonResponse(notFound, 200, cors);
      }
      const stub = getRoomStub(env, roomCode);
      const response = await stub.fetch('https://sync-room.internal/internal/status', {
        method: 'GET',
      });
      return withHeaders(response, cors);
    }

    const wsMatch = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
    if (wsMatch && request.method === 'GET') {
      if (!isWebSocketUpgrade(request)) {
        return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426, cors);
      }
      const roomCode = wsMatch[1];
      if (!ROOM_CODE_PATTERN.test(roomCode)) {
        return jsonResponse({ error: 'Room not found' }, 404, cors);
      }
      const stub = getRoomStub(env, roomCode);
      const response = await stub.fetch(request);
      if (response.status === 101) return response;
      return withHeaders(response, cors);
    }

    return jsonResponse({ error: 'Not found' }, 404, cors);
  },
};
