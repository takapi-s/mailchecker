## Gmail重要メール自動要約・タスク抽出システム（GAS + Gemini + Discord）

- **プロジェクト名**: Gmail重要メール自動要約・タスク抽出システム
- **技術スタック**: Google Apps Script（TypeScript, `clasp`）, Gemini API (2.5 Flash), Gmail, Googleカレンダー, Discord Webhook

---

## 1. システム概要

### 1.1 コンセプト

**「1日1回、過去24時間のメールを自動解析し、AIで構造化要約を生成し、Discord経由の承認フローで予定登録するGmail連携システム」**

### 1.2 全体フロー（MVP）

1. GASの**時間トリガー**（1日1回）で `main` が起動
2. Gmail から **過去24時間のメール** を検索（`newer_than:1d`）
3. 各スレッドの**最新メッセージのみ**を対象として一覧取得
4. 複数メールを **1回の Gemini API 呼び出し** でまとめて解析（構造化出力）
5. 解析結果から「タスク候補」（締切・イベント）を抽出し、一時保存
6. タスク候補ごとに **Discord Webhook** で承認依頼メッセージを送信（承認/却下用リンク付き）
7. ユーザーが Discord 上のリンクから承認/却下
8. 承認されたタスクのみ **Googleカレンダーに予定登録**
9. Discord に結果を送信（承認/却下の簡易通知）

---

## 2. リポジトリ構成

- **`src/main.ts`**: TypeScript のメイン実装（GAS側ロジック）
  - Gmail 取得
  - Gemini 構造化要約呼び出し（複数メール同時）
  - Discord 承認依頼送信
  - `doGet` での承認/却下処理
  - Googleカレンダー登録
- **`doc/requirements.md`**: 詳細な要件定義・仕様書（日本語）
- **`tsconfig.json`**: TypeScript コンパイル設定（`src` → `dist`）
- **`.clasp.json`**: `clasp` 用設定（`rootDir: "dist"`）
- **`dist/`**: ビルド済みの `.js` / `appsscript.json`（`npx tsc` 実行後に生成）

---

## 3. 機能仕様（実装ベース）

### 3.1 Gmail 取得

- **検索クエリ**: `newer_than:1d`
- **取得単位**: スレッド単位で検索し、**各スレッドの最新メッセージ1件のみ**を対象とする
- **追加フィルタ**:
  - `LAST_RUN_AT`（スクリプトプロパティ）以降のメッセージのみを処理
  - 同一メッセージの再処理を将来的に防ぐため、`messageId` ベースの重複管理も想定

### 3.2 Gemini 構造化要約（複数メール一括）

- **REST エンドポイント**:  
  `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent`
- **認証**: `GEMINI_API_KEY`（スクリプトプロパティ）を `?key=...` で付与
- **問い合わせ単位**:
  - 1回の `main` 実行につき **1回の API 呼び出し**
  - `contents[0].parts[0].text` に複数メール分のテキストを連結し、
    - `[メール1] 件名/本文 ...`
    - `[メール2] 件名/本文 ...`
    - …
    として渡す
- **プロンプト設計**:
  - モデルに対し「**メールの数だけ配列要素を返すこと**」「**i番目の要素はメールiに対応**」を明示
  - 各要素は以下のオブジェクト構造に従うよう指示

#### 3.2.1 構造化出力（JSONスキーマ）

Gemini の **構造化出力モード（`responseMimeType` / `responseJsonSchema`）** を使用し、  
レスポンスを **配列（各要素が1メール分）** として取得します。

各要素のスキーマ（抜粋）は以下に準じます。

```json
{
  "version": "1.0",
  "classification": {
    "type": "none | deadline | event | needs_review",
    "should_track": true
  },
  "summary": {
    "one_line": "string",
    "bullets": ["string"]
  },
  "extracted": {
    "deadline": {
      "date_time": "ISO8601 or null",
      "is_all_day": false
    },
    "event": {
      "start": "ISO8601 or null",
      "end": "ISO8601 or null",
      "location": "string or null",
      "url": "string or null"
    }
  }
}
```

※実際の API 呼び出しでは、このオブジェクトを要素とする **配列スキーマ** を `responseJsonSchema` に指定しています。  
※数値スコア（信頼度など）は利用せず、`classification.type` と `should_track` を中心に判定します。

### 3.3 タスク候補抽出ロジック

- Gemini 結果のうち、
  - `classification.should_track === true`
  - かつ `classification.type` が `"deadline"` または `"event"`
  のものを **タスク候補** として採用。
- 各候補には `taskId`（`Utilities.getUuid()`） を付与し、以下をまとめて保持:
  - `messageId`
  - 件名
  - 要約（1行 + 箇条書き）
  - classification / extracted 情報
  - ステータス（`pending` / `approved` / `rejected`）
- 候補リストは `TASK_CANDIDATES` として `ScriptProperties` に JSON で保存。

### 3.4 Discord 承認フロー（従来 Webhook ベース）

- **送信先**: Discord の Incoming Webhook（URL は `DISCORD_WEBHOOK_URL` で管理）
- **メッセージ内容（1タスク候補ごと）**:
  - 件名
  - 分類（deadline / event / needs_review 等）
  - 1行要約
  - **承認リンク**: `...?action=approve&taskId=...`
  - **却下リンク**: `...?action=reject&taskId=...`
