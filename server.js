'use strict';
/*
 * LAN連携ハブ — シグナリングサーバー
 *
 * 役割は「同じ部屋の端末同士を紹介する」ことだけ。
 * ファイルの中身・映像・クリップボード本文は WebRTC の P2P 接続で
 * 端末同士が直接やり取りするのが基本で、このサーバーには保存しない。
 * DataChannel がまだ開いていない時だけ、小さなメッセージを
 * 同じ部屋の中に限り中継する (relay)。
 *
 * 部屋の自動提案: 接続元IP (x-forwarded-for の先頭、無ければ remoteAddress)
 * を sha256 でハッシュし先頭6文字を ipRoom とする。
 * 同じ公共IPから接続した端末には同じ ipRoom が提案される。
 */

const http = require('http');
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_MESSAGE_BYTES = 64 * 1024; // 1メッセージ上限 (relay / シグナリング共通)
const RATE_LIMIT_COUNT = 100;        // 10秒あたりの上限
const RATE_LIMIT_WINDOW_MS = 10 * 1000;

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

// ---- 状態 (メモリのみ。再起動で消える) ----
// rooms: Map<roomName, Map<clientId, client>>
// client: { id, name, room, ws, msgTimes: number[] }
const rooms = new Map();
let totalConnections = 0;

function normalizeRoom(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().toLowerCase().slice(0, 32);
}

function normalizeName(raw, fallback) {
  const n = String(raw || '').trim().slice(0, 32);
  return n || fallback;
}

function publicIpOf(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const first = String(xff).split(',')[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || 'unknown';
}

function ipRoomFor(ip) {
  return crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 6);
}

function peerListOf(roomName) {
  const room = rooms.get(roomName);
  if (!room) return [];
  return [...room.values()].map((c) => ({ id: c.id, name: c.name }));
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
  }
}

function broadcastPeerList(roomName) {
  const room = rooms.get(roomName);
  if (!room) return;
  const list = peerListOf(roomName);
  for (const c of room.values()) {
    send(c.ws, { type: 'peer-list', room: roomName, peers: list });
  }
}

function leaveRoom(client) {
  if (!client.room) return;
  const roomName = client.room;
  const room = rooms.get(roomName);
  client.room = '';
  if (room) {
    room.delete(client.id);
    for (const c of room.values()) {
      send(c.ws, { type: 'peer-left', id: client.id });
    }
    if (room.size === 0) rooms.delete(roomName);
    else broadcastPeerList(roomName);
  }
}

function joinRoom(client, roomName, name) {
  if (client.room === roomName) {
    client.name = normalizeName(name, client.name);
    broadcastPeerList(roomName);
    return;
  }
  leaveRoom(client);
  client.name = normalizeName(name, client.name);
  client.room = roomName;
  let room = rooms.get(roomName);
  if (!room) { room = new Map(); rooms.set(roomName, room); }
  room.set(client.id, client);
  send(client.ws, { type: 'joined', room: roomName, id: client.id });
  for (const c of room.values()) {
    if (c.id !== client.id) {
      send(c.ws, { type: 'peer-joined', peer: { id: client.id, name: client.name } });
    }
  }
  broadcastPeerList(roomName);
}

function rateLimited(client) {
  const now = Date.now();
  client.msgTimes = client.msgTimes.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (client.msgTimes.length >= RATE_LIMIT_COUNT) return true;
  client.msgTimes.push(now);
  return false;
}

// ---- HTTP ----
app.get('/api/status', (req, res) => {
  let peers = 0;
  for (const room of rooms.values()) peers += room.size;
  // 部屋名や中身は出さない。総数だけ。
  res.json({
    ok: true,
    peers,
    roomCount: rooms.size,
    connections: totalConnections,
    time: new Date().toISOString(),
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES * 2 });

wss.on('connection', (ws, req) => {
  totalConnections += 1;
  const ip = publicIpOf(req);
  const ipRoom = ipRoomFor(ip);
  const client = {
    id: crypto.randomBytes(6).toString('hex'),
    name: 'device-' + crypto.randomBytes(2).toString('hex'),
    room: '',
    ws,
    msgTimes: [],
  };

  send(ws, { type: 'welcome', id: client.id, ipRoom });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return; // バイナリはサーバーでは扱わない
    const raw = data.toString();
    if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) return; // 大きすぎるものは捨てる
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') { send(ws, { type: 'pong' }); return; }

    if (msg.type === 'join') {
      const roomName = normalizeRoom(msg.room) || ipRoom;
      joinRoom(client, roomName, msg.name);
      return;
    }

    if (msg.type === 'update-name') {
      client.name = normalizeName(msg.name, client.name);
      if (client.room) broadcastPeerList(client.room);
      return;
    }

    // ここから先は部屋に参加している端末のみ
    if (!client.room) return;
    if (rateLimited(client)) return; // レート制限超過は静かに捨てる

    // WebRTC シグナリング (offer / answer / ice) — 相手1人宛て
    if (msg.type === 'offer' || msg.type === 'answer' || msg.type === 'ice') {
      const room = rooms.get(client.room);
      const target = room && room.get(String(msg.to || ''));
      if (!target) return;
      send(target.ws, {
        type: msg.type,
        from: client.id,
        fromName: client.name,
        payload: msg.payload,
      });
      return;
    }

    // フォールバック中継 (テキスト等の小さなデータ用)
    // to があればその相手だけ、無ければ部屋全員 (自分以外) へ
    if (msg.type === 'relay') {
      if (msg.payload === undefined) return;
      const payloadSize = Buffer.byteLength(JSON.stringify(msg.payload), 'utf8');
      if (payloadSize > MAX_MESSAGE_BYTES) return;
      const room = rooms.get(client.room);
      if (!room) return;
      const out = {
        type: 'relay',
        from: client.id,
        fromName: client.name,
        payload: msg.payload,
      };
      if (msg.to) {
        const target = room.get(String(msg.to));
        if (target) send(target.ws, out);
      } else {
        for (const c of room.values()) {
          if (c.id !== client.id) send(c.ws, out);
        }
      }
      return;
    }
  });

  ws.on('close', () => { leaveRoom(client); });
  ws.on('error', () => { try { ws.close(); } catch (_) { /* ignore */ } });
});

server.listen(PORT, () => {
  console.log(`lan-hub listening on port ${PORT}`);
});
