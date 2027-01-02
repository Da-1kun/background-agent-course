# Build Your Own Background Agent

小規模な Background Coding Agent を段階的に構築するハンズオン。

## 目的

GitHub Issue に相当する修正依頼を HTTP API で受け付け、独立した Workspace で Coding Agent を動かし、テスト結果とコード差分を返すシステムを作る。最後に Temporal を導入し、Worker の停止、リトライ、人間による承認待ちを扱えるようにする。

Agent Loop、ReAct、Function Calling、LangChain、LangGraph の基礎は習得済みとする。LLM とのツール実行ループは既存の Codex Harness に任せる。

参考にするのは LayerX の内製 Agent 基盤 haro。最初はローカルで開発し、クラウドへの展開は発展課題とする。

### 学習完了時の目標

- [ ] Coding Agent をプログラムから起動・中断し、構造化された実行イベントを取得できる
- [ ] HTTP リクエストから独立した非同期処理を設計できる
- [ ] タスク単位で Workspace を生成・隔離・削除できる
- [ ] Agent の実行結果とテスト結果を検証できる
- [ ] Temporal の Workflow / Activity / Event History / Replay を説明できる
- [ ] Worker 障害・リトライ・冪等性・承認待ちを実験できる
- [ ] Harness、Sandbox、Orchestration の責務と障害境界を説明できる

## 完成イメージ

```mermaid
flowchart TD
    API[Hono API] --> T[Temporal Workflow]
    T --> W[Worker / Activities]
    W --> M[Workspace Manager]
    M --> A[Sandbox A]
    M --> B[Sandbox B]
    A --> CA[Codex]
    B --> CB[Codex]
    CA --> R[Artifacts]
    CB --> R
    API --> R
    U[Reviewer] -->|承認・キャンセル| API
```

API は修正依頼を受け付けて runId を返す。Worker はタスク専用の作業領域を用意し、Agent を起動する。独立したテスト実行によって修正を検証し、差分・ログを保存する。人間は runId を使って進行状況や成果物を確認できる。

最終段階でも GitHub への push や PR 作成は必須にしない。ローカルの Git diff を成果物とすることで、本番の認証情報や外部システムへの書き込みなしで設計を学べる。

## 技術スタック

| 技術 | 用途 |
| --- | --- |
| Node.js 24 LTS、TypeScript | API と Temporal Worker |
| Hono + @hono/node-server | HTTP API |
| Codex CLI | 既存 Harness の非対話実行 |
| Docker | タスクごとの実行環境 |
| Temporal CLI + TypeScript SDK | Durable Execution |
| Git | Workspace の初期化と差分の取得 |
| node:test | 修正対象のテスト |
| Vitest（任意） | API・Worker のテスト |

最初は Redis、PostgreSQL、Kubernetes、Web UI、Remote MCP を導入しない。Temporal 導入前の簡易キューと、導入後の永続的な Workflow を比較する。Temporal Server はローカルの開発用サーバーを使う。

## 学習の進め方

すべてのステップで `agent/` の Node.js プロジェクトを使う。ステップが完成するたびにコミットし、次のステップでは同じファイルを拡張する。各ステップの変更は、その前後のコミットを比較して確認できる。

| Step | 実装内容 | 目安 |
| --- | --- | --- |
| 1 | Codex をプログラムから実行 | 1時間 |
| 2 | API、簡易キュー、状態管理 | 1〜2時間 |
| 3 | Docker Workspace、並列実行、成果物 | 2〜3時間 |
| 4 | Workflow、Activity、Worker、Replay | 2〜3時間 |
| 5 | 障害注入、冪等性、承認、キャンセル | 2〜3時間 |
| 6（任意） | Issue / Webhook による自動起動 | 1〜2時間 |
| 7（任意） | AgentCore 等への抽象化・比較 | 別途検討 |

必須は Step 1〜5（概算 8〜12時間）。すでに使い慣れている部分は完了条件を確認して先に進んでよい。

> 実装ガイドとして設計・手順・主要なコード例を示す。完成済みのソースコード一式ではない。API ハンドラや各 Activity の詳細は演習として実装する。

## 0. セットアップ

### 前提

- macOS / Linux、Git、Node.js 24.24.0 以降の 24 系、npm
- Docker Desktop など Docker Engine が利用できる環境
- Codex CLI（認証済み。実モデルを使用する場合のみ）
- Temporal CLI（Step 4 以降）

```bash
node --version
npm --version
git --version
docker version
codex --version
# Step 4 以降
temporal --version
```

