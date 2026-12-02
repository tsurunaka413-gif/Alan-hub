// LAN連携ハブ (Pages版) — WebSocket シグナリング
//
// 構成:
//   GET /ws?room=<部屋>  → この Pages Function が部屋名を決めて Durable Object に渡す
//   RoomDO               → 1部屋 = 1インスタンス。部屋の中の接続管理と中継だけを行う
//
// RoomDO クラスをこのファイルから export しているのは、Cloudflare Pages では
// Durable Object クラスを Functions のバンドルから export する必要があるため。
// wrangler.toml の [[durable_objects.bindings]] class_name = "RoomDO" と対応する。
//
// プロトコルは Node版 (../server.js) と同一:
//   welcome / joined / peer-list / peer-joined / peer-left /
//   offer / answer / ice / relay / ping→pong / update-name
// 違いは「部屋の決定方法」だけ: Node版は接続後の join で決めていたが、
// Pages版は DO が部屋ごとに分かれるため、接続URLの ?room= で先に決める。
// '__auto' または未指定なら、接続元IP (CF-Connecting-IP) の sha256 先頭6文字を
// 部屋名にする (Node版の ipRoom と同じ計算)。

const MAX_MESSAGE_BYTES = 64 * 1024; // 1メッセージ上限 (relay / シグナリング共通)
const RATE_LIMIT_COUNT = 100;        // 10秒あたりの上限
const RATE_LIMIT_WINDOW_MS = 10 * 1000;

function normalizeRoom(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).trim().toLowerCase().slice(0, 32);
}

function normalizeName(raw, fallback) {
  const n = String(raw || '').trim().slice(0, 32);
  return n || fallback;
}

function randomId() {
  const a = new Uint8Array(6);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex6(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 6);
}

function send(ws, obj) {
  try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
}

// ---- Pages Function: GET /ws ----
export async function onRequest(context) {
  const { request, env } = context;
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  const url = new URL(request.url);
  const roomParam = normalizeRoom(url.searchParams.get('room'));
  const ip =
    request.headers.get('CF-Connecting-IP') ||
    String(request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown';
  const ipRoom = await sha256Hex6(ip);
  const room = !roomParam || roomParam === '__auto' ? ipRoom : roomParam;

  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  // 部屋名は URL ではなくヘッダーで DO に渡す (DO 側でそのまま使う)
  const fwd = new Request(request);
  fwd.headers.set('X-Room', room);
  fwd.headers.set('X-IpRoom', ipRoom);
  return stub.fetch(fwd);
}

// ---- Durable Object: 1部屋分の接続管理 (Hibernation API) ----
export class RoomDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const room = request.headers.get('X-Room') || 'default';
    const ipRoom = request.headers.get('X-IpRoom') || room;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const id = randomId();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      id,
      name: 'device-' + id.slice(0, 4),
      room,
      ipRoom,
      joined: false,
      msgTimes: [],
    });
    send(server, { type: 'welcome', id, ipRoom, room });
    this.broadcastPeerList(null);
    return new Response(null, { status: 101, webSocket: client });
  }

  // 接続中ソケット (except を除く)
  sockets(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except);
  }

  attachment(ws) {
    try { return ws.deserializeAttachment(); } catch (_) { return null; }
  }

  peerList() {
    return this.ctx.getWebSockets()
      .map((ws) => this.attachment(ws))
      .filter(Boolean)
      .map((a) => ({ id: a.id, name: a.name }));
  }

  broadcastPeerList(except) {
    const list = this.peerList();
    // 切断直後は閉じたソケットが一覧に残ることがあるため、送信は生きた相手だけに試みる
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (!a) continue;
      if (except && a.id === except) continue;
      send(ws, { type: 'peer-list', room: a.room, peers: list });
    }
  }

  findById(id) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = this.attachment(ws);
      if (a && a.id === id) return ws;
    }
    return null;
  }

  rateLimited(att) {
    const now = Date.now();
    att.msgTimes = (att.msgTimes || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    if (att.msgTimes.length >= RATE_LIMIT_COUNT) return true;
    att.msgTimes.push(now);
    return false;
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return; // バイナリは扱わない
    if (new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES) return;
    let msg;
    try { msg = JSON.parse(message); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;
    const att = this.attachment(ws);
    if (!att) return;

    if (msg.type === 'ping') { send(ws, { type: 'pong' }); return; }

    if (msg.type === 'join') {
      // 部屋は接続URLで決定済み。join は名前登録 + joined 応答として扱う
      att.name = normalizeName(msg.name, att.name);
      const firstJoin = !att.joined;
      att.joined = true;
      ws.serializeAttachment(att);
      send(ws, { type: 'joined', room: att.room, id: att.id });
      if (firstJoin) {
        for (const other of this.sockets(ws)) {
          send(other, { type: 'peer-joined', peer: { id: att.id, name: att.name } });
        }
      }
      this.broadcastPeerList(null);
      return;
    }

    if (msg.type === 'update-name') {
      att.name = normalizeName(msg.name, att.name);
      ws.serializeAttachment(att);
      this.broadcastPeerList(null);
      return;
    }

    if (this.rateLimited(att)) { ws.serializeAttachment(att); return; }
    ws.serializeAttachment(att);

    // WebRTC シグナリング (offer / answer / ice) — 相手1人宛て
    if (msg.type === 'offer' || msg.type === 'answer' || msg.type === 'ice') {
      const target = this.findById(String(msg.to || ''));
      if (target) {
        send(target, { type: msg.type, from: att.id, fromName: att.name, payload: msg.payload });
      }
      return;
    }

    // フォールバック中継 (テキスト等の小さなデータ用)
    // to があればその相手だけ、無ければ部屋全員 (自分以外) へ
    if (msg.type === 'relay') {
      if (msg.payload === undefined) return;
      if (new TextEncoder().encode(JSON.stringify(msg.payload)).byteLength > MAX_MESSAGE_BYTES) return;
      const out = { type: 'relay', from: att.id, fromName: att.name, payload: msg.payload };
      if (msg.to) {
        const target = this.findById(String(msg.to));
        if (target) send(target, out);
      } else {
        for (const other of this.sockets(ws)) send(other, out);
      }
      return;
    }
  }

  webSocketClose(ws) { this.handleGone(ws); }
  webSocketError(ws) { this.handleGone(ws); }

  handleGone(ws) {
    const att = this.attachment(ws);
    if (!att || att.gone) return;
    att.gone = true;
    try { ws.serializeAttachment(att); } catch (_) { /* ignore */ }
    for (const other of this.sockets(ws)) {
      send(other, { type: 'peer-left', id: att.id });
    }
    // 残っている端末だけの一覧を送る (閉じた端末は除く)
    const list = this.sockets(ws)
      .map((s) => this.attachment(s))
      .filter(Boolean)
      .map((a) => ({ id: a.id, name: a.name }));
    for (const other of this.sockets(ws)) {
      const a = this.attachment(other);
      send(other, { type: 'peer-list', room: a ? a.room : att.room, peers: list });
    }
  }
}
