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

## Project View 唯讀快照

在 Supervisor 主機上設定一次受信任的 runs 目錄，讓讀取器自動發現直接子目錄內的 `.pi-supervisor/state.json`。每個 Project 使用該子目錄名稱作為 ID，並在有經 hc 驗證的 Worker 時出現在輸出：

```json
{
  "schemaVersion": 1,
  "authorityId": "supervisor-home",
  "epoch": "initial",
  "projectsRoot": "/absolute/path/to/runs"
}
```

```sh
pi-supervisor project-view --config ~/.config/pi-supervisor/projects-view.json
```

目錄須是絕對路徑。讀取器跳過連結及缺少有效狀態檔的子目錄。沒有已驗證 Worker 時回傳空的 `projects`。單一專案歷史仍可用以下設定讀取：

```json
{
  "schemaVersion": 1,
  "authorityId": "supervisor-home",
  "epoch": "initial",
  "projectId": "spooky",
  "projectName": "spooky-author-identification",
  "projectRoot": "/absolute/path/to/spooky-author-identification",
  "supervisorId": "spooky-supervisor",
  "supervisorName": "Spooky supervisor"
}
```

```sh
pi-supervisor project-view --config ~/.config/pi-supervisor/spooky-view.json
```

輸出一筆 JSON。命令可在任意 cwd 執行，只讀設定檔與登記目錄下的 `.pi-supervisor/state.json`，無需 git、hc 或 Pi。`sourceRevision` 是輸出 Project 資料的內容摘要，可判斷變更。`observedAt` 是這次讀取時間，`sourceUpdatedAt` 是狀態檔時間。摘要沒有排序語意，將來的服務層可以另提供單調版本。

`workers` 每列對應一次 attempt，重試有獨立 ID。已記結果的 attempt 為 `historical`。新版 hc 啟動 Worker 時會回傳執行身分，讀取器與該 owner 核對後將它標為 `live`，並提供 hc 的 `liveStatus`。有 terminal 紀錄但身分尚未確認時為 `unverified`，缺紀錄為 `unavailable`。`hcPath` 可指定 owner 本機的 hc 執行檔，預設為 `$HOME/.local/bin/hc`。舊版相容，沒有執行身分的 attempt 仍可查看。已有 Worker 紀錄而對應 Task 不再存在時，保留 Worker 歷史且省略其 assignment。Machine 欄位是記錄中的 alias。輸出不包含目標全文、任務描述、驗收指令或 workspace receipt。若狀態檔不存在、損毀或版本不支援，命令以非零狀態結束。

## 測試

```sh
npm test
```
