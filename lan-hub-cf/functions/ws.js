// LAN連携ハブ (Pages版) — /ws プロキシ
//
// Pages の wrangler.toml では Durable Objects を直接定義できない
// (検証エラー: migrations 非対応 / DO binding には script_name が必要)。
// そのため部屋管理の Durable Object は専用 Worker「lan-hub-room」に置き、
// この Function は WebSocket アップグレードをそのまま中継するだけ。
// 中継は Cloudflare 内部 (サービスバインディング) で行われるため、
// ブラウザ側の住所は pages.dev のままで、フィルタにも影響しない。

export async function onRequest(context) {
  const { request, env } = context;
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  if (env.ROOM) {
    return env.ROOM.fetch(request);
  }
  // バインディングが無い場合の予備経路 (Worker の公開URLへ中継)
  const url = new URL(request.url);
  return fetch('https://lan-hub-room.tsurunaka413.workers.dev/ws' + url.search, request);
}
