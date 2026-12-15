import { DurableObject } from 'cloudflare:workers';
import type {
  RealtimeMessage,
  RealtimeRole,
  RoomStatusResponse,
} from '../../src/types/realtimeSync';
import type { Env } from './index';

interface RoomMeta {
  roomCode: string;
  hostToken: string;
  guestToken: string | null;
  createdAt: number;
  expiresAt: number;
  closed: boolean;
}

interface SocketAttachment {
  role: RealtimeRole;
  token: string;
}

interface InitRoomBody {
  roomCode: string;
  hostToken: string;
  createdAt: number;
  expiresAt: number;
}

type ErrorCode = Extract<RealtimeMessage, { type: 'error' }>['code'];

const META_KEY = 'meta';
const MAX_MESSAGE_BYTES = 1_000_000;
const DISCONNECT_CLEANUP_MS = 10 * 60 * 1000;
const RELAY_MESSAGE_TYPES = new Set([
  'snapshot',
  'request_snapshot',
  'history_op',
  'page_op',
  'meta_op',
  'camera',
]);

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function sendMessage(ws: WebSocket, message: RealtimeMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Socket is already closed or closing; nothing else to do.
  }
}

function sendError(ws: WebSocket, code: ErrorCode, message: string): void {
  sendMessage(ws, { type: 'error', code, message });
}

function closeSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Socket is already closed.
  }
}

function getAttachment(ws: WebSocket): SocketAttachment | null {
  const attachment = ws.deserializeAttachment() as SocketAttachment | null | undefined;
  if (!attachment || typeof attachment.role !== 'string' || typeof attachment.token !== 'string') {
    return null;
  }
  return attachment;
}

function messageByteLength(message: string | ArrayBuffer): number {
  if (typeof message === 'string') {
    return new TextEncoder().encode(message).byteLength;
  }
  return message.byteLength;
}

export class SyncRoom extends DurableObject<Env> {
  private async getMeta(): Promise<RoomMeta | null> {
    const meta = await this.ctx.storage.get<RoomMeta>(META_KEY);
    return meta ?? null;
  }

  private async saveMeta(meta: RoomMeta): Promise<void> {
    await this.ctx.storage.put(META_KEY, meta);
  }

