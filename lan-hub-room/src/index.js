// lan-hub-room: LAN連携ハブの合図専用 Worker (Durable Objects で部屋管理)
// ブラウザからは直接叩かれない。Pages版 (lan-hub-cf) の /ws が
// サービスバインディング経由でこの Worker に中継する。
export { RoomDO } from './room.js';
import { handleWs } from './room.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') return handleWs(request, env);
    return new Response('lan-hub-room ok', { status: 200 });
  },
};
