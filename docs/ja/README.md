# ドキュメント

[English](../README.md) | 日本語

プロジェクトの概要とクイックスタートは[トップレベルのREADME](../../README.ja.md)を参照してください。

[英語ドキュメント](../README.md)が正本で、この日本語ドキュメントはその翻訳です。

## 読む順

1. APIを使う人：[APIリファレンス](api.md) → 正確な選別条件が必要な場合は[形式の選別条件](format-selection.md)
2. 運用する人：[設定](configuration.md) → [デプロイと運用](deployment.md) → [セキュリティ](security-notes.md)
3. 仕組みを理解したい人、または変更を加えたい人：[アーキテクチャ](architecture.md) → [状態と上限](state-and-limits.md) → [開発](development.md)

困ったときは[FAQ](faq.md)を参照してください。貢献する場合はまず[CONTRIBUTING.ja.md](../../CONTRIBUTING.ja.md)を参照してください。

下の話題ごとに正本を定めます。他の文書では、その文書の読者に必要な範囲で正本を要約してよく、正本へリンクします。要約は正本と同じ変更で更新してください。

| 話題 | 正本 |
|---|---|
| 呼び出し元向けの仕様とその数値 | [APIリファレンス](api.md) |
| 形式の選別と分類 | [形式の選別条件](format-selection.md)、[用語](architecture.md#用語)、[取得経路](architecture.md#取得経路) |
| 環境変数 | [設定](configuration.md) |
| 公開・運用 | [デプロイと運用](deployment.md) |
| セキュリティと信頼境界 | [セキュリティ](security-notes.md)。報告は[セキュリティポリシー](../../SECURITY.ja.md) |
| 内部の状態・上限・期限 | [状態と上限](state-and-limits.md)、[キャッシュと状態](api.md#キャッシュと状態)、[キャッシュ](architecture.md#キャッシュ) |
| 経路の優先順位と用語 | [用語](architecture.md#用語) |
| 開発・CI | [開発](development.md)。Dependabot、リリースノート、ワークフロー、ブランチ保護の設定自体はそれぞれの設定が正本です |
| 例とベンチマーク | [トップレベルのREADME（英語）](../../README.md)。複製はすべて同時に更新します |
