# Goal-driven Agent

Goal-driven Agent 以獨立的 Project Service 管理權威 Task Board、任務授權與送達對帳。Pi 透過既有 Pi Supervisor extension 接線，保留原生 Session 與 Resume。正式 MVP 驗收以 Pi 與 Pi Durable 為主，DSH adapter 與既有測試作為歷史成果保留。

## 目前進度

- 已用正式安裝版 Pi 建立自然語言任務提案，並在隔離環境驗證 Task Board 查詢、原生 Resume、compaction 與部分 Herdr-only 權限限制。
- Plan Adherence 試行已透過既有 Pi Supervisor 與 Herdr 完成 Worker 的唯讀預檢、Supervisor `GO` 及 Worker 交付。試行結案須有獨立 Reviewer 的具名判定。
- Core-managed PTY 的可靠派工由 `herdr-core` 負責。Core receiver 與 Project Broker 的真實端到端整合仍待完成，receiver 功能開發目前暫停。`test/` 中的 fixture receipt 只驗證程式契約。

## Pi 隔離手測

需要 macOS、Node.js 24 以上、已安裝的 Pi 與 `~/.pi/pi-supervisor`，以及本機 Magpie 模型設定。從同一 checkout 開啟兩個 Terminal。

```sh
# Terminal 1
./bin/project-test serve my-project

# Terminal 2
./bin/project-test pi my-project
```

用自己的自然語言描述工作，請 Pi 將提案寫入 Project。`/supervisor` 或 `/project-status` 查閱任務板，`./bin/project-test status my-project` 讀取完整資料。以 `./bin/project-test pi my-project --resume` 恢復原生 Session。使用其他 Project 名稱可建立獨立的測試資料。此入口目前支援草稿；人工核准及送出需要先註冊可對帳的 receiver。真實 Herdr 的 Plan Adherence 試行使用既有 Herdr 內的 Pi Supervisor，進度記在操作者的 Implementation Plan。

## 測試

```sh
npm test
PI_TEST_BINARY="$(command -v pi)" npm test
```

第二條指令在 macOS 加入已安裝 Pi 的整合測試。使用真實模型的提案測試可透過 `PI_INTEGRATION_LIVE_MODEL=1` 啟用。

## 在本機建立 Project

每個 Project 使用一個明確配置的本機資料目錄。初始化會記錄當前 hostname，往後的 writer 必須在同一主機上取得該目錄的程序鎖。SQLite 在同一筆交易內提交事件與快照。writer 啟動時會重播事件並檢查 hash chain。

`goal.json` 接受以下欄位。範例可用於 disposable Project，實際 Project 需填入已核准的引用與證據雜湊。

```json
{
  "version": 1,
  "approvalRef": "fixture:operator-approval",
  "acceptanceRef": "fixture:acceptance-criteria",
  "evidenceRefs": [{
    "kind": "plan",
    "ref": "fixture:approved-plan",
    "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
  }],
  "scope": [],
  "dispatchLimit": 0
}
```

```sh
project_dir=$(mktemp -d)
node src/cli.mjs init goal.json --directory "$project_dir" --project local-demo
node src/cli.mjs status --directory "$project_dir" --project local-demo
node src/cli.mjs reconcile --directory "$project_dir" --project local-demo
```

初始 gate 為 `reconcile_only`。`apply <event.json> --version <current-version>` 由持有 writer 權限的操作者提交 `create_task`、`import_legacy`、`set_goal`、`set_gate`、`approve_dispatch` 或 `review_delivery` 事件。先用 `status` 取得版本。核准與 Reviewer 身分由操作端負責核實。CLI 的 `reconcile` 以本機 journal 復原未決意圖，沒有 receiver 的意圖維持待對帳。

## Pi／DSH 及舊板

`attachPi(ctx, config)` 與 `attachDsh(ctx, caller, config)` 使用相同的 `{ directory, projectId }`。兩者的 `status()` 讀取已提交的同一快照。`requestTask(task, expectedVersion)` 回傳可提交給 writer 的請求，session 身分保留在連線端。

Pi 匯出從指定 session 的 Durable journal 讀取快照，並在讀取前後核對來源檔案雜湊。

```sh
node src/cli.mjs export-pi '<session-id>' '<absolute-legacy-board-directory>' > pi-export.json
```

DSH host 使用 `exportDsh({ ctx, caller, sourceRef })`，資料取自該 caller 的公開 Team API。將匯出的物件填入 `{"type":"import_legacy","export":{}}` 的 `export` 欄位後提交。重複匯入相同來源不增加版本。舊有 command ID、收據與來源列仍可查閱。Pi 與 DSH 對同一 command 的來源記錄會保留各自的來源身分。

## Receiver 協議

`prepareDispatch(state, request)` 產生包含 Task mandate、marker 與回報指引的實際 payload 和雜湊。操作者可用同一組目標、goal 版本、command ID 與雜湊寫入核准。核准亦綁定目標是否使用 observed-terminal-only binding。

`createRuntime({ writer, projectId, adapters })` 使用依 `native` 或 `core` 提供的 adapter。測試透過 fixture 驗證此介面。

- `inspect({ expectedTarget, signal })` 回傳原目標與 `protocolVersion: 1`、`durableCommandLookup: true`、`atomicTargetAdmission: true`。真實 receiver 須在自己的輸入 gate 核對 identity/version，並在首次可能寫入前持久化 command。
- `submit({ commandId, payloadDigest, expectedTarget, payload, signal })` 與 `lookup({ commandId, payloadDigest, expectedTarget, signal })` 回傳 `{ receipts }`。每筆收據保存 phase、command ID、payload digest、觀測目標、時間及帶 SHA-256 的 receiver 證據。
- 選用 `observe({ commandId, marker, expectedTarget, signal })` 回傳 `{ target, text }`。相符的 worker 回報可供 Reviewer 查閱。結案需要獨立 Reviewer 提交 artifact 或未寫入證據。

Project Service 使用同一份契約接線。正式 Core receiver 與常駐服務仍待整合與驗收。
