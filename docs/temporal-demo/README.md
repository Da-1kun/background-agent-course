# Temporal 最終デモの実行結果

2027年1月2日（JST）に、Node.js 24.24.0、Temporal CLI 1.11.0（Server 1.33.0、UI 2.61.0）、Temporal TypeScript SDK 1.28.0、実 Docker 上の FakeRunner で確認した。Docker イメージ内でも `node --version` 相当の確認で `v24.24.0` を得た。既存環境とはポート、タスクキュー、SQLite DB、成果物と Workspace の保存先、Docker イメージタグを分けた。

## 結果

| ケース | API の最終状態 | Workflow ID（API の runId） |
| --- | --- | --- |
| 意図的な Agent 失敗 | `failed`、エラーコード `agent_failed` | `a10e983f-902b-4e53-8049-30a1e6876a9b` |
| Worker 停止中に Timer が発火し、再起動後に継続 | `completed`、`verificationExitCode: 0` | `58f7a1e4-1c8b-4f00-86f2-ccf5ae9e3c23` |
| 承認待ちから `approved` Signal で完了 | `completed`、`verificationExitCode: 0` | `3eb45936-3f6b-45a9-9e4b-3245f0639ea0` |

### 1. Agent 失敗

リクエストの受付後に非同期処理が失敗した場合、その結果を API で確認できることを検証する。

`agent_failed` を指定した Run では、`executeAgent` が終了コード 1 を返し、Workflow は `FAILED` になった。検証テストはスキップされ、失敗時の成果物は HTTP で取得できた。

![Temporal UI の FAILED 表示と executeAgent の終了コード1](01-agent-failed.png)

### 2. Timer 発火と Worker 再起動

Worker の停止中も、設定した時間が経過すると Temporal サーバーが Timer の発火を履歴に記録し、Worker は再起動後にその履歴に基づいて処理を続行できることを検証する。

`Timer Started`（イベント11）は **02:56:51.15**、Worker の停止確認は **02:56:51.820**、`Timer Fired`（イベント12）は **02:57:03.15**。発火後、Worker 再起動前には `executeAgent` のスケジュールが履歴にないことを確認した。Worker の再起動を **02:57:03.988** に確認し、`executeAgent` が **02:57:04.02** にスケジュールされた（イベント16）。時刻はすべて JST。

`createWorkspace`、`verifyAndCollect`、`destroyWorkspace` は初回障害を注入したため試行2で成功し、`executeAgent` は試行1で実行された。Workflow の完了はイベント34。

![Temporal UI の Timer Started 11、Timer Fired 12、executeAgent 16と完了状態](02-timer-replay.png)

### 3. 承認

人の判断を待つ状態を保持し、人が承認を送ると承認シグナルを受けて処理を続行できることを検証する。Timer のケースでは時間の経過が、承認のケースでは人の操作が待機を終えるきっかけになる。

API が `awaiting_approval` を返してから Worker を停止すると、詳細照会は `stateAvailable: false` になった。Worker 再起動後に `awaiting_approval` を再確認し、承認 API が HTTP 202 を返した後、GET で `completed` を確認した。履歴ではイベント30に `approval` Signal と入力 `"approved"`、イベント35に Workflow 完了が記録された。

![Temporal UI の approval Signal と approved 入力、完了状態](03-approval.png)

画像は専用の Orca ブラウザタブで取得した。失敗結果のスタックトレースは閉じ、承認の画像では端末名を含む Timer 行を UI のフィルターで除外した。公開する画像には実演の Workflow ID、時刻、タスクキューと関係する履歴が含まれる。

## GitHub Issue から Draft PR を作成する