- **スタンプ承認/Bot は現時点では未使用**:
  - Incoming Webhook のみで運用
  - リアクション検知が必要になった場合は、別途 Discord Bot の導入と常時稼働環境が必要となる

### 3.5 承認 / 却下処理（`doGet`）

- Webアプリとしてデプロイされた GAS の `doGet` が、承認/却下リンクの遷移先となる。
- 受け取るパラメータ:
  - `action`: `"approve"` or `"reject"`
  - `taskId`: タスクID
- 処理の流れ:
  1. `TASK_CANDIDATES` をロードし、`taskId` 一致 & `status === "pending"` の候補を検索
  2. `action === "approve"` の場合:
     - `createCalendarEventForCandidate` を呼び出し、Googleカレンダーに予定を作成
     - ステータスを `approved` に更新
  3. `action === "reject"` の場合:
     - カレンダー登録は行わず、ステータスを `rejected` に更新
  4. 保存後、ブラウザには「登録しました」「スキップしました」等のメッセージを表示
  5. 任意で `notifyDiscordResult` により Discord に結果メッセージを送信

### 3.6 Googleカレンダー登録

- `classification.type === "deadline"` の場合:
  - `extracted.deadline.date_time` を基準にイベントを作成
  - `is_all_day === true` の場合は終日予定、それ以外は開始から1時間の予定をデフォルトで作成
- `classification.type === "event"` の場合:
  - `extracted.event.start` / `end` をそのまま使用（`end` がなければ1時間イベント）
  - `location` が存在すればロケーションに設定
  - `url` が存在すれば説明文に追記
- カレンダーは `CalendarApp.getDefaultCalendar()` を使用（将来的にカレンダー切り替え対応も可能）。

---

## 4. レート制限を考慮した設計

Gemini 2.5 Flash の無料枠レート制限（例）:

- **RPM（Requests Per Minute）**: 5
- **TPM（Tokens Per Minute）**: 250k
- **RPD（Requests Per Day）**: 20

本システムでは以下の方針で制約を満たします。

- **1日1回のトリガー実行** とし、原則 **1リクエストのみ** を行う。
- 1リクエストで処理するメールは、`newer_than:1d` + スレッド最新メールの集合とし、
  - 通常の個人利用を想定した件数であれば TPM=250k を超えない前提。
- 将来的にメール数が増えた場合は:
  - 日次処理を**複数バッチ**に分割し、RPD=20 の範囲内で分割実行する
  - またはクエリ側で 1日の最大処理件数を制限する

---

## 5. 開発・デプロイ手順

### 5.1 ローカルセットアップ

```bash
npm install
```

必要な主な開発用依存関係:

- **`@google/clasp`**
- **`@types/google-apps-script`**
- **`typescript`**

### 5.2 TypeScript ビルド

```bash
npx tsc
```

- `src/` 以下の `.ts` が `dist/` にトランスパイルされる。
- `dist/appsscript.json` はすでに用意済み。

### 5.3 GAS プロジェクトとの紐付け (`clasp`)

`.clasp.json` には既存の `scriptId` が設定されている想定です。

新規で環境を作る場合の例:

```bash
npx clasp login
npx clasp create --type standalone  # または clone で既存プロジェクトに紐付け
```

既に `scriptId` が設定されていれば、そのまま以下で反映できます。

```bash
npx clasp push
```

### 5.4 スクリプトプロパティの設定

Apps Script エディタ上で、以下のスクリプトプロパティを設定します。

- **`GEMINI_API_KEY`**: Gemini API キー
- **`DISCORD_WEBHOOK_URL`**: Discord Incoming Webhook のURL

`LAST_RUN_AT` や `TASK_CANDIDATES` はコード側で自動的に読み書きされるため、手動設定は不要です。

### 5.5 Webアプリとしてのデプロイ

1. Apps Script エディタで「デプロイ」 → 「新しいデプロイ」
2. 種類: **ウェブアプリ**
3. 実行するユーザー: **自分**
4. アクセスできるユーザー: **リンクを知っている全員**（または適切な範囲）
5. 公開後に表示される URL を、Discord の承認/却下リンクに利用

※ `postDiscordApprovalRequests` 内で `ScriptApp.getService().getUrl()` を使用しているため、  
Webアプリとしてデプロイされていないと承認リンクが正しく構成できません。

---

## 6. 今後の拡張案

- **Discord Bot 導入によるスタンプ承認フロー**
  - Incoming Webhook に加え、Bot アカウント + Gateway 接続でリアクションイベントを購読し、
  - メッセージ上のスタンプ操作のみで承認/却下できるようにする。
- **Googleカレンダー高度連携**
  - 複数カレンダーの選択
  - 既存予定との重複検出
  - 繰り返し予定の自動設定
- **重複処理防止の強化**
  - `messageId` ベースでの恒久的な処理済み管理（現状は拡張余地あり）。
- **管理画面（Web UI）**
  - `TASK_CANDIDATES` や過去ログをブラウザ上で閲覧・再承認できる画面の追加。

詳細な要件・背景は `doc/requirements.md` を参照してください。

