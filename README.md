# Goal-driven Agent

Goal-driven Agent 讓一個 Pi Supervisor 無人值守地完成目標:它撰寫 `plan.md`,透過 herdr-core(`hc`)把任務派到本機與所有已加入的機器,逐一驗收後合併。

## pi-supervisor

需要 Node.js 22 以上、git、[herdr-core](https://releases.herdr.dev/core/install.sh) 與 [Pi](https://pi.dev/install.sh),且 Pi 已登入模型供應商。

```sh
pi-supervisor machine add <server> --tags gpu,training --notes "專跑訓練"   # 加入機器並標注,可重複
cd <目標專案的 git repo>
pi-supervisor "想完成的目標"     # 之後再次執行即接續同一份 plan.md
pi-supervisor status           # 不啟動 Pi,只印出計畫、執行中的 Worker 與預算
pi-supervisor reset            # 清除這個資料夾的目標、plan.md 與所有進度(含各機器上的 checkout),重新開始
```

流程:

1. Supervisor 讀取 repo 與機器清單,寫出 `plan.md`。每個任務帶一條驗收指令。已存在或手動修改過的 `plan.md` 會被接續。
2. 可開始的任務依 `needs` 配到符合特性的機器。機器特性(OS、架構、CPU、記憶體、GPU、已安裝的 agent 與常用工具如 node、python3、docker)由 `hc exec` 自動探測並快取一天。
3. 每個 Worker 在該機器的獨立 worktree 與分支 `psv/<run>/<task>-a<n>` 工作,完成後推送分支。
4. Supervisor 把分支合併到乾淨的 checkout,並在該任務所派往的機器上執行驗收指令(因此能用到任務 `needs` 的工具,如 GPU 或 Linux;遠端驗收單次上限 9 分鐘)。通過才推進 `psv/integration`;Worker 的自述不算數。你自己的分支不會被更動。
5. 失敗的任務自動重派,用完次數後由 Supervisor 改寫計畫。達到預算上限即停止,以 `/supervisor-resume` 解除。

每次派工會在 Worker 所在機器的 herdr 以 git worktree 開啟該任務的 workspace,顯示該 Worker 的 terminal;同一專案的任務都歸在一個以專案命名的 workspace 底下,最後一個任務結束時一併關閉。Worker 在其他機器時,這台的 herdr 也會開一個。任務驗收後自動關閉。Worker 的 terminal 帶有 `herdr-native.hidden=1` 標籤,herdr 不會把它加進你原有的 workspace。該機器沒有執行中的 herdr 時略過,也可在 `config.json` 設 `"workspaces": false` 關閉。

在一般資料夾執行時,`pi-supervisor` 會自動 `git init` 並建立一個空的首次 commit(家目錄、`/` 與系統暫存目錄除外)。Worker 只看得到已 commit 的內容,資料夾裡既有但未提交的檔案需要你先自行提交。

repo 有 `origin` 時,所有機器都從 `origin` 取得程式碼並推回分支。沒有 `origin` 時,Supervisor 會透過 SSH 在每台機器的 `~/.pi-supervisor/hub/` 放一份 bare repo 來交換分支。

預設預算:每個任務 3 次嘗試、連續改寫計畫 3 次、總共 40 次派工、Worker 執行時間合計 480 分鐘、單一 Worker 60 分鐘、單次驗收 15 分鐘。

`~/.config/pi-supervisor/config.json`(皆為選填):

```json
{
  "model": "magpie/codex/gpt-6.2-sol",
  "agents": { "pi-bolt": ["env", "SSH_CONNECTION=1", "pi-bolt", "--approve", "--model", "magpie/codex/gpt-6.2-sol"] },
  "prefer": ["pi-bolt"],
  "budgets": { "maxDispatches": 40, "maxMinutes": 480 }
}
```

`model` 是 Supervisor 本身用的 Pi 模型,未設定時用 Pi 的預設;`pi-supervisor -- --model X` 可單次覆寫。範例中的 `magpie/...` 經由 magpie gateway,一個 Codex 帳號額度用完會自動換下一個。`agents` 覆寫各 agent 的啟動指令,任務內容會附加為最後一個參數。設定了 `prefer` 時,Worker 只會使用清單內的 agent,依序選用;未列出的名稱直接當作程式或 `hc` template 名稱。預設值讓 `claude`、`codex`、`pi`、`pi-bolt`、`gemini`、`opencode` 以關閉所有權限詢問的方式執行,因為無人值守時 agent 不能停下來等人回答。Worker 因此擁有該機器上執行帳號的全部權限。

機器的標注用指令管理,會寫入 `~/.config/pi-supervisor/machines.json`:

```sh
pi-supervisor machine add <server> --tags a,b | --notes "..." [--name N] [--slots N] [--hub URL] [--no-work]
pi-supervisor machine set <name> [同上] [--work]     # 修改標注;local 代表這台機器
pi-supervisor machine ls [--refresh]
```

`machine add` 必須帶 `--tags` 或 `--notes`,會先執行 `hc machine add`,再記錄標注。直接用 `hc machine add` 加入而沒有標注的機器不會被派工。`--tags` 可被任務的 `needs` 指定,`--notes` 讓 Supervisor 知道這台的用途,`--no-work` 表示這台不接任務(例如只用來跑 Supervisor 的機器:`pi-supervisor machine set local --no-work`)。檔案內容範例:

```json
{ "gpu-box": { "tags": ["training"], "slots": 2, "notes": "專跑訓練" }, "old-mac": { "disabled": true } }
```

`hub` 可為個別機器指定不同的 repo 位址,例如存放該 repo 的主機本身:`{ "nas": { "hub": "/srv/git/project.git" } }`。

狀態存於 repo 內的 `.pi-supervisor/`(已自動加入 git exclude):`state.json`、`journal.jsonl` 與 Supervisor 的 Pi Session。

以下各節記錄先前以人工核准為前提的 Project Service 設計,程式與測試仍保留。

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
