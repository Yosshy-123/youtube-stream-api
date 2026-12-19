# youtube-stream-api

動画IDを渡すと、その動画で取得できた**適応ストリーム**（映像のみ・音声のみの形式）のURLをJSONで返すAPIです。

```bash
curl "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

## 特徴

- エンドポイントは `GET /api/stream?id=` の1つだけ
- 取得できた適応形式を返す。上流が返さない形式や、重複排除・DRC除外・形式URL／MIMEタイプの条件で除外される形式、取得できなかった経路にしかない形式は含まれない（[形式の選別条件](docs/format-selection.md)）
- 返るURLの取得は **Range GET が前提**で、素のGETは仕様として保証しない（[URLの有効期限と使う場所](docs/api.md#urlの有効期限と使う場所)）
- 並列取得とキャッシュで取得を速くする。所要時間は上流とネットワークの状態で変動する
- 取得に失敗した経路があっても、残りの経路で応答できる場合は部分的な結果を返す。その場合、失敗・期限切れ除外された経路にしかない形式・音声トラックは欠ける
- 依存パッケージゼロ（Node.js 22以降）

## クイックスタート

依存パッケージはないため、インストール作業は不要です。

```bash
git clone https://github.com/Yosshy-123/youtube-stream-api.git
cd youtube-stream-api
node server.js          # 既定はポート8080（npm start でも同じ）
curl "http://localhost:8080/api/stream?id=aqz-KE-bpKQ"
```

レスポンスは `streams.video`（映像のみ、高さ→fps→ビットレート順）と `streams.audio`（音声のみ、既定トラックの音声がある場合はその最良が先頭）の2グループ構成です。映像と音声は別々に返るため、再生・保存は組み合わせてください。並び順の詳細、フィールド定義、エラー、利用例は [APIリファレンス](docs/api.md) を参照してください。

> **公開時の警告**: 認証も呼び出し元ごとのレート制限もありません。公開前に[公開時の注意](docs/deployment.md#公開時の注意)を確認してください。

## ドキュメント

全ドキュメントの一覧と読む順は [docs/README.md](docs/README.md) を参照してください。まず読むものは [APIリファレンス](docs/api.md)、[設定](docs/configuration.md)、[デプロイと運用](docs/deployment.md) です。

## 注意

- 返るURLには有効期限があります。期限切れになったらAPIを呼び直してください（[URLの有効期限と使う場所](docs/api.md#urlの有効期限と使う場所)）。
- 本APIはYouTubeの公式APIではありません。利用にあたってはYouTubeの利用規約および各コンテンツの権利者の条件に従ってください。本ソフトウェアのライセンスは、YouTubeやコンテンツに対するいかなる権利も付与しません。

## ライセンス

[GNU Affero General Public License v3.0 only](LICENSE)（`AGPL-3.0-only`）です。

AGPL-3.0 の条件に従って利用・複製・改変・配布できます。
特に本プログラムを改変した場合、AGPL-3.0 第13条により、改変版とネットワーク越しに対話するすべての利用者に対して、
無償で、標準的または慣習的な手段により、改変版の対応するソースコードを入手する機会を提供しなければなりません
（改変していない版をそのまま動かすだけの場合は、第13条のこの義務は発生しません）。
