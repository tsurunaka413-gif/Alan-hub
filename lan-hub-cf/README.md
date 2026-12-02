# LAN連携ハブ (Cloudflare Pages版)

同じネットワーク（同じWi-Fi）の端末同士で連携するサイト「LAN連携ハブ」の
Cloudflare Pages 版です。Node版（`~/workspace/lan-hub/` 本体、Render で稼働）と同じ
機能・同じプロトコルで、置き場所だけを変えたものです。

## なぜ Pages版があるのか

フィルタリング端末（i-Filter 等）では `onrender.com` と `workers.dev` が
カテゴリー判定でブロックされ、Render版が開けませんでした。
一方 `*.pages.dev` はブロックされなかったため（実機で確認済み）、
入口を Cloudflare Pages に移したのがこの版です。

実データ（ファイル・カメラ映像・クリップボード）は今まで通り WebRTC で
端末同士が直接やり取りし、サーバーは「同じ部屋の端末同士の紹介」と
小さなメッセージの中継だけをします。サーバーに中身は保存しません。

## Node版との違い（接続の仕組みだけ）

| | Node版 (Render) | Pages版 (このフォルダ) |
|---|---|---|
| ページ配信 | Express | Pages の静的配信 (`public/`) |
| WebSocket | ws サーバー | Pages Functions (`functions/ws.js`) |
| 部屋の管理 | サーバー内メモリ | Durable Object（1部屋 = 1インスタンス） |
| 部屋の決め方 | 接続後に `join` メッセージ | 接続URL `wss://<host>/ws?room=<部屋>` で事前に決定 |
| 自動の部屋 | 接続元IPの sha256 先頭6文字 | 同じ（`CF-Connecting-IP` から計算） |

- 部屋コード未指定、または `room=__auto` のときは「自動の部屋」になります。
- 部屋を変えるときは、クライアントが切断して新しい `?room=` で繋ぎ直します。
- `join` メッセージは互換のため残してあり、名前の登録と `joined` 応答に使われます。
- Durable Object クラス `RoomDO` を `functions/ws.js` から export しているのは、
  Pages では DO クラスを Functions のバンドルから export する必要があるためです。

## デプロイ手順 (Cloudflare Pages + GitHub連携)

1. Cloudflare ダッシュボード → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**
2. リポジトリ **`Alan-hub`** を選ぶ
3. ビルド設定:
   - **Root directory (プロジェクトのルート)**: `lan-hub-cf`
   - **Build command**: なし（空欄）
   - **Build output directory**: `public`
   - フレームワークプリセット: None でOK
4. **Save and Deploy**
5. デプロイ後に **Settings → Functions** で、Durable Objects のバインディング
   `ROOMS`（クラス `RoomDO`）が `wrangler.toml` から読み込まれていることを確認する。
   もし表示されない場合は、バインディングを手動で追加して再デプロイする。
6. 発行されるURLは **`https://lan-hub.<あなたのアカウント>.pages.dev`** の形になります。

## 無料プランについて

- Durable Object は無料プラン対応の SQLite バックエンド
  （`wrangler.toml` の `new_sqlite_classes`）を使っています。
- 数台の端末で使う分には無料枠（リクエスト数・DO の稼働時間）で十分です。
- Pages の静的配信と Functions の無料枠もこの規模では問題ありません。

## ローカルで動かす

```sh
cd lan-hub-cf
npx wrangler pages dev --port 8788
# http://localhost:8788 を2つのタブ/端末で開く
```

注意（ローカル開発）: 手元の検証では `wrangler pages dev` (wrangler 4.170) が
`wrangler.toml` の Durable Object バインディングをローカルに反映せず、
`/ws` のアップグレードが 500 になりました（ページ表示と 426 応答は正常）。
同じ `functions/ws.js` を通常の Worker として `wrangler dev` で動かした場合は
DO バインディングが有効になり、2クライアント接続テスト（welcome / joined /
peer-list / relay / offer 転送 / peer-left）が全て合格しています。
本番（Pages の Git 連携デプロイ）では Settings → Functions で DO バインディング
`ROOMS` が効いていることを必ず確認してください。

## ファイル構成

```
lan-hub-cf/
  public/index.html   クライアント一式 (Node版と接続ロジックだけ差し替え)
  functions/ws.js     GET /ws の Pages Function + RoomDO クラス
  wrangler.toml       Pages 設定 + DO バインディング
  README.md           このファイル
```
