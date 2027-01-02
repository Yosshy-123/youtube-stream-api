# youtube-stream-api

[English](README.md) | 日本語

[![CI](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/Yosshy-123/youtube-stream-api/actions/workflows/codeql.yml)
[![Latest release](https://img.shields.io/github/v/release/Yosshy-123/youtube-stream-api)](https://github.com/Yosshy-123/youtube-stream-api/releases/latest)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](docs/ja/deployment.md#動作環境)

**速度を最優先したAPIです。動画IDを渡すと、適応ストリームのURLをJSONで返します。**

YouTubeの動画IDを渡すと、その動画で取得できた適応ストリームのURLを、
`video` と `audio` にグループ分けし、並び替えたうえで、1つのJSON
レスポンスとして返します。まず
[ドキュメント索引](docs/ja/README.md)か、直接
[APIリファレンス](docs/ja/api.md)を参照してください。

## 目次

- [特徴](#特徴)
- [クイックスタート](#クイックスタート)
- [レスポンス例](#レスポンス例)
- [ベンチマーク](#ベンチマーク)
- [ドキュメント](#ドキュメント)
- [注意](#注意)
- [ライセンス](#ライセンス)

## 特徴

- **エンドポイントは1つだけ**：`GET /api/stream?id=` のみです。
- **適応形式をMIMEタイプで分けて返す**：取得できた `video/*` と
  `audio/*` の形式を返します。言語トラックやサラウンド音声も、
  取得できた場合は含まれます。映像と音声が一体になった形式は
  返さず、映像と音声は常に別々に返します。どの形式が含まれるかは
  [形式の選別条件](docs/ja/format-selection.md)を参照してください。
- **高速な設計**：主経路を並列に実行し、結果をキャッシュします。
  [ベンチマーク](#ベンチマーク)を参照してください。
- **部分結果を返す**：一部の取得経路が失敗しても、残りの経路で
  応答できる場合は200を返します。その場合、一部の形式・音声
  トラックが欠ける場合があります。ただし、その応答自体の
  組み立てが内部エラーで失敗した場合は500です。詳細は
  [APIリファレンス](docs/ja/api.md)を参照してください。
- **Range GETが契約**：返されるURLは、取得時と同じ出口からRange GETで取得することを
  前提としており、Rangeヘッダーを付けない通常のGETでは取得できるとは限りません
  （[URLの有効期限と使う場所](docs/ja/api.md#urlの有効期限と使う場所)）。
- **依存パッケージゼロ**：インストール作業は不要です。

## クイックスタート

前提条件はNode.js 22以降（`node --version` で確認できます。CIでテスト
している組み合わせは[動作環境](docs/ja/deployment.md#動作環境)を参照してください）に加え、
リポジトリのcloneに `git`、以下のリクエスト例に `curl` 7.76以降、以下のPython例を
実行する場合はPython 3.10以降、開発時（`npm test` 等）には `npm` が必要です
（[開発](docs/ja/development.md)参照）。
例のコマンドはPOSIXシェルを前提としています。
以下のcloneコマンドはデフォルトブランチを取得します。試す場合はこれで十分ですが、
デプロイ時は[アップグレード](docs/ja/deployment.md#アップグレード)の
とおり、リリースタグでバージョンを固定してください。

> **警告 — 公開する場合**：認証も呼び出し元ごとのレート制限もなく、
> localhostだけでなくすべてのインターフェースで待ち受けます。
> 信頼できないネットワークでは、ファイアウォールで遮断するか
> 起動しないでください。公開前に[公開時の注意](docs/ja/deployment.md#公開時の注意)を
> 確認してください。

1つのターミナルでサーバーを起動します。

```bash
git clone https://github.com/Yosshy-123/youtube-stream-api.git && cd youtube-stream-api
node server.js          # 既定はポート8080（npm startでも起動できます）
```

`youtube-stream-api listening on :8080` と表示されます。サーバーを起動したまま、
別のターミナルからリクエストします。

```bash
curl -q --noproxy '*' --max-time 90 --fail-with-body -sS "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

これは署名付きストリームURLを含む応答全体を端末へ表示します。その出力は秘密として扱い（[取扱い](docs/ja/api.md#urlの有効期限と使う場所)参照）、共有端末のログやCI出力に残さないでください。この節のcurlとPythonの例は環境のプロキシを使わず（curlの `-q` は `.curlrc` を読まないための指定でもあります）、3例ともリダイレクトを追いません。curlの例にリダイレクト応答が返ると、`--fail-with-body` は4xx/5xxでしか失敗しないため、終了コード0でその本文がそのまま表示されます。JavaScriptの例はプロキシを迂回しません。`NODE_USE_ENV_PROXY=1` が設定されていると、Node（22系は22.21以降、24以降）は `fetch` をlocalhost宛ても含めて（`NO_PROXY` に一致する場合を除く）環境変数のプロキシ経由にするため、直接接続する場合はその変数（またはプロキシ変数）を外してください。リバースプロキシやリダイレクト経由で到達する構成では、それらの指定を外してください。

応答は1つのJSONオブジェクトです（以下は省略形です。全体の形は
[レスポンス例](#レスポンス例)を参照してください）。

```text
{"id":"aqz-KE-bpKQ","title":"Big Buck Bunny 60fps 4K - ...","duration":635,"expiresInSeconds":21600,"isLive":false,"hlsManifestUrl":"https://manifest.googlevideo.com/.../index.m3u8","streams":{"video":[...],"audio":[...]}}
```

サーバーはCtrl+Cで停止します。ポート使用中や環境変数の不正で起動に
失敗する場合は、[起動時にエラーになる](docs/ja/faq.md#起動時にエラーになる)と
[設定](docs/ja/configuration.md)を参照してください。

サーバー側のJavaScript（Node.js。この例はトップレベルで `await` を
使うため、ESモジュールで実行するか、`async` 関数で囲んでください）からは
次のように呼び出せます。

```js
let res;
try {
  res = await fetch('http://localhost:8080/api/stream?id=aqz-KE-bpKQ', {
    signal: AbortSignal.timeout(90_000),
    redirect: 'error',
  });
} catch {
  // 捕捉したエラー自体は出さず、固定文言だけを出します。
  // 下の解析エラーは署名URLを含む本文を引用し得ます。
  throw new Error('stream API failed: request did not complete');
}
if (!res.ok) {
  await res.body?.cancel().catch(() => {});
  throw new Error(`stream API failed: ${res.status}`);
}
let data;
try {
  data = await res.json();
} catch {
  throw new Error('stream API failed: response body was not JSON');
}
if (!Array.isArray(data?.streams?.video) || !Array.isArray(data?.streams?.audio)) {
  throw new Error('stream API returned an unexpected body');
}
const bestVideo = data.streams.video[0] ?? null; // 高さ→fps→ビットレート順の最上位
const firstAudio = data.streams.audio[0] ?? null; // 並び順はAPIリファレンス参照
```

Python（標準ライブラリのみ）の例です。

```python
import http.client, json, urllib.error, urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), NoRedirect()
)
try:
    with opener.open(
        "http://localhost:8080/api/stream?id=aqz-KE-bpKQ", timeout=90
    ) as res:
        data = json.load(res)
except urllib.error.HTTPError as e:
    # 403・404・502は契約上の通常の結果であり、異常終了では
    # ありません。ステータスを出して止めます。
    e.close()
    raise SystemExit(f"stream API failed: {e.code}") from None
except urllib.error.URLError as e:
    # 応答自体がない場合（サーバーに届かない等）も、理由を
    # 出して同じように止めます。
    raise SystemExit(f"stream API failed: {e.reason}") from None
except TimeoutError as e:
    # 応答待ち・本文読み中のソケットタイムアウトは
    # URLErrorではありません。理由を出して同じように
    # 止めます。
    raise SystemExit(f"stream API failed: {e}") from None
except (http.client.HTTPException, ConnectionError,
        ValueError, RecursionError) as e:
    # 途中で切れた本文やJSONでない本文、不正なHTTP応答、
    # 読み取り中の接続切断もURLErrorではありません。
    # エラー自体は出しません。不正なステータス行が
    # そのまま引用され、応答行をこちらで繰り返す形に
    # なるためです。
    raise SystemExit("stream API failed: malformed response") from None
streams = data.get("streams") if isinstance(data, dict) else None
if not (isinstance(streams, dict)
        and isinstance(streams.get("video"), list)
        and isinstance(streams.get("audio"), list)):
    # 仕様の形でない本文も同じように止めます。
    raise SystemExit("stream API failed: unexpected response shape")
best_video = streams["video"][0] if streams["video"] else None
first_audio = streams["audio"][0] if streams["audio"] else None
```

順番待ちになったリクエストや、リトライと予備経路を経るリクエストは、
1回の上流取得よりはるかに長くかかります
（[同時実行と待ち時間](docs/ja/api.md#同時実行と待ち時間)）。
上の例の90秒はサーバー側の上限に合わせた値です。完全に受信した
リクエストでも、到着から90秒以内に応答が完了しない場合（順番待ちと
送信待ちを含みます）は、応答なしで接続を破棄するため、クライアントの
タイムアウトをそれより長くしても待ち時間は延びません。Pythonの `timeout` は
リクエスト全体ではなく、ブロッキングするソケット操作ごとの上限です。
どちらのグループも空の場合があるため、コード例のように先頭要素の有無を
確認してください。

## レスポンス例

以下は抜粋です。含まれる形式や値は取得ごとに変わる場合があり、
URLは省略して表記しています。この例では既定トラックの音声がなく、
先頭の音声はトラック情報のない音声です。

```json
{
  "id": "aqz-KE-bpKQ",
  "title": "Big Buck Bunny 60fps 4K - Official Blender Foundation Short Film",
  "duration": 635,
  "expiresInSeconds": 21600,
  "isLive": false,
  "hlsManifestUrl": "https://manifest.googlevideo.com/api/manifest/hls_variant/.../file/index.m3u8",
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

2027-01-02に、ローカルで起動したv2.0.0（`127.0.0.1`、
Node.js v24.22.1）に対して、gzipを受け付けたうえで、
レスポンス本文の受信完了までをクライアント側で計測した値です。
計測前に1回の取得で訪問者セッションを温めています。
「コールド」は、その動画を以前に取得していないという意味であり、
プロセスの起動直後や、訪問者セッションがまだ温まっていない状態を指すものではありません。
以下の各数値は、計測した順に並べた1回のリクエストの実測値そのもので、
平均も中央値も取っていません。バーストの値は1回の試行の経過時間であり、
サーバー全体の上流取得（player取得）の同時実行上限による待ち時間も含まれます。

| 条件 | 結果 |
|---|---|
| コールド：未取得の動画12本を1秒間隔で連続取得 | 174.1 ms, 144.3 ms, 194.0 ms, 123.0 ms, 168.3 ms, 168.3 ms, 169.0 ms, 127.7 ms, 185.3 ms, 131.7 ms, 145.8 ms, 176.8 ms |
| キャッシュ時：同じ動画を10回リクエスト | 1.0 ms, 0.6 ms, 0.5 ms, 0.5 ms, 0.4 ms, 0.4 ms, 0.7 ms, 0.4 ms, 0.4 ms, 1.0 ms |
| バースト：未取得の動画10本を同時リクエスト | 全件完了 **602.0 ms** |

これは1つの環境での実測値であり、性能の保証でも、再現可能な
ベンチマーク一式でもありません。ハードウェア、
ネットワークとプロキシの出口、使用した動画は、ここでは
明示していません。コールド時の所要時間は大半を上流からの取得が占め、
上流、ネットワーク、途中のプロキシ、セッションの状態によって変動します。
この数値を前提にする前に、利用する環境で計測してください。サーバー側の
処理時間は `X-Response-Time` で、キャッシュにヒットしたかどうかは `X-Cache` で
確認できます
（[レスポンスヘッダー](docs/ja/api.md#レスポンスヘッダー)）。

## ドキュメント

ドキュメントの全一覧と読む順については [docs/ja/README.md](docs/ja/README.md) を
参照してください。まず読むのは [APIリファレンス](docs/ja/api.md)、
[設定](docs/ja/configuration.md)、
[デプロイと運用](docs/ja/deployment.md) です。デプロイを公開する前には
[セキュリティ](docs/ja/security-notes.md) も読んでください。よくある問題については
[FAQ](docs/ja/faq.md)を参照してください。バグ報告と機能要望は
[GitHub Issues](https://github.com/Yosshy-123/youtube-stream-api/issues)へ
お願いします。セキュリティに関する報告は
[セキュリティポリシー](SECURITY.ja.md)に従ってください。

貢献する場合はまず[CONTRIBUTING.ja.md](CONTRIBUTING.ja.md)を参照してください。

## 注意

- 取得時のロケールは `hl=en` / `gl=US` に固定されているため、タイトルや音声
  トラックの表示名は、そのロケールで取得した結果が返ります。結果が
  部分的になる場合があり、どの経路でも応答できない場合の
  エラーステータスは経路の失敗の仕方によって決まります
  （[APIリファレンス](docs/ja/api.md#エラー)）。
- 返されるURLには有効期限があります。`expiresInSeconds` は、組み立て時点で有効な
  各経路がそれぞれの取得時点で示した有効期間のうち最小の値であり、
  残り時間ではありません。URLを使う直前に取得し直してください
  （[URLの有効期限と使う場所](docs/ja/api.md#urlの有効期限と使う場所)）。
- 本APIはYouTubeの公式APIではありません。利用にあたってはYouTubeの
  利用規約および各コンテンツの権利者の条件に従ってください。
  本ソフトウェアのライセンスは、YouTubeやコンテンツに対するいかなる
  権利も付与しません。

## ライセンス

[GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）です。

特に本プログラムを改変し、改変版とネットワーク越しに対話する利用者がいる場合は
AGPL-3.0第13条が適用され、その利用者に、標準的または慣習的な方法で、改変版の
対応するソースコードを無償で入手する機会を提供しなければなりません。
改変していない版をそのまま動かす場合は、この義務は発生しません。