ホストの Node.js は `agent/.node-version` に記載の 24.24.0 を使用する。Node.js 26 は Active LTS だが、このプロジェクトが固定する Temporal TypeScript SDK 1.28.0 の公式対応は 24 系まで。Node.js の型定義も 24 系を使用する。[Node.js リリーススケジュール](https://github.com/nodejs/Release/blob/main/schedule.json) · [Temporal SDK 1.28.0 の要件](https://github.com/temporalio/sdk-typescript/blob/v1.28.0/README.md#requirements)

新規の学習用リポジトリで開始する。既存の langchain-course / langgraph-course は変更不要。

```bash
mkdir background-agent-course
cd background-agent-course
git init
```

リポジトリ直下にこの README と .gitignore を配置する。以下の .gitignore はすべてのステップに適用される。

```gitignore
node_modules/
.env
.env.*
!.env.example
.local/
workspaces/
artifacts/
dist/
```

以降のステップで使う Node.js プロジェクトを初期化する。

```bash
mkdir agent
cd agent
npm init -y
npm install -D typescript tsx @types/node
npx tsc --init
```

TypeScript は Node.js 向けに設定する。package.json の scripts に以下を追加する。

```json
{
  "scripts": {
    "typecheck": "tsc --noEmit"
  }
}
```

Hono は Step 2、Temporal SDK は Step 4 で追加する。依存関係はプロジェクトの lockfile で固定する。

以降のファイルパスやコマンドは、特に記載がなければ `agent/` を基準とする。

### 修正対象の小さなアプリ

外部パッケージへの依存をなくし、モデルなしでも再現できる Fixture を使う。

`fixtures/buggy-app/calculate.mjs`

```javascript
export function add(a, b) {
  return a - b;
}
```

`fixtures/buggy-app/calculate.test.mjs`

```javascript
import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./calculate.mjs";

test("adds two numbers", () => {
  assert.equal(add(2, 3), 5);
});

test("handles negative numbers", () => {
  assert.equal(add(-2, 3), 1);
});
```

```bash
node --test fixtures/buggy-app/calculate.test.mjs
```

失敗することが初期状態として正しい。Fixture は一切書き換えず、毎回新しい Workspace にコピーする。

### 最終的なディレクトリ構成

```text
background-agent-course/
├── README.md
├── .gitignore
└── agent/
    ├── package.json
    ├── package-lock.json
    ├── tsconfig.json
    ├── fixtures/buggy-app/
    ├── sandbox/Dockerfile
    ├── src/
    │   ├── api.ts
    │   ├── domain.ts
    │   ├── queue.ts
    │   ├── runner/
    │   ├── workspace/
    │   ├── workflows.ts
    │   ├── activities.ts
    │   └── worker.ts
    └── tests/
```

ツリーは後続ステップで追加するファイルも含めた構成例。作業中に生成する `.local/`、`workspaces/`、`artifacts/` はプロジェクトの配下に置く。

### 次のステップへの進み方

完成したステップの変更をリポジトリのルートでコミットし、`agent/` で次のステップを続ける。ソースや Fixture の履歴は各コミットに残る。秘密情報は Git で追跡しない。

以下は Step 1 から Step 2 への移行例。リポジトリ直下で実行する。

```bash
git add README.md .gitignore agent
git commit -m "Complete step 01: harness"
git log --follow --oneline -- agent/package.json
git show HEAD -- agent
cd agent
```

ステップ間の変更をまとめて見る場合は、`git diff --find-renames <前のステップのコミット> <次のステップのコミット>` を実行する。

過去のステップの API を同時に起動する場合はポートを分ける。Step 4 以降の Temporal Server を同時に起動する場合もポートと DB ファイルを分けるか、共通の Server に接続して Task Queue 名をステップごとに分ける。

---

## Step 1. Harness の再利用

**学ぶこと** — Agent Loop の外側から Coding Agent を制御する。

### 1.1 CLI で実行する

単独のテスト用リポジトリを作成する。

```bash
mkdir -p .local/smoke
cp -R fixtures/buggy-app/. .local/smoke/
(
  cd .local/smoke
  git init
  git add .
  git -c user.name=Lab -c user.email=lab@example.invalid commit -m "initial fixture"
  codex exec --json --sandbox workspace-write \
    "calculate.mjs の不具合を修正してください。テストファイルは変更せず、node --test で確認してください。"
  node --test
  git diff HEAD
)
```

Codex CLI の非対話モードは保存済みの認証を利用できる。課金や組織の利用ポリシーを事前に確認する。実モデルの実行は自身で作成したこの Fixture のみに限定する。

`--json` では標準出力から JSONL イベントが得られる。標準エラー出力は別で取得する。

### 1.2 Runner のインターフェースを設計する

`src/runner/types.ts` の例。

```typescript
export type RunInput = {
  runId: string;
  cwd: string;
  prompt: string;
};

export type RunnerResult = {
  exitCode: number | null;
  threadId?: string;
  logPath: string;
};

export interface AgentRunner {
  run(input: RunInput, options?: {
    signal?: AbortSignal;
  }): Promise<RunnerResult>;
}
```

実装内容

- CodexRunner は Node.js の `spawn` を使い、プロンプトを引数配列として渡す。シェル文字列に埋め込まない。
- JSONL を行単位でパースし、`thread.started` の thread ID とイベントを取得する。
- stdout / stderr を保存し、プロセス終了・失敗・タイムアウトを区別する。
- FakeRunner は数秒待機した後、`calculate.mjs` を正しい実装に書き換える。同じ契約で成功・失敗・遅延を再現できるようにする。
- 呼び出しごとに Workspace を使い回さない。
- Agent の自己申告と独立したテストの成功を区別する。

起動部分の例。

```typescript
import { spawn } from "node:child_process";

const child = spawn(
  "codex",
  ["exec", "--json", "--sandbox", "workspace-write", prompt],
  { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] },
);
```

実装時に error/close イベント、出力の上限、タイムアウト、AbortSignal に連動した停止も扱う。CLI の対応オプションは `codex exec --help` で確認する。

### 1.3 完了条件

- [ ] 実際の Codex で Fixture を修正し、テストが通る
- [ ] CLI の実行イベントを TypeScript から取得できる
- [ ] Runner を FakeRunner に置き換えられる
- [ ] 失敗とタイムアウトが呼び出し元に伝わる
- [ ] Fixture の原本が変更されていない

リポジトリ直下に戻り、「次のステップへの進み方」の手順でコミットして次へ進む。

---

## Step 2. Agent as API

**学ぶこと** — Agent を非同期の API として扱う。

作業ディレクトリは引き続き `agent/`。Step 1 をコミットした後、以下を追加する。

```bash
npm install hono @hono/node-server
npm pkg set scripts.dev:api="tsx src/api.ts"
```

### 2.1 API を設計する

| Method | Path | 機能 |
| --- | --- | --- |
| POST | /runs | 新しい実行を開始（202 Accepted） |
| GET | /runs/:id | 状態・結果を取得 |
| GET | /runs/:id/artifacts | 成果物の一覧・参照 |
| POST | /runs/:id/cancel | キャンセル要求（Step 5 で完成） |
| POST | /runs/:id/approve | 承認・却下（Step 5 で追加） |

最初はローカル用 API を 127.0.0.1:3000 で起動する。外部公開・認証・CORS は対象外。

`POST /runs` の入力

```json
{
  "prompt": "calculate.mjs の不具合を修正して"
}
```

レスポンス（HTTP 202）

```json
{
  "runId": "server-generated-uuid",
  "status": "queued"
}
```

### 2.2 状態遷移を定義する

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> provisioning
    provisioning --> running
    running --> verifying
    verifying --> completed
    verifying --> awaiting_approval
    awaiting_approval --> completed
    awaiting_approval --> rejected
    provisioning --> failed
    running --> failed
    verifying --> failed
    queued --> cancelled
    running --> cancelling
    verifying --> cancelling
    awaiting_approval --> cancelling
    cancelling --> cancelled
```

Step 2 では青写真のうち queued / running / completed / failed だけでもよい。Step 3 で provisioning / verifying、Step 5 で承認・キャンセルを完成させる。それ以外の状態からのキャンセルも実装時に考慮する。

Run のデータ例。

```typescript
type Run = {
  id: string;
  prompt: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  workspaceId?: string;
  artifactId?: string;
  error?: { code: string; message: string };
};
```

### 2.3 簡易キュー

初期実装では `Map<string, Run>` と FIFO キューを用いる。API と Worker は同一プロセスで、enqueue 後すぐに HTTP レスポンスを返す。並列数は最大 2 とする。

```mermaid
flowchart TD
    A[POST /runs] --> B[Runを作成]
    B --> Q[In-memory queue]
    B --> C[202 + runId]
    Q --> W[Worker loop]
    W --> R[AgentRunner]
    R --> M[状態を更新]
```

注意点

- ここでのキューは学習用。プロセスの停止で Run とキューは失われる。
- 重い処理は子プロセスで実行し、HTTP のイベントループをブロックしない。
- 同一 runId の二重処理は禁止する。外部からの runId や任意パスは受け付けない。
- 入力サイズ、並列実行数、実行時間を制限する。

### 2.4 動作確認

```bash
npm run dev:api

# 別ターミナル
curl -i -X POST http://127.0.0.1:3000/runs \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"calculate.mjsの不具合を修正して"}'

# 返された ID で置き換える
RUN_ID="実際のrunId"
curl "http://127.0.0.1:3000/runs/${RUN_ID}"
```

RUN_ID に実際の ID を設定してから実行する。

### 2.5 完了条件

- [ ] 20 秒待つ FakeRunner でも、POST は処理完了を待たずに 202 を返す
- [ ] GET で状態遷移を確認できる
- [ ] 実行の成功・失敗が区別される
- [ ] 同時に 3 件投げると最大 2 件が動き、残り 1 件はキューに残る
- [ ] API を強制終了すると状態が失われることを確認する

Step 4 の Temporal 導入後、この最後の振る舞いがどう変わるかを比較する。

---

## Step 3. Workspace と Sandbox

Step 2 をコミットしたら、同じプロジェクトに Workspace と Sandbox を追加する。

**学ぶこと** — タスクごとの作業環境、リソース分離、成果物の回収。

### 3.1 Workspace Provider

```typescript
export interface WorkspaceProvider {
  create(runId: string): Promise<{ id: string; path: string }>;
  collect(runId: string): Promise<{ artifactId: string }>;
  destroy(runId: string): Promise<void>;
}
```

- Workspace の ID はサーバーが生成した runId から決める。
- Fixture を Workspace にコピーし、Git リポジトリを初期化する。
- 初期コミットの SHA を保存する。
- 同じ runId の作成処理がリトライされても、既存の作業を破壊しない。
- 初期化途中の領域は marker 等で判別し、再初期化または復旧する。
- テスト、差分取得、ログ回収後に Workspace を削除する。
- 成果物は Workspace の外側に保存する。

### 3.2 Docker で FakeRunner の実行環境を分離する

最初にモデルを使わない Docker Runner を作る。テストと差分の取得には外部ネットワークが不要なので、ネットワークを無効化できる。

`sandbox/Dockerfile`

```dockerfile
FROM node:24.24.0-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
COPY fake-runner.mjs /opt/agent/fake-runner.mjs
WORKDIR /workspace
```

```bash
docker build -t background-agent-lab:local -f sandbox/Dockerfile sandbox
```

コンテナでは FakeRunner と Fixture の独立テストを実行する。ホストの Temporal Worker と同じ Node.js 24.24.0 を Docker 公式イメージで指定する。[Node Docker 公式イメージ](https://hub.docker.com/_/node)

Worker から Docker を起動する例。事前に作成した Workspace の絶対パスを `WORKSPACE` に、runId を `RUN_ID` に設定する。

```bash
docker run --rm --init \
  --name "agent-${RUN_ID}" \
  --network none \
  --cpus 1 --memory 512m --pids-limit 128 \
  --cap-drop ALL --security-opt no-new-privileges \
  --user "$(id -u):$(id -g)" \
  --env HOME=/tmp \
  --mount "type=bind,source=${WORKSPACE},target=/workspace" \
  --workdir /workspace \
  background-agent-lab:local \
  node --test
```

未修正の Fixture では失敗する。FakeRunner としてコンテナ内で `calculate.mjs` を修正する処理も実装し、修正後は同じコマンドで成功させる。コマンド引数は固定のプログラムと引数配列にする。

イメージをビルド後、`RUNNER_MODE=docker npm run dev:api` で起動すると、Step 2 と同じ API から Docker FakeRunner を使える。検証は別のコンテナで行い、Workspace を読み取り専用でマウントする。`RUN_DOCKER_SMOKE=1 npm test` で Docker 統合テストを実行する。

### 3.3 実モデルと Docker の統合（発展）

Step 1 の CodexRunner をコンテナ内で動作させれば、実モデルを使った完全なリモート実行形態に近づく。Codex CLI をイメージに追加し、対象 OS/CPU で SDK・CLI の Sandbox が動作することを確認する。

ただし `--network none` のままでは外部モデル API を呼び出せない。実モデルを使う場合は、推論アクセスを制御するプロキシや適切な egress 制御を設けることが望ましい。認証方式も別途設計する。

個人の学習では Step 1 の実モデル動作と Step 3 の Docker FakeRunner を分けて確認してもよい。Step 5 までの障害実験は FakeRunner で再現できる。コンテナ内で実モデルを動かす統合はネットワーク・認証の要件を理解できた段階で行う。

Docker のデフォルトのネットワークは宛先を限定する仕組みではない。API キー・GitHub トークン・個人のホームディレクトリ・Docker Socket を実行環境へ無条件に渡さない。Sandbox 内の任意コードに見える認証情報は流出し得る。ホスト側の Worker だけが Docker を操作する。

### 3.4 成果物

```text
artifacts/<runId>/
├── patch.diff
├── agent.jsonl
├── agent.stderr.log
├── test.log
└── summary.json
```

- `patch.diff` は初期コミットからの差分を取得する。追跡されていないファイルも必要に応じて index に追加して取得する。
- テストの判定には終了コードを使う。
- テストファイルの改変は失敗扱いとし、検証用テストは信頼できる初期版を使う。
- ログには秘密情報を含めない。サイズ制限を設ける。
- 成果物を確実に保存した後に Workspace を削除する。
- 強制終了などで残ったコンテナと Workspace の回収手段を用意する。runId で対象を識別し、実行中のものは削除しない。

Docker モードの成果物は `GET /runs/:id/artifacts` に表示され、一覧の URL から取得できる。API の強制終了で残った Workspace とコンテナは、元の API プロセスの終了を確認してから `npx tsx src/workspace/recover.ts <runId>` で回収する。成果物はディスクに残る。

### 3.5 完了条件

- [ ] 2 つの同時実行でファイル変更が混ざらない
- [ ] ホストの Fixture は変更されない
- [ ] Docker コンテナから外部ネットワークへアクセスできない（FakeRunner）
- [ ] Agent の実行後、独立したテストが成功・失敗を判定する
- [ ] Workspace を削除しても成果物を取得できる
- [ ] メモリ制限・タイムアウト・失敗時にも不要なコンテナが残らない（通常終了経路）

---

## Step 4. Temporal の導入

Step 3 をコミットしたら、同じプロジェクトに Temporal を追加する。

**学ぶこと** — キューと進捗管理を Durable Execution に移行する。

### 4.1 ローカル環境を起動する

```bash
npm install @temporalio/client @temporalio/worker @temporalio/workflow @temporalio/activity
npm pkg set scripts.dev:worker="tsx src/worker.ts"
mkdir -p .local
temporal server start-dev --db-filename .local/temporal.db
```

Web UI は <http://localhost:8233>。SDK の接続先は localhost:7233、Namespace は default とする。ローカル開発用サーバーは本番用途には使わない。

### 4.2 責務の分離

| コンポーネント | 役割 |
| --- | --- |
| Hono API | HTTP の受付、Temporal Client |
| Temporal Server | Event History、Task Queue、実行状態の永続化 |
| Worker | Workflow と Activity の実行 |
| Workflow | タスクの順序、状態遷移、待機、異常時の分岐 |
| Activity | Docker、Agent CLI、ファイル、外部 API の操作 |
| Artifact Store | Git diff、実行ログ、検証結果 |

```mermaid
flowchart TD
    A[Hono API] --> S[Temporal Server]
    S --> H[(Event History)]
    S <-->|Task Queue| W[Worker]
    W --> WF[Workflow]
    W --> ACT[Activities]
    ACT --> D[Docker Workspace]
    ACT --> R[Agent Runner]
    ACT --> F[(Artifact Store)]
```

### 4.3 Workflow のコード例

Activity の型だけを import する。Workflow 内で Docker、HTTP、日時取得の非決定的な操作、ファイル I/O、LLM 呼び出しを直接行わない。

`src/workflows.ts`（実装の骨格）

```typescript
import {
  ActivityCancellationType,
  ApplicationFailure,
  CancellationScope,
  proxyActivities,
} from "@temporalio/workflow";
import type * as activities from "./activities";

const a = proxyActivities<typeof activities>({
  startToCloseTimeout: "5 minutes",
  scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 3 },
});