2027年1月2日（JST）に、[Issue #1](https://github.com/Da-1kun/background-agent-course/issues/1) の依頼をもとに、この文書への追記を含む [Draft PR #2](https://github.com/Da-1kun/background-agent-course/pull/2) を作成した。Issue 番号を指定して実行を依頼し、生成された差分と独立テストの結果を確認してから、承認 API で GitHub への公開を指示した。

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

## 手動で再現する

1. リポジトリの `agent/` で Node.js 24.24.0 を選び、`npm ci` を実行する。[README の Docker イメージの手順](../../README.md#32-docker-で-fakerunner-の実行環境を分離する)で 24.24.0 のイメージを準備する。稼働中の環境が通常タグを使っている場合は、その環境の作業が終わってからタグを更新する。
2. 空いているポートを確認し、同じ `agent/` で Temporal Server、Worker、API 用のターミナルを開く。各ターミナルで以下の共通設定を使う。既存サービスが使うポート・キュー・保存先とは分ける。

```sh
export TEMPORAL_ADDRESS=127.0.0.1:17233
export TEMPORAL_TASK_QUEUE=background-agent-evidence-manual
export TEMPORAL_DATA_DIR="$PWD/.local/temporal-evidence-manual"
```

Temporal Server 用ターミナルで DB を起動する。初回は DB が作成され、以降は同じパスで再利用できる。履歴を空にして始める場合は全ターミナルで保存先を未使用の名前に変更する。

```sh
mkdir -p "$TEMPORAL_DATA_DIR"
.local/bin/temporal server start-dev --ip 127.0.0.1 --port 17233 \
  --ui-ip 127.0.0.1 --ui-port 18233 --db-filename "$TEMPORAL_DATA_DIR/temporal.db"
```

Worker 用ターミナルで起動し、`RUNNING` を待つ。

```sh
FAKE_RUNNER_DELAY_MS=50 FAKE_RUNNER_OUTCOME=success npm run dev:worker
```

API 用ターミナルで起動する。

```sh
PORT=13000 RUNNER_MODE=temporal npm run dev:api
```

別のターミナルでリクエストを送る。手動操作では Timer を60秒にしておき、今回の自動実演では12秒で設定した。

```sh
API=http://127.0.0.1:13000
submit() {
  curl -fsS -H 'Content-Type: application/json' -d "$1" "$API/runs" | jq -er '.runId'
}

FAIL=$(submit '{"prompt":"Intentional agent failure","options":{"faults":["agent_failed"]}}')
REPLAY=$(submit '{"prompt":"Resume after the worker restarts","options":{"delayBeforeAgentMs":60000,"faults":["create_after","collect_after","destroy_before"]}}')
APPROVAL=$(submit '{"prompt":"Complete after human approval","options":{"approvalRequired":true,"faults":["create_before"]}}')
printf '%s\n' "$FAIL" "$REPLAY" "$APPROVAL"
```

- Temporal UI の `http://127.0.0.1:18233` で `default` の履歴を開く。再開用 Run の `Timer Started` を確認したら Worker だけを停止し、`Timer Fired` が履歴に追加されてから同じ設定で再起動する。停止前に発火していた場合は再開用の Run を作り直す。
- `GET /runs/$APPROVAL` が `awaiting_approval` を返してから次の承認を送信する。HTTP 202 は受理の意味で、Workflow の完了は GET で確認する。

```sh
curl -fsSi -H 'Content-Type: application/json' -d '{"decision":"approved"}' \
  "$API/runs/$APPROVAL/approve"
```

## 成果物と片付け

実演では3件すべてで `agent.jsonl`、`agent.stderr.log`、`test.log`、`patch.diff`、`summary.json` の5点を API から HTTP 200 で取得できた。再開用 Run の差分には減算から加算への修正が含まれた。API の `completed` は検証と、必要な場合は承認まで完了したことを示す。保存された `summary.json` は検証時点の記録。

```sh
for id in "$FAIL" "$REPLAY" "$APPROVAL"; do
  curl -fsS "$API/runs/$id" | jq '{status,error,result}'
  curl -fsS "$API/runs/$id/artifacts" | jq .
  docker ps -a --filter "label=background-agent-course.run=$id" --format '{{.Names}}'
  test ! -e "$TEMPORAL_DATA_DIR/workspaces/temporal/$id" || printf 'Workspace remains: %s\n' "$id"
done

curl -fsS "$API/runs/$REPLAY/artifacts/patch.diff"
curl -fsS "$API/runs/$APPROVAL/artifacts/test.log"
```

実演後、各 runId に対応するコンテナがなく、検証用 Workspace が空であることを確認した。再現時もコンテナ名と `Workspace remains` が出ないことを確認し、起動した API、Worker、Temporal Server の順に停止する。途中中断時は [README のキャンセル手順](../../README.md#54-キャンセルとタイムアウト)を参照する。再現用の DB と成果物はローカルに残る。