  private getSocketsByRole(role: RealtimeRole): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => getAttachment(ws)?.role === role);
  }

  private async initializeRoom(body: InitRoomBody): Promise<Response> {
    const existing = await this.getMeta();
    if (existing && !existing.closed && Date.now() <= existing.expiresAt) {
      return jsonResponse({ error: 'Room code already in use' }, 409);
    }
    if (existing) {
      await this.ctx.storage.deleteAll();
    }

    const meta: RoomMeta = {
      roomCode: body.roomCode,
      hostToken: body.hostToken,
      guestToken: null,
      createdAt: body.createdAt,
      expiresAt: body.expiresAt,
      closed: false,
    };
    await this.saveMeta(meta);
    await this.ctx.storage.setAlarm(meta.expiresAt);
    return jsonResponse({ ok: true }, 201);
  }

  private async getStatus(): Promise<RoomStatusResponse> {
    const meta = await this.getMeta();
    if (!meta || meta.closed || Date.now() > meta.expiresAt) {
      return { exists: false, joinable: false };
    }
    const guestConnected = this.getSocketsByRole('guest').length > 0;
    return {
      exists: true,
      joinable: !guestConnected,
      expiresAt: meta.expiresAt,
    };
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role = url.searchParams.get('role');
    const tokenParam = url.searchParams.get('token');

    if (role !== 'host' && role !== 'guest') {
      return jsonResponse({ error: 'Invalid role' }, 400);
    }

    let meta = await this.getMeta();
    if (!meta || meta.closed || Date.now() > meta.expiresAt) {
      return jsonResponse({ error: 'Room not found' }, 404);
    }

    let clientToken: string;
    const existingHosts = this.getSocketsByRole('host');
    const existingGuests = this.getSocketsByRole('guest');

    if (role === 'host') {
      if (tokenParam !== meta.hostToken) {
        return jsonResponse({ error: 'Unauthorized' }, 403);
      }
      for (const oldHost of existingHosts) {
        closeSocket(oldHost, 4001, 'replaced');
      }
      clientToken = meta.hostToken;
    } else {
      if (existingGuests.length > 0 && tokenParam !== meta.guestToken) {
        return jsonResponse({ error: 'Room is full' }, 409);
      }
      if (meta.guestToken === null) {
        const guestToken = crypto.randomUUID();
        meta = { ...meta, guestToken };
        await this.saveMeta(meta);
        clientToken = guestToken;
      } else {
        if (tokenParam !== null && tokenParam !== meta.guestToken) {
          return jsonResponse({ error: 'Unauthorized' }, 403);
        }
        clientToken = meta.guestToken;
      }
      for (const oldGuest of existingGuests) {
        closeSocket(oldGuest, 4001, 'replaced');
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role, token: clientToken } satisfies SocketAttachment);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));

    const peerRole: RealtimeRole = role === 'host' ? 'guest' : 'host';
    const peers = this.getSocketsByRole(peerRole).filter((ws) => ws !== server);
    const peerConnected = peers.length > 0;

    sendMessage(server, {
      type: 'welcome',
      role,
      clientToken,
      peerConnected,
    });
    for (const peer of peers) {
      sendMessage(peer, { type: 'peer_status', peerConnected: true });
    }

    const nextAlarm = Math.min(Date.now() + DISCONNECT_CLEANUP_MS, meta.expiresAt);
    await this.ctx.storage.setAlarm(nextAlarm);

    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/init' && request.method === 'POST') {
      let body: InitRoomBody;
      try {
        body = (await request.json()) as InitRoomBody;
      } catch {
        return jsonResponse({ error: 'Invalid request body' }, 400);
      }
      if (
        typeof body.roomCode !== 'string' ||
        typeof body.hostToken !== 'string' ||
        typeof body.createdAt !== 'number' ||
        typeof body.expiresAt !== 'number'
      ) {
        return jsonResponse({ error: 'Invalid request body' }, 400);
      }
      return this.initializeRoom(body);
    }

    if (url.pathname === '/internal/status' && request.method === 'GET') {
      return jsonResponse(await this.getStatus(), 200);
    }

    const upgrade = request.headers.get('Upgrade');
    if (upgrade !== null && upgrade.toLowerCase() === 'websocket') {
      return this.handleWebSocket(request);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (messageByteLength(message) > MAX_MESSAGE_BYTES) {
      sendError(ws, 'PAYLOAD_TOO_LARGE', 'Message exceeds 1,000,000 bytes');
      return;
    }

    if (typeof message !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Unsupported message format');
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      sendError(ws, 'INVALID_MESSAGE', 'Invalid JSON');
      return;
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { type?: unknown }).type !== 'string'
    ) {
      sendError(ws, 'INVALID_MESSAGE', 'Invalid message');
      return;
    }

    const type = (parsed as { type: string }).type;
    const attachment = getAttachment(ws);

    if (type === 'room_closed') {
      if (attachment?.role !== 'host') {
        sendError(ws, 'UNAUTHORIZED', 'Only the host can close the room');
        return;
      }
      const requestedReason = (parsed as { reason?: unknown }).reason;
      const reason: 'host_ended' | 'expired' = requestedReason === 'expired' ? 'expired' : 'host_ended';
      const meta = await this.getMeta();
      if (meta) {
        await this.saveMeta({ ...meta, closed: true });
      }
      const closedMessage: RealtimeMessage = { type: 'room_closed', reason };
      for (const socket of this.ctx.getWebSockets()) {
        sendMessage(socket, closedMessage);
        closeSocket(socket, 1000, 'room_closed');
      }
      await this.ctx.storage.deleteAll();
      return;
    }

    if (!RELAY_MESSAGE_TYPES.has(type)) {
      sendError(ws, 'INVALID_MESSAGE', 'Unknown message type');
      return;
    }

    for (const peer of this.ctx.getWebSockets()) {
      if (peer === ws) continue;
      try {
        peer.send(message);
      } catch {
        // Peer is already closed; webSocketClose will handle cleanup.
      }
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    closeSocket(ws, code, reason);
    this.notifyPeerDisconnected(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    closeSocket(ws, 1011, 'error');
    this.notifyPeerDisconnected(ws);
  }

  private notifyPeerDisconnected(closedWs: WebSocket): void {
    const remaining = this.ctx.getWebSockets().filter((ws) => ws !== closedWs);
    for (const peer of remaining) {
      sendMessage(peer, { type: 'peer_status', peerConnected: false });
    }
    if (remaining.length === 0) {
      void this.scheduleCleanupAlarm();
    }
  }

  private async scheduleCleanupAlarm(): Promise<void> {
    const meta = await this.getMeta();
    if (!meta) return;
    const now = Date.now();
    const cleanupAt = Math.min(now + DISCONNECT_CLEANUP_MS, meta.expiresAt);
    await this.ctx.storage.setAlarm(cleanupAt);
  }

  async alarm(): Promise<void> {
    const meta = await this.getMeta();
    const sockets = this.ctx.getWebSockets();
    const expired = !meta || meta.closed || Date.now() > meta.expiresAt;

    if (sockets.length === 0 || expired) {
      const closedMessage: RealtimeMessage = { type: 'room_closed', reason: 'expired' };
      for (const socket of sockets) {
        sendMessage(socket, closedMessage);
        closeSocket(socket, 1000, 'room_closed');
      }
      await this.ctx.storage.deleteAll();
      return;
    }

    await this.ctx.storage.setAlarm(meta.expiresAt);
  }
}