const runner = proxyActivities<typeof activities>({
  startToCloseTimeout: "15 minutes",
  heartbeatTimeout: "30 seconds",
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  retry: { maximumAttempts: 1 },
});

export async function codingWorkflow(input: {
  runId: string;
  prompt: string;
}) {
  try {
    await a.createWorkspace(input.runId);
    await runner.executeAgent(input);
    const result = await a.verifyAndCollect(input.runId);
    if (!result.passed) {
      throw ApplicationFailure.nonRetryable("Independent tests failed");
    }
    return { artifactId: result.artifactId };
  } finally {
    await CancellationScope.nonCancellable(async () => {
      await a.destroyWorkspace(input.runId);
    });
  }
}
```

上記の runner はリトライを無効化している。Agent が既にファイルを書き換えた状態で安全に再実行できるかを判断するため、Step 5 で復旧契約を追加する。長時間 Activity は 30 秒以内に定期的に heartbeat を送る実装を必須とする。

注意点

- 実際の各 Activity の timeout は処理に合わせて個別に設定する。
- テスト失敗を無制限に繰り返さない。業務上の失敗として非リトライ・終了扱いにする。
- `finally` のクリーンアップが機能するのは Workflow が処理を継続できる場合。強制 terminate では実行されない可能性があるため TTL による別の回収手段が必要。
- クリーンアップ失敗が元の失敗を隠さないよう、実装で原因を記録する。
- Activity の入力・戻り値も履歴に保存され得る。秘密情報や大量の Agent ログを渡さない。ID・小さな結果を返す。

### 4.4 Activities を実装する

`src/activities.ts` のエクスポート関数を実装する。

| Activity | 入力 | 出力 | 方針 |
| --- | --- | --- | --- |
| createWorkspace | runId | void | 同一 ID で再実行可能 |
| executeAgent | runId / prompt | void | 実行中の処理を識別、heartbeat、取消対応 |
| verifyAndCollect | runId | passed / artifactId | テストと成果物を保存 |
| destroyWorkspace | runId | void | 対象がなくても成功扱い |

Step 3 までの Runner と Workspace Provider を Activity の内部から再利用する。destroyWorkspace は対象コンテナの停止を確認してから削除する。終了コードが失敗の場合もログを回収し、非リトライの失敗として扱う。

### 4.5 Worker を登録する

`src/worker.ts` の例（CommonJS として実行する設定の場合）。

```typescript
import { NativeConnection, Worker } from "@temporalio/worker";
import * as activities from "./activities";

