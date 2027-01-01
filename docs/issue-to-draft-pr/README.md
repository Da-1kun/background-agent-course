# GitHub Issue から Draft PR を作成する

2027年1月2日（JST）に、[Issue #1](https://github.com/Da-1kun/background-agent-course/issues/1) の依頼をもとに、[Temporal 最終デモの記録](../temporal-demo/README.md)への追記を含む [Draft PR #2](https://github.com/Da-1kun/background-agent-course/pull/2) を作成した。Issue 番号を指定して実行を依頼し、生成された差分と独立テストの結果を確認してから、承認 API で GitHub への公開を指示した。

以下の `curl` は検証時のリクエストを再構成したもの。POST の JSON の値は実際に送った内容で、`API` のポートは説明用。追試には Issue 連携を実装した worktree の Worker と API を、対象リポジトリとベースブランチを設定して起動する。検証用のサービスは停止済み。

### 1. GitHub Issue の依頼を確認する

Issue #1 の依頼は、`docs/temporal-demo/README.md` に「成果物の見方」という短い節を追加すること。日本語で、`patch.diff` で修正差分を、`test.log` で独立テストの実行結果を確認できると説明し、既存の検証結果と画像リンクを維持する。

### 2. Issue 番号を指定して Agent API に依頼する

操作者は `POST /runs` に Issue 番号と補足指示を送る。

```sh
API=http://127.0.0.1:3000
curl -fsSi -X POST "$API/runs" \
  -H 'Content-Type: application/json' \
  -d '{
    "options": {"issueNumber": 1},
    "prompt": "docs/temporal-demo/README.md のみを編集してください。既存の本文と画像リンクをそのまま維持し、「成果物の見方」という短い独立した節を追加してください。"
  }'
```

API は HTTP 202 で受け付ける。検証時の応答には `status: "queued"` と `runId: "c229c795-df1a-44cf-a013-ab1c55c6b518"` が入っていた。続く照会には受付時に返された `runId` を使う。

受付後、Worker が設定済みのリポジトリの GitHub API から Issue #1 のタイトルと本文を取得する。Worker は `main` から用意した作業領域で、Issue の内容と補足指示を実 Codex CLI に渡す。Codex は対象の文書を編集し、Worker がベースとの差分を収集する。

### 3. 承認前に差分と独立テスト結果を確認する

操作者は `GET /runs/:id` で状態を照会し、`awaiting_approval` になったら差分と検証結果を取得する。以下の `RUN_ID` は追試時の受付レスポンスの値に置き換える。

```sh
RUN_ID='<受付レスポンスの runId>'
curl -fsS "$API/runs/$RUN_ID"
curl -fsS "$API/runs/$RUN_ID/artifacts/patch.diff"
curl -fsS "$API/runs/$RUN_ID/artifacts/summary.json"
```

検証では修正前の文書に同じ独立テストを実行し、追加する節の検査が失敗することを確認した。修正後は Worker が差分を別のチェックアウトに適用し、Docker で独立テストを実行した。承認前に `patch.diff` が対象文書1ファイルへの4行追加だけであることを確認し、`summary.json` の `passed: true` と `verificationExitCode: 0` を確認した。テストには既存の画像リンク3件の保持も含まれる。

### 4. 承認を送り、Draft PR の作成結果を確認する

操作者は差分を確認してから、`POST /runs/:id/approve` に `{"decision":"approved"}` を送る。承認すると、Worker が作業ブランチを GitHub に push して Draft PR を作成する。

```sh
curl -fsSi -X POST "$API/runs/$RUN_ID/approve" \
  -H 'Content-Type: application/json' \
  -d '{"decision":"approved"}'
curl -fsS "$API/runs/$RUN_ID"
```

検証時は承認の応答が `{"status":"accepted"}` となり、その後の照会で `status: "completed"` と `draftPr.url` を確認した。GitHub では Draft PR #2 が `main` 向けの Draft で、Issue #1 から参照されていること、公開された差分が承認前に確認した差分と一致することを確認した。
