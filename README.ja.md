# youtube-stream-api

[English](README.md) | 日本語

[![CI](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml)
[![Latest release](https://img.shields.io/github/v/release/Yosshy-123/youtube-stream-api)](https://github.com/Yosshy-123/youtube-stream-api/releases/latest)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](docs/ja/deployment.md#動作環境)

**速度を最優先したAPIです。動画IDを渡すと、適応ストリームのURLをJSONで返します。**

YouTubeの動画IDを渡すと、その動画で取得できた適応ストリーム
（映像のみ・音声のみの形式）のURLを、グループ分けと並び替えを行ったうえで、
1つのJSONレスポンスとして返します。まず
[ドキュメント索引](docs/ja/README.md)か、直接
[APIリファレンス](docs/ja/api.md)を参照してください。

## 目次

- [特徴](#特徴)
- [クイックスタート](#クイックスタート)
- [レスポンス例](#レスポンス例)
- [ベンチマーク](#ベンチマーク)
- [ドキュメント](#ドキュメント)
- [制限事項](#制限事項)
- [注意](#注意)
- [ライセンス](#ライセンス)

## 特徴

- **エンドポイントは1つだけ**：APIのエンドポイントは `GET /api/stream?id=` のみです。
- **取得できた適応形式を返す**：取得できて検証を通った映像のみ・
  音声のみの形式をすべて返します。言語トラックやサラウンド音声も、取得できた
  場合は含まれます。上流が返さない形式や、重複排除・DRC除外・
  形式URL／MIMEタイプの条件で除外される形式、取得できなかった経路にしか
  ない形式は含まれません（[形式の選別条件](docs/ja/format-selection.md)）。
- **高速な設計**：取得経路を並列に実行し、結果をキャッシュするため、
  キャッシュに残っている間は、繰り返しのリクエストに上流取得なしで
  応答できます。
  [ベンチマーク](#ベンチマーク)を参照してください。
- **部分結果を返す**：一部の取得経路が失敗しても、残りの経路で応答
  できる場合は部分的な結果を返します。ただし、応答した全経路が
  組み立て時点で期限切れの場合は除きます。その場合、失敗・期限切れ除外
  された経路にしかない形式・音声トラックは欠けます。
- **Range GET が前提**：返されるURLは Range GET で取得することを前提としており、
  Rangeヘッダーを付けない通常のGETでの取得は仕様として保証しません
  （[URLの有効期限と使う場所](docs/ja/api.md#urlの有効期限と使う場所)）。
- **依存パッケージゼロ**：Node.js 22以降で、インストール作業は不要です。

## クイックスタート

前提条件は Node.js 22以降です（`node --version` で確認できます）。依存パッケージは
ないため、インストール作業は不要です。以下の clone コマンドはデフォルトブランチを
取得するもので、試すためのものです。デプロイ時は
[アップグレード](docs/ja/deployment.md#アップグレード)のとおり、リリース
タグでバージョンを固定してください。

1つのターミナルでサーバーを起動します。

```bash
git clone https://github.com/Yosshy-123/youtube-stream-api.git
cd youtube-stream-api
node server.js          # 既定はポート8080（npm startでも起動できます）
```

`youtube-stream-api listening on :8080` と表示されます。サーバーを起動したまま、
別のターミナルからリクエストします。

```bash
curl "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

サーバーは Ctrl+C で停止します。ポート使用中や環境変数の不正で起動に
失敗する場合は、[起動時にエラーになる](docs/ja/faq.md#起動時にエラーになる)と
[設定](docs/ja/configuration.md)を参照してください。

サーバー側の JavaScript（Node.js）からは次のように呼び出せます。

```js
const res = await fetch('http://localhost:8080/api/stream?id=aqz-KE-bpKQ');
if (!res.ok) throw new Error(`stream API failed: ${res.status}`);
const data = await res.json();
const bestVideo = data.streams.video[0] ?? null; // 高さ→fps→ビットレート順の最上位
const bestAudio = data.streams.audio[0] ?? null; // 並び順はAPIリファレンス参照
```

Python（標準ライブラリのみ）の例です。

```python
import json, urllib.request

with urllib.request.urlopen(
    "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
) as res:
    data = json.load(res)
best_video = data["streams"]["video"][0] if data["streams"]["video"] else None
best_audio = data["streams"]["audio"][0] if data["streams"]["audio"] else None
```

どちらのグループも空の場合があるため、コード例のように先頭要素の有無を
確認してください。レスポンスは `streams.video`（映像のみ。高さ、fps、
ビットレートの順）と `streams.audio`（音声のみ。既定トラックの音声が
ビットレートの降順で先に並び、次にトラック情報のない音声、次に非既定
トラックが並びます）の
2つのグループで構成されます。映像と音声は別々に返されるため、再生や保存の際は
組み合わせて使ってください。並び順の詳細、フィールド定義、エラー、利用例は
[APIリファレンス](docs/ja/api.md)を参照してください。

> **公開時の警告**: 認証も呼び出し元ごとのレート制限もありません。
> 公開前に[公開時の注意](docs/ja/deployment.md#公開時の注意)を
> 確認してください。

## レスポンス例

以下は抜粋です。実際のレスポンスには、取得できて検証を通った形式がすべて
含まれ、値は取得ごとに変わる場合があります。URLは省略して表記しており、
有効期限があります。有効期限が切れたら、再度APIを呼び出してください。
この例では既定トラックの音声がないため、先頭の音声はトラック情報のない
音声です。

```json
{
  "id": "aqz-KE-bpKQ",
  "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
  "duration": 635,
  "expiresInSeconds": 21600,
  "streams": {
    "video": [
      { "itag": 315, "quality": "2160p60", "container": "webm", "codecs": "vp9",
        "width": 3840, "height": 2160, "fps": 60, "bitrate": 26523399,
        "size": 2105248415, "url": "https://...googlevideo.com/videoplayback?..." },
      { "itag": 299, "quality": "1080p60", "container": "mp4", "codecs": "avc1.64002A",
        "width": 1920, "height": 1080, "fps": 60, "bitrate": 6933529,
        "size": 550286292, "url": "https://...googlevideo.com/videoplayback?..." }
    ],
    "audio": [
      { "itag": 258, "container": "mp4", "codecs": "mp4a.40.2", "bitrate": 389665,
        "sampleRate": 48000, "size": 30767611, "track": null,
        "url": "https://...googlevideo.com/videoplayback?..." },
      { "itag": 251, "container": "webm", "codecs": "opus", "bitrate": 143452,
        "sampleRate": 48000, "size": 10202210, "track": null,
        "url": "https://...googlevideo.com/videoplayback?..." }
    ]
  }
}
```

トラック情報のある音声エントリは次の形です。

```json
{ "itag": 251, "container": "webm", "codecs": "opus", "bitrate": 143452,
  "sampleRate": 48000, "size": 10202210,
  "track": { "id": "en.4", "label": "English original", "isDefault": true },
  "url": "https://...googlevideo.com/videoplayback?..." }
```

## ベンチマーク

ローカルで起動したサーバー（`127.0.0.1`）に対して、
gzipを受け付けたうえで、レスポンス本文の受信完了までをクライアント側で
計測した値です。「コールド」は、その動画を以前に取得していないという意味であり、
プロセスの起動直後や、訪問者セッションが未確立の状態を指すものではありません。
バーストの値には、サーバー全体の同時実行数の上限による待ち時間も含まれます。

| 条件 | 結果 |
|---|---|
| コールド：未取得の動画12本を1秒間隔で連続取得 | 中央値 **195.1 ms**（範囲 169.0〜380.6 ms） |
| キャッシュ時：同じ動画を10回リクエスト | 中央値 **0.8 ms** |
| バースト：未取得の動画10本を同時リクエスト | 全件完了 **1,202.5 ms** |

これは1つの環境での実測値であり、性能を保証するものでも、再現可能な
ベンチマーク手順を示すものでもありません。ハードウェア、Node.jsのパッチ
バージョン、ネットワークとプロキシの出口、使用した動画は、ここでは固定条件
として明示していません。コールド時の所要時間は大半を上流からの取得が占め、
上流、ネットワーク、途中のプロキシ、セッションの状態によって変動します。
この数値を前提にする前に、利用する環境で計測してください。サーバー側の
処理時間は `X-Response-Time` で、キャッシュに命中したかどうかは `X-Cache` で
確認できます
（[レスポンスヘッダー](docs/ja/api.md#レスポンスヘッダー)）。

## ドキュメント

ドキュメントの一覧と推奨する読む順序は [docs/ja/README.md](docs/ja/README.md) を
参照してください。まず読むべきものは [APIリファレンス](docs/ja/api.md)、
[設定](docs/ja/configuration.md)、
[デプロイと運用](docs/ja/deployment.md) です。

英語ドキュメント（`README.md`、`CONTRIBUTING.md`、
`docs/*.md`）が正本です。日本語ドキュメント
（[README.ja.md](README.ja.md)、
[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md)、[docs/ja/](docs/ja/README.md)）は
その翻訳で、食い違う場合は英語が優先します。貢献する場合はまず
[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md)を参照してください。

## 制限事項

- 返すのは適応形式（映像のみ・音声のみに分けた形式）だけです。
- 取得時のロケールは `hl=en` / `gl=US` に固定されているため、タイトルや音声
  トラックの表示名は、そのロケールで取得した結果が返ります。
- 認証も呼び出し元ごとのレート制限もありません。公開する場合は、
  リバースプロキシなどの前段で用意してください。
- すべての経路で年齢制限と判定された動画は403になり、上流側の変更により
  取得経路が使えなくなる場合があります。部分的な結果やエラーに関する仕様は
  [APIリファレンス](docs/ja/api.md)に記載しています。

## 注意

- 返されるURLには有効期限があります。有効期限が切れたら、再度APIを
  呼び出してください（[URLの有効期限と使う場所](docs/ja/api.md#urlの有効期限と使う場所)）。
- 本APIはYouTubeの公式APIではありません。利用にあたってはYouTubeの
  利用規約および各コンテンツの権利者の条件に従ってください。
  本ソフトウェアのライセンスは、YouTubeやコンテンツに対するいかなる
  権利も付与しません。

## ライセンス

[GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）です。

AGPL-3.0 の条件に従って利用・複製・改変・配布できます。
特に本プログラムを改変した場合、AGPL-3.0 第13条により、改変版と
ネットワーク越しに対話するすべての利用者が、標準的または慣習的な方法で、
改変版の対応するソースコードを無償で入手できるようにしなければなりません
（改変していない版をそのまま動かすだけの場合は、第13条のこの義務は
発生しません）。
