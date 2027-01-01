# Temporal 最終デモの実行結果

2027年1月2日（JST）に、Temporal で Agent の失敗を確認し、Worker の停止中に経過した Timer から処理を再開し、人の承認を受けて Workflow を完了できることを確認した。Agent は Docker 上の FakeRunner を使用した。実 Codex の記録は [GitHub Issue から Draft PR を作成する](../issue-to-draft-pr/README.md) にまとめた。

実測時は Node.js 24.24.0、Temporal CLI 1.11.0（Server 1.33.0、UI 2.61.0）、Temporal TypeScript SDK 1.28.0 を使用した。Docker 内の Node.js も 24.24.0 だった。

## 再現の準備

以下は手動で再現するための例。ポート、プロンプト、待ち時間は再現用の値で、各ケースの「実測結果」は記録済みの実演を示す。

リポジトリの `agent/` で `npm ci` を実行し、[Docker イメージの準備](../../README.md#32-docker-で-fakerunner-の実行環境を分離する)に従って `background-agent-lab:local` を用意する。以下の4つのターミナルを開き、それぞれ `agent/` で同じ設定を読み込む。使用中のポートや保存先があれば、全ターミナルで空いている値に揃える。

```sh
export TEMPORAL_ADDRESS=127.0.0.1:17233
export TEMPORAL_TASK_QUEUE=background-agent-evidence-manual
export TEMPORAL_DATA_DIR="$PWD/.local/temporal-evidence-manual"
```

1. **Temporal Server** は Workflow の履歴と Timer を管理する。保存済みの履歴は UI の `http://127.0.0.1:18233` で確認する。Temporal CLI を `agent/.local/bin/temporal` に置いている場合は、下の `temporal` を `.local/bin/temporal` に置き換える。

   ```sh
   mkdir -p "$TEMPORAL_DATA_DIR"
   temporal server start-dev --ip 127.0.0.1 --port 17233 \
     --ui-ip 127.0.0.1 --ui-port 18233 --db-filename "$TEMPORAL_DATA_DIR/temporal.db"
   ```

2. **Worker** は Workflow と Activity を実行し、Docker 上の FakeRunner や独立テストを呼び出す。起動後に `RUNNING` を待つ。

   ```sh
   FAKE_RUNNER_DELAY_MS=50 FAKE_RUNNER_OUTCOME=success npm run dev:worker
   ```

3. **API** は HTTP で実行の受付、状態照会、承認、成果物取得を受け付ける。

   ```sh
   PORT=13000 RUNNER_MODE=temporal npm run dev:api
   ```

4. **操作用ターミナル** で以降の `curl` を実行する。`POST /runs` の応答は HTTP 202 で、以下の関数は応答の `runId` を取り出す。この値は Temporal UI の Workflow ID としても使える。

   ```sh
   API=http://127.0.0.1:13000
   submit() {
     curl -fsS -X POST "$API/runs" -H 'Content-Type: application/json' -d "$1" |
       jq -er '.runId'
   }
   ```

## 1. 意図的な Agent 失敗

**目的**　実行を受け付けた後で Agent が失敗した場合に、API で原因を確認できることを検証する。

**操作**　`POST /runs` の `options.faults` に `agent_failed` を指定する。受付時の ID で `GET /runs/:id` を呼び、`failed` になるまで必要に応じて繰り返す。

```sh
FAIL=$(submit '{"prompt":"失敗時の結果を確認する","options":{"faults":["agent_failed"]}}')
curl -fsS "$API/runs/$FAIL" | jq '{status, error}'
```

**実測結果**　Run ID は `a10e983f-902b-4e53-8049-30a1e6876a9b`。API は `failed` と `error.code: "agent_failed"` を返した。独立テストはスキップされ、失敗時の成果物も取得できた。画像では `FAILED` の表示と `executeAgent` の終了コード `1` を確認できる。

![Temporal UI の FAILED 表示と executeAgent の終了コード1](01-agent-failed.png)

## 2. Timer 発火と Worker 再起動

**目的**　Worker を停止しても Temporal Server が Timer の発火を記録し、Worker が再起動後にその履歴から処理を継続できることを検証する。

**操作**　`POST /runs` に `delayBeforeAgentMs` を指定し、Agent の実行前に待機を入れる。手動例では Worker を停止する時間を取るため60秒待つ。続く `faults` は初回の Activity 失敗と再試行の確認に使う。

```sh
REPLAY=$(submit '{"prompt":"Timer と再試行を確認する","options":{"delayBeforeAgentMs":60000,"faults":["create_after","collect_after","destroy_before"]}}')
printf '%s\n' "$REPLAY"
```

1. Temporal UI の `default` 名前空間でこの Workflow を開き、履歴の `Timer Started`（`TimerStarted`）を確認する。
2. Worker のターミナルで Ctrl+C を押して Worker だけを停止し、終了を確認する。Temporal Server と API は稼働させておく。
3. UI で `Timer Fired`（`TimerFired`）が追加されるまで待つ。Worker 停止前に発火していた場合は、新しい Run を作ってやり直す。
4. Worker を準備時と同じコマンドで起動し、以下の GET を `completed` になるまで必要に応じて繰り返す。

```sh
curl -fsS "$API/runs/$REPLAY" | jq '{status, result}'
```

**実測結果**　Run ID は `58f7a1e4-1c8b-4f00-86f2-ccf5ae9e3c23`。JST **02:56:51.15** に `Timer Started`（イベント11）、**02:56:51.820** に Worker の停止を確認し、**02:57:03.15** に `Timer Fired`（イベント12）が記録された。発火後、Worker の再起動を **02:57:03.988** に確認するまでは `executeAgent` のスケジュールが履歴になかった。再起動後の **02:57:04.02** に `executeAgent` がスケジュールされ（イベント16）、Workflow はイベント34で完了した。API は `completed` と `verificationExitCode: 0` を返した。

初回障害を指定した `createWorkspace`、`verifyAndCollect`、`destroyWorkspace` は試行2で、`executeAgent` は試行1で成功した。画像の見どころはイベント11・12・16と完了状態。

![Temporal UI の Timer Started 11、Timer Fired 12、executeAgent 16と完了状態](02-timer-replay.png)

## 3. 承認待ちから手動で承認

**目的**　Workflow が人の承認を待ち、Worker の再起動後も待機状態が復元され、承認シグナルで処理を終えられることを検証する。

**操作**　`POST /runs` に `approvalRequired: true` を指定し、GET で `awaiting_approval` になるまで待つ。待機状態の保持も確認する場合は、ここで Worker だけを停止して GET で `stateAvailable: false` を確認し、Worker を起動し直して `awaiting_approval` に戻ることを確認する。

```sh
APPROVAL=$(submit '{"prompt":"人の承認を待つ","options":{"approvalRequired":true}}')
curl -fsS "$API/runs/$APPROVAL" | jq '{status, stateAvailable}'
```

`awaiting_approval` を確認してから `POST /runs/:id/approve` に `{"decision":"approved"}` を送る。HTTP 202 は承認の受理を示す。Workflow の完了は次の GET で `completed` が返るまで確認する。

```sh
curl -fsSi -X POST "$API/runs/$APPROVAL/approve" \
  -H 'Content-Type: application/json' -d '{"decision":"approved"}'
curl -fsS "$API/runs/$APPROVAL" | jq '{status, result}'
```

**実測結果**　Run ID は `3eb45936-3f6b-45a9-9e4b-3245f0639ea0`。Worker 停止中に `stateAvailable: false` を、再起動後に `awaiting_approval` を確認した。承認 API は HTTP 202 を返し、その後の GET は `completed` と `verificationExitCode: 0` を返した。画像ではイベント30の `approval` Signal と入力 `"approved"`、イベント35の Workflow 完了を追える。

![Temporal UI の approval Signal と approved 入力、完了状態](03-approval.png)

画像の取得時は失敗結果のスタックトレースを閉じ、承認の画像では端末名を含む Timer 行を UI のフィルターで除外した。

## 成果物の取得と片付け

操作者は `GET /runs/:id/artifacts` で各 Run の成果物一覧を取得し、個別の URL を GET する。次の例は再開した Run の修正差分と、承認した Run の独立テスト出力を表示する。

```sh
for id in "$FAIL" "$REPLAY" "$APPROVAL"; do
  curl -fsS "$API/runs/$id/artifacts" | jq .
done

curl -fsS "$API/runs/$REPLAY/artifacts/patch.diff"
curl -fsS "$API/runs/$APPROVAL/artifacts/test.log"
```

実演では3件とも `agent.jsonl`、`agent.stderr.log`、`test.log`、`patch.diff`、`summary.json` を HTTP 200 で取得できた。再開した Run の `patch.diff` は減算から加算への変更を示した。`summary.json` は検証時点の記録で、承認後を含む現在の状態は `GET /runs/:id` で確認する。

対応するコンテナと Workspace が片付いたことを、次のコマンドで確認する。

```sh
for id in "$FAIL" "$REPLAY" "$APPROVAL"; do
  docker ps -a --filter "label=background-agent-course.run=$id" --format '{{.Names}}'
  test ! -e "$TEMPORAL_DATA_DIR/workspaces/temporal/$id" || printf 'Workspace remains: %s\n' "$id"
done
```

実演後、各 runId に対応するコンテナがなく、検証用 Workspace が空であることを確認した。再現時もコンテナ名と `Workspace remains` が出ないことを確認し、起動した API、Worker、Temporal Server の順に停止する。途中中断時は [README のキャンセル手順](../../README.md#54-キャンセルとタイムアウト)を参照する。再現用の DB と成果物はローカルに残る。
