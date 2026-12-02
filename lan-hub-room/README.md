# lan-hub-room

LAN連携ハブの合図専用 Worker。部屋ごとの Durable Object (RoomDO) で
WebSocket 接続・端末一覧・中継を管理する。

ブラウザから直接は使わない。Pages版 (../lan-hub-cf) の /ws が
サービスバインディング経由でこの Worker に中継する。
そのため住所が workers.dev でもフィルタ端末に影響しない。

## デプロイ (GitHub連携 / Workers)
- リポジトリ: Alan-hub
- プロジェクト名: lan-hub-room
- ルートディレクトリ: lan-hub-room
- ビルドコマンド: 空