async function main() {
  const connection = await NativeConnection.connect({
    address: "localhost:7233",
  });
  try {
    const worker = await Worker.create({
      connection,
      taskQueue: "background-agent",
      workflowsPath: require.resolve("./workflows"),
      activities,
      maxConcurrentActivityTaskExecutions: 2,
    });
    await worker.run();
  } finally {
    await connection.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
```

ESM を使う場合は workflowsPath の解決方法をプロジェクト設定に合わせる。

### 4.6 Hono API を Temporal Client に接続する

```typescript
import { Client, Connection } from "@temporalio/client";
import { randomUUID } from "node:crypto";
import type { codingWorkflow } from "./workflows";

const connection = await Connection.connect({
  address: "localhost:7233",
});
const client = new Client({ connection, namespace: "default" });

const runId = randomUUID();
await client.workflow.start<typeof codingWorkflow>("codingWorkflow", {
  taskQueue: "background-agent",
  workflowId: runId,
  args: [{ runId, prompt }],
});
```

上記は POST /runs 内で行う処理の一部。最大並列 Activity 数は Workflow 全体の並列数と別であるため、Workspace 数自体にも上限が必要なら専用の制御を追加する。Client / Connection は API プロセスの初期化時に共有する。API は Workflow の完了を待たずに返す。

GET /runs/:id では Workflow Handle の describe() で Temporal の実行状態を取得する。細かな業務状態は Workflow 内に保持し、Step 5 の Query で取得する。Worker 停止時の Query の失敗は一時的な取得不可として処理し、Workflow の失敗と混同しない。

### 4.7 実行確認

ターミナルを分け、それぞれ `agent/` をカレントディレクトリとして起動する。

```bash
# 1. Temporal Server
temporal server start-dev --db-filename .local/temporal.db

# 2. Worker
npm run dev:worker

# 3. API
RUNNER_MODE=temporal npm run dev:api
```

Worker は Step 3 でビルドした `background-agent-lab:local` と Docker Engine を使う。Temporal CLI をプロジェクトの `.local/bin/temporal` に置いた場合はサーバー起動コマンドにそのパスを使う。ポートを変える場合は API と Worker の両方に同じ `TEMPORAL_ADDRESS` を設定する。

Step 2 と同じ curl でリクエストを送信する。独立したポートと SQLite DB で、API・Server の再起動と Worker 停止中の受付を確認するには `RUN_TEMPORAL_SMOKE=1 npm test` を使う。

Web UI で Workflow の開始、Activity のスケジュールと完了、実行結果、履歴を確認する。

### 4.8 完了条件

- [ ] Step 2 と同じ API で実行できる
- [ ] Workflow ID と runId を対応付けられる
- [ ] API を再起動しても Workflow が継続する
- [ ] Worker が起動していない状態で開始し、起動後に処理できる
- [ ] Temporal Server の再起動後もローカル DB を使って履歴が保持される
- [ ] Hono API と Worker を独立したプロセスとして動かせる

---

## Step 5. 障害復旧と承認フロー

Step 4 をコミットしたら、同じプロジェクトに障害復旧と承認フローを追加する。

**学ぶこと** — Temporal の保証範囲、冪等性、人間との協調。

この Step が最も重要。障害注入には FakeRunner を使う。

### 5.1 Workflow の Replay を実験する

createWorkspace の完了後、Agent の起動直前に Workflow 内で長めの Temporal Timer を入れる。

1. Run を開始する。
2. Web UI で createWorkspace の完了イベントと Timer を確認する。
3. Worker を停止する。Temporal Server は継続させる。
4. Timer が経過してから Worker を再起動する。
5. 完了済み Activity の副作用が再実行されず、次の Activity から処理が継続することを確認する。

これは Event History に基づく Replay の確認。停止した OS プロセスのメモリが復元されるわけではない。

### 5.2 Activity のリトライと冪等性

Activity に障害注入スイッチを設ける。最初の試行だけ副作用を起こした後、結果を返す前にエラーまたは Worker の停止を発生させる。

| 実験 | 期待する結果 |
| --- | --- |
| Workspace 作成前に失敗 | リトライによって作成される |
| Workspace 作成後、結果通知前に失敗 | 同じ Workspace を再利用する |
| Agent 実行中に Worker を停止 | heartbeat / timeout により失敗を検出する |
| 成果物保存後、結果通知前に失敗 | 同じ成果物を重複生成しない |
| Workspace 削除を一時的に失敗させる | リトライして削除する |

Temporal の Activity は複数回実行される可能性がある。完了済みの Activity が Replay で省略されることと、Activity 自体の副作用の exactly-once は区別する。

冪等性の設計例

- Workspace 名は runId を使用する。
- 成果物は runId 単位に保存し、一時ファイルへの出力後に rename して公開する。
- Agent の実行 ID とコンテナ名を永続化し、再試行時に既存実行や結果を照会する。
- 制御プロセスが失われた場合は、実行中コンテナを停止してから初期コミットへ復元した新しい Workspace で再実行するか、明示的に失敗として扱う。
- 自動リトライを許可するのは再実行条件と重複防止が定義できた Activity のみ。

永続化の対象を区別する。

| 状態 | 保存場所 |
| --- | --- |
| タスク進捗 | Temporal Event History |
| コードの変更途中 | Workspace のディスク |
| Agent の会話履歴 | Harness のセッション保存先 |
| テスト結果・差分 | Artifact Store |
| 外部副作用の識別子 | アプリケーション側の永続ストア（必要に応じて） |

### 5.3 承認待ちと Query

Workflow 内に業務状態と承認結果を持たせる。承認は Signal、状態照会は Query で実装する。

```typescript
import {
  condition,
  defineQuery,
  defineSignal,
  setHandler,
} from "@temporalio/workflow";

export const approvalSignal = defineSignal<["approved" | "rejected"]>("approval");
export const statusQuery = defineQuery<string>("status");
```

Workflow 内部の考え方。

```typescript
let status = "provisioning";
let decision: "approved" | "rejected" | undefined;

setHandler(statusQuery, () => status);
setHandler(approvalSignal, (value) => {
  if (status === "awaiting_approval" && decision === undefined) {
    decision = value;
  }
});

// Workspace 起動、Agent 実行、テスト、成果物保存
// 作業環境はここで削除してよい。成果物は残す。
status = "awaiting_approval";
const received = await condition(() => decision !== undefined, "1 hour");

if (!received) {
  status = "rejected"; // 承認期限切れ（理由は別に記録）
} else {
  status = decision === "approved" ? "completed" : "rejected";
}

return { status };
```

Signal が受理されても承認処理が完了したことを意味しない。API は 202 を返し、Query で結果を確認する。受付時点で値と対象 Run を検証する。同期的な確定結果が必要なら Temporal Update を検討する。

```bash
curl -i -X POST "http://127.0.0.1:3000/runs/${RUN_ID}/approve" \
  -H 'Content-Type: application/json' \
  -d '{"decision":"approved"}'
```

承認待ちに入った後に Worker を止め、再起動後も待機状態が復元されることを確かめる。

### 5.4 キャンセルとタイムアウト

- API から対象 Workflow Handle の cancel() を呼ぶ。
- 実行中 Activity は heartbeat と cancellation signal に対応する。
- 子プロセスまたは名前付き Docker コンテナを停止し、停止の完了を確認する。
- 成果物を回収できる場合は失敗・中断時のログも保存する。
- 非キャンセル可能な Cleanup Scope と TTL 回収を組み合わせる。
- Workflow のキャンセル要求と実行環境の停止完了は区別する。

キャンセルは `POST /runs/:id/cancel` で要求し、終了は `GET /runs/:id` で確認する。Worker 停止中に Query で詳細状態を取得できないときは、GET に `stateAvailable: false` が含まれる。

強制 terminate で残ったリソースは、`npx tsx src/temporal/gc.ts <runId>` で回収する。API と Worker と同じ `TEMPORAL_ADDRESS` と保存先（設定時は `TEMPORAL_DATA_DIR`）を使う。このコマンドは終了から1時間経過した Workflow にだけ作用する。検証用の TTL は `TEMPORAL_GC_TTL_MS` で設定できる。Temporal が保持するのは履歴であり、Workspace と成果物のファイルは同じホスト側のディスクに保存する。

### 5.5 完了条件

- [ ] Event History で Replay の挙動を説明できる
- [ ] リトライで Workspace や成果物が重複しない
- [ ] Agent 実行失敗はテスト失敗、タイムアウト、キャンセルと区別される
- [ ] 承認待ち中に Worker を再起動しても復旧する
- [ ] 承認・却下・期限切れを処理できる
- [ ] キャンセルで Agent プロセスとコンテナが停止する
- [ ] Temporal の状態管理だけでは復元されない状態を説明できる

> ここまでで Background Agent の主要な設計を理解できる。Temporal を導入しても、任意の瞬間から Agent の処理を再開できるという保証はない。

---

## Step 6. イベント駆動の Agent（任意）

Step 5 をコミットしたら、同じプロジェクトに Webhook を追加する。

GitHub Issue の作成を模した Webhook から Workflow を開始する。

最初はローカルのダミー Payload で確認する。本物の GitHub Webhook を接続する場合は、署名検証（生の request body を使う HMAC SHA-256）、対象リポジトリの allowlist、イベントフィルタ、認証・認可を別途実装する。

- Webhook を受け付けたら runId を決定する。
- delivery ID / event ID などを使って重複配送を防ぐ。重複防止の保持期間を設計する。
- イベントの内容を信頼済みの指示として扱わず、調査対象データとして渡す。
- テスト成功後に Draft PR を作成する機能を追加する場合、権限を限定した GitHub App を用意し、同一 runId の PR を重複作成しない設計にする。
- 最終的なマージは人間が実施する。

完了条件

- [ ] ダミーの Issue 作成イベントが Agent を自動起動する
- [ ] 同じイベントを 2 回送っても Workflow が重複しない
- [ ] 実行結果が元のイベントと紐づく

---

## Step 7. マネージド Sandbox への移行検討（任意）

直前のステップ（Step 6 を省略する場合は Step 5）をコミットしたら、同じプロジェクトで検討を続ける。

Provider を差し替えられる構成にしたうえで、Docker とマネージド実行環境の違いを検討する。

```mermaid
flowchart TD
    W[Temporal Activity] --> P[Workspace Provider]
    P --> D[Local Docker]
    P --> A[Amazon Bedrock AgentCore]
    P --> E[E2B / Daytona / Modal]
```

候補をすべて実装する必要はない。AWS 利用経験を踏まえると、次に調査する対象は Amazon Bedrock AgentCore Runtime が有力。

2026年11月発表の Runtime V2 では、セッションごとに Firecracker microVM で分離でき、最大 8 vCPU / 32 GB、10 GB までのコンテナイメージに対応する。microVM のライフタイム制約などは実際の利用時に確認する。

AgentCore は汎用の Docker API そのものではない。Workspace Provider の契約、実行方式、成果物の回収方法を再設計する場合がある。

### マネージド Sandbox に移した場合の処理順

| 順序 | 現在のローカル処理 | 移行後のイメージ |
| --- | --- | --- |
| 1. 作業領域を用意 | [`workspace/provider.ts`](agent/src/workspace/provider.ts) と [`workspace/recover.ts`](agent/src/workspace/recover.ts) が作成・削除・残存リソースの回収を扱う。 | Sandbox API で作成・削除する。Run ID と各 Sandbox ID の対応を永続化し、中断や異常終了で残った Sandbox も照合して回収する。 |
| 2. 修正と独立検証 | [`runner/codex.ts`](agent/src/runner/codex.ts) はローカルプロセスを起動し、[`runner/docker.ts`](agent/src/runner/docker.ts) はコンテナを実行する。[`verify.ts`](agent/src/verify.ts) がテストを起動するか、実行を委譲する。 | 修正用 Sandbox で Codex を実行する。別の独立検証用 Sandbox に同じベースと修正差分を渡し、運用者が管理するテストをコマンドとして実行する。 |
| 3. 成果物を保存して片付ける | Worker と API が同じホスト上の成果物パスを使う。 | 差分とテスト結果を Sandbox から明示的に転送し、Run ID に紐づけて永続ストレージに保存する。保存を確認したら、修正用と独立検証用の Sandbox を削除できる。 |
| 4. 承認後に公開 | Temporal Workflow が承認待ちを管理する。 | テスト成功時は Sandbox の削除後も Temporal が承認待ちを保持する。承認後、GitHub 連携を担う Activity が保存済みの差分を使って作業ブランチを push し、Draft PR を作成する。 |

最後の GitHub 公開は [Issue デモの検証記録](docs/issue-to-draft-pr/README.md) にある公開手順に対応する。デモ側の `agent/src/issue/activities.ts` が公開処理を呼び出し、`agent/src/issue/github.ts` が Git と GitHub API を扱う。これらは `main` に含まれていない。

### 比較観点

| 観点 | 確認内容 |
| --- | --- |
| Isolation | コンテナ共有カーネルと microVM の違い |
| Startup | イメージのサイズ・起動時間 |
| Lifecycle | 最大実行時間・停止・再開 |
| Network | VPC・egress・接続先制限 |
| Secrets | Credential Proxy や短命トークン |
| Storage | Workspace と成果物の永続化 |
| Operations | 実行数制御・監査・監視・障害時の回収 |
| Cost | 1タスク当たりの実行費用と LLM 費用 |

先にローカル Docker 版を完成させ、実行環境の要求が明確になってからサービスを選定する。

## 最終デモ

`agent/` で実行する。

- [Temporal 最終デモの実行結果とスクリーンショット](docs/temporal-demo/README.md)
- [実 Codex で GitHub Issue から Draft PR を作成した記録](docs/issue-to-draft-pr/README.md)

Step 4 の手順で Temporal Server、Worker、API を起動する。下の例は順に意図的な失敗、Worker 停止中に Timer が経過する実行、承認待ちの実行を作成する。

```bash
curl -sS -X POST http://127.0.0.1:3000/runs -H 'Content-Type: application/json' \
  -d '{"prompt":"失敗の確認","options":{"faults":["agent_failed"]}}'
curl -sS -X POST http://127.0.0.1:3000/runs -H 'Content-Type: application/json' \
  -d '{"prompt":"Timer と再試行の確認","options":{"delayBeforeAgentMs":30000,"faults":["create_after","collect_after","destroy_before"]}}'
curl -sS -X POST http://127.0.0.1:3000/runs -H 'Content-Type: application/json' \
  -d '{"prompt":"承認の確認","options":{"approvalRequired":true}}'
```

Temporal UI で2件目の Timer の開始を確認したら Worker だけを止め、Timer が経過してから再起動する。3件目が `awaiting_approval` に入ったら、Step 5.3 の承認コマンドにその ID を渡す。成果物は `GET /runs/:id/artifacts` の一覧から取得できる。保存した `summary.json` は検証時点の記録で、承認や取消を含む現在の結果は `GET /runs/:id` に表示される。

一連の確認を独立したローカルプロセスで再現するには次を実行する。検証結果に表示される `.local/temporal-smoke-*/` に SQLite DB と成果物が残る。

```bash
npm ci
docker build -t background-agent-lab:local -f sandbox/Dockerfile sandbox
RUN_DURABLE_SMOKE=1 RUN_TEMPORAL_SMOKE=1 RUN_DOCKER_SMOKE=1 RUN_API_SMOKE=1 npm test
```

- [ ] API に 3 件の修正タスクを投入し、独立した Workspace で処理する。
- [ ] 1 件は意図的に失敗させ、1 件は Worker 再起動後に継続させる。
- [ ] 残り 1 件を承認待ちにし、承認 API から完了させる。
- [ ] 実行履歴を Temporal UI で確認する。
- [ ] テスト結果と diff が runId から取得できる。
- [ ] 実行終了後、不要なコンテナや Workspace が残っていない。

実モデルでの修正を少なくとも Step 1 で確認する。Step 3 以降の統合・障害実験は FakeRunner でも十分に検証できる。実モデルと隔離環境の完全な統合は追加演習として扱う。

## GitHub Issue から Draft PR を作成する

Temporal モードの `POST /runs` に `options.issueNumber` を指定すると、Worker に設定したリポジトリから対象 Issue を読み取る。オプションの `prompt` は運用者からの補足に使える。Issue の指定を省いた実行では従来の FakeRunner を使う。

Issue モードは macOS、Codex CLI 0.171.0、Docker、Step 5 と同じ Temporal サーバーと API を用意する。Codex は事前に認証する。コマンドのファイルアクセスは限定した権限プロファイルで制御し、作業用コピーを読み書きできる。シェルのネットワーク、承認昇格とユーザー設定の読み込みを無効にし、GitHub トークンは Worker 側の Git と GitHub API 呼び出しで使う。[Codex の権限設定](https://developers.openai.com/blog/securing-persistent-agents-like-openclaw-at-openai)

Step 4.7 の手順で Temporal Server を起動し、以下を Worker の環境に設定する。

| 変数 | 値 |
| --- | --- |
| `ISSUE_REPOSITORY` | 対象リポジトリの `owner/repo` |
| `ISSUE_BASE_BRANCH` | ベースブランチ名 |
| `ISSUE_GITHUB_TOKEN` | 対象リポジトリに対して Issues の読み取り、Contents と Pull requests の書き込みを許可したトークン |
| `ISSUE_CODEX_BIN` | Codex CLI の絶対パス。例として `command -v codex` の出力 |
| `ISSUE_TEST_FILE` | 運用者が管理する独立した Node.js テスト `.mjs` の絶対パス |

GitHub の権限とリポジトリの Draft PR 対応は、対象環境で確認する。[Issue API](https://docs.github.com/en/rest/issues/issues#get-an-issue) · [Pull request API](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)

`agent/` で Worker を `npm run dev:worker`、API を別のターミナルで `RUNNER_MODE=temporal npm run dev:api` として起動する。GitHub トークンは Worker の環境にだけ設定する。

独立テストからは `process.cwd()` で検証対象のルートを参照する。テストを修正差分と別の場所から Docker に読み取り専用でマウントし、ネットワークなしで実行する。検証対象は取得時のベース SHA に成果物のパッチを適用した別チェックアウトで、こちらも読み取り専用でマウントする。追加の依存関係のインストールは行わない。

```bash
# 対象リポジトリに実在する Issue 番号を指定する。
curl -fsS http://127.0.0.1:3000/runs \
  -H 'Content-Type: application/json' \
  -d '{"options":{"issueNumber":17}}'
```

独立テストが成功すると成果物が保存され、Run は `awaiting_approval` になる。受付時に返された `runId` を設定し、承認前に差分と検証結果を取得する。

```bash
RUN_ID='<runId>'
BASE="http://127.0.0.1:3000/runs/$RUN_ID"
curl -fsS "$BASE"
curl -fsS "$BASE/artifacts/patch.diff"
curl -fsS "$BASE/artifacts/summary.json"
```

`summary.json` には対象 Issue、取得したベース SHA、パッチの SHA-256、独立テストの終了コードが入る。Issue 本文とモデルやテストのログは成果物に含めない。承認 API は Step 5 と同じローカル利用を前提とし、Worker と API は信頼できる運用者だけが操作できる環境で使う。

```bash
curl -fsS "$BASE/approve" -H 'Content-Type: application/json' -d '{"decision":"approved"}'
curl -fsS "$BASE"
```

承認後、Worker がパッチの SHA-256 とベース SHA を照合して、`agent/issue-<番号>-<runId>` に push し、Draft PR を作成する。ベースの先端が変わった場合は公開アクティビティが失敗する。完了後は `GET /runs/:id` の `draftPr` に URL とブランチ名が入る。独立テストが失敗した場合や承認を却下した場合は、GitHub の書き込み処理に進まない。push と Draft PR 作成は別の操作なので、公開失敗や取り消し時は、GitHub 上に同名ブランチや Draft PR が残っているか確認する。

### ローカルでの再現

Step 5 の準備後、`agent/` で以下を実行する。テストが管理するローカルリポジトリで実 Codex が修正し、テストダブルで Draft PR 作成を記録する。GitHub 資格情報は不要。承認前と却下後に書き込みが発生せず、承認後のブランチが取得時のベース SHA を親とすることを検証する。

```bash
ISSUE_CODEX_BIN="$(command -v codex)" RUN_ISSUE_SMOKE=1 node --import tsx --test tests/issue.test.ts
```

## 次に設計を深めるテーマ

- Harness の統合方式を Codex CLI から SDK / app-server に変更する。
- Agent Loop が動作する制御環境とツールを実行する Sandbox を分離する。
- Remote MCP で GitHub・Datadog 等への限定されたツールアクセスを設ける。
- Workflow と Workspace のライフサイクルを分離する（Kubernetes CRD / Controller）。
- GitHub App の短命トークン、認可ポリシー、監査ログを整備する。
- Agent Evals と Observability を追加し、タスク成功率・テスト成功率・介入回数・コストを計測する。

## 振り返りの質問

1. AgentRunner を Codex から Claude Code に切り替えるとき、どの層が変わるか。
2. API、Agent セッション、Workspace、Temporal Workflow のライフサイクルは一致する必要があるか。
3. Activity が副作用を完了した直後に停止した場合、なぜ再実行が発生し得るか。
4. Workflow が復元されても、Agent の編集中のファイルが復元されないのはなぜか。
5. Docker コンテナを廃止して AgentCore に置き換えるとき、どの契約が変わるか。
6. RCE が可能な Agent に長期の GitHub トークンを与えると、攻撃者は何にアクセスできるか。
7. Sidekiq / SQS で同じ機能を構築すると、どの状態管理を自分で実装する必要があるか。
8. どの時点なら Agent に自動で PR を作成させてよいか。何を評価・検証すべきか。

## 参考資料

- [LayerX: Built Our Own Background Agent at LayerX](https://speakerdeck.com/layerx/built-our-own-background-agent-at-layerx-number-aidevex-findy)
- [LayerX: 内製 Background Coding Agent haro](https://tech.layerx.co.jp/entry/why-we-built-our-background-agent)
- [LayerX: アラート対応における haro の改善](https://tech.layerx.co.jp/entry/haro-alert-loop)
- [OpenAI: Codex Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)
- [OpenAI: Codex SDK](https://learn.chatgpt.com/docs/codex-sdk)
- [OpenAI: Codex as a platform](https://developers.openai.com/blog/codex-as-a-platform)
- [Docker: None network driver](https://docs.docker.com/engine/network/drivers/none/)
- [Temporal: TypeScript SDK](https://docs.temporal.io/develop/typescript)
- [Temporal: Event History walkthrough](https://docs.temporal.io/encyclopedia/event-history/event-history-typescript)
- [Temporal: Signals, Queries & Updates](https://docs.temporal.io/encyclopedia/workflow-message-passing)
- [Temporal: Cancellation scopes](https://docs.temporal.io/develop/typescript/workflows/cancellation-scopes)
- [AWS: 次世代 AgentCore Runtime](https://aws.amazon.com/about-aws/whats-new/2026/11/new-agentcore-runtime-default/)
- [AWS: AgentCore で Claude Code をリモート実行する構成](https://aws.amazon.com/blogs/machine-learning/extend-claude-code-to-remote-sessions-on-amazon-bedrock-agentcore-with-security-controls/)
- [Anthropic: Self-hosted Claude Managed Agents](https://claude.com/resources/articles/self-hosted-claude-managed-agents)

資料・サービスの仕様は 2027年1月1日時点で確認。コード例は実装のための骨格で、実環境での一連の動作確認はハンズオン中に行う。
