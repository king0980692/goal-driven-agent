# Goal-driven Agent

Goal-driven Agent 讓一個 Pi Supervisor 無人值守地完成目標:它撰寫 `plan.md`,透過 herdr-core(`hc`)把任務派到本機與所有已加入的機器,逐一驗收後合併。

## pi-supervisor

需要 Node.js 22 以上、git、[herdr-core](https://releases.herdr.dev/core/install.sh) 與 [Pi](https://pi.dev/install.sh),且 Pi 已登入模型供應商。

```sh
pi-supervisor machine add <server> --tags gpu,training --notes "專跑訓練"   # 加入機器並標注,可重複
cd <目標專案的 git repo>
pi-supervisor "想完成的目標"     # 之後再次執行即接續同一份 plan.md
pi-supervisor status           # 不啟動 Pi,只印出計畫、執行中的 Worker 與預算
pi-supervisor btw "問題"       # 問 Supervisor 進度或計畫設計:複製一份它的對話來回答,只能讀檔,不打斷執行中的 Supervisor
pi-supervisor plan-check FILE  # 檢查一份 plan.md 能否被讀懂,不動任何執行中的進度
pi-supervisor --local "目標"    # 只在這台機器上做:一樣拆成多個任務,各自在 worktree 裡同時跑(--local=N 指定同時幾個,預設為核心數一半、2 到 4 個;資料夾會記住,--no-local 改回所有機器)
pi-supervisor reset            # 清除這個資料夾的目標、plan.md 與所有進度(含各機器上的 checkout),重新開始
```

流程:

1. Supervisor 讀取 repo 與機器清單,寫出 `plan.md`。每個任務帶一條驗收指令。已存在或手動修改過的 `plan.md` 會被接續。
2. 可開始的任務依 `needs` 配到符合特性的機器。機器特性(OS、架構、CPU、記憶體、GPU、已安裝的 agent 與常用工具如 node、python3、docker)由 `hc exec` 自動探測並快取一天。
3. 每個 Worker 在該機器的獨立 worktree 與分支 `psv/<run>/<task>-a<n>` 工作,完成後推送分支。
4. Supervisor 把分支合併到乾淨的 checkout,並在該任務所派往的機器上執行驗收指令(因此能用到任務 `needs` 的工具,如 GPU 或 Linux;遠端驗收單次上限 9 分鐘)。通過才推進 `psv/integration`;Worker 的自述不算數。你自己的分支不會被更動。
5. 失敗的任務自動重派,用完次數後由 Supervisor 改寫計畫。達到預算上限即停止,以 `/supervisor-resume` 解除。

Worker 執行期間 Supervisor 不會反覆呼叫模型輪詢:它結束這一輪後閒置,由 extension 透過 `hc wait` 盯著所有機器上的 Worker,直到有 Worker 停下、卡在問題太久或超過時間上限,才送一則訊息喚醒它去驗收。等待期間它在 hc 與 herdr 上回報為 working,訊息是「等待 N 個 Worker:…(完成數/總數)」,不會顯示成閒置。在 Supervisor 按 Esc 中斷這一輪就等於暫停:它不會被喚醒,直到你再輸入。

### 先有 baseline,再逐步改進

計畫的第一個任務是 `類型: baseline`:把整個流程從頭到尾跑通、交出符合規格的最終成果,再簡陋都可以。它通過驗收之前,只會派它和它依賴的任務;通過之後 `psv/integration` 隨時都有一份可交付的成果。

結果事先無法確定的改進(候選模型、最佳化、替代做法)是 `類型: experiment`。實驗照描述跑完、驗收通過,並提交 `experiments/<id>.json`(假設、評估協定、baseline 與實測指標、結果、重現指令、結論)就算完成,負面結果也一樣,不會擋住後面的任務。證據一律進 `psv/integration`(engine 會在 `engine` 欄位補上自己驗證的事實);程式只有在結果值得時才合併,否則留在分支 `psv/candidates/<id>`。`依賴` 一個實驗指的是它的證據;真的需要它的程式已在主幹上才能做的任務用 `需合併`。沒交出有效證據或驗收失敗是執行失敗,照常重試。

目標是把一個數字做到最好時,計畫可以帶一個 `## 指標`:印出該數字的指令、方向、協定名稱、最小改善與容許退步。評分指令最後一行應只印數字;若印成像 `OOF accuracy: 0.81452` 這樣只含一個數字的行,引擎也會取那個數字(含多個數字或百分比則不接受)。最小改善必須大於 0,而且要高於量測本身的雜訊(例如在 n 筆驗證資料上量的比率,至少一個標準誤 sqrt(p(1-p)/n)),否則碰巧的差異會被當成改善合併。指標可以再指定 `成果`(交付的檔案,如 `submission/submission.csv`):分數改變但這個檔案沒有跟著重新產生的合併會被拒絕,所以主幹與 `psv/best` 上的程式和成果永遠一致。engine 每次合併前都在合併後的乾淨 checkout 自己跑這個指令,不採信 Worker 回報的數字:記錄 baseline 的分數;實驗只有比主幹好過最小改善才合併;一般任務退步超過容許值就不合併;驗證過最好的 commit 留在分支 `psv/best`。分數只在同一個協定名稱下互相比較。指令失敗時什麼都不會被更新。沒有指標的專案照舊運作。

有指標時,計畫裡的任務全部做完不等於結束:預算還沒用到 `budgets.exploreShare`(預設 0.5,派工次數或 Worker 時間任一達到即可),而且連續未合併的實驗還不到 `budgets.maxStaleExperiments`(預設 6)個時,`complete` 仍是 false,Supervisor 會被要求讀實驗證據、再提出一批新實驗。plan.md 開頭會顯示「尚未結束」和目前的數字。想早點收工就把這兩個值調小。

沒有指標的軟體題,計畫可以帶一個 `## 回歸`:一條跑整套測試的指令,每個測試印一行(TAP 的 `ok`/`not ok`,或 `PASS name`/`FAIL name`;指令本身的 exit code 不看)。引擎在每次合併前,於合併結果的乾淨 checkout 上跑它:整合分支上已通過的測試若變成失敗,就拒絕合併;測試改名或刪除可以,只要通過的數量沒有變少。plan.md 開頭會顯示目前通過幾個。第一次合併前若還沒有紀錄(例如接手已有測試的既有專案),引擎會先在整合分支上跑一次,當作比較的起點。

任務第一次派出前,引擎會在本機的整合分支 checkout 上先跑一次它的驗收指令(最多 120 秒):如果在任何工作之前就已經通過,代表它沒有檢查這個任務要加的東西,任務不會派出,`skipped` 和任務備註會要求 Supervisor 改寫驗收。實驗不檢查;本來就不該改變外在行為的任務(重構、整理、文件)標 `kind: refactor` 可以豁免。跑超過 120 秒或失敗都視為正常。

Worker 的機器不一定和使用者的一樣。有回歸指令的 run,所有任務做完後,引擎會在這台機器(Supervisor 所在、使用者會用成品的機器)的整合分支 checkout 上跑一次回歸指令;在 Worker 機器上通過、在這裡失敗的測試,會讓 `complete` 保持 false,並把失敗的測試和輸出(stderr 優先)交給 Supervisor,要它安排修正任務(常見原因:用 `sh` 跑需要 bash 的腳本、GNU 才有的選項、寫死的路徑)。修正合併後會再檢查一次;失敗達 `budgets.maxHomeChecks`(預設 2)次後就不再擋,改成警告,因為也可能只是這台機器缺工具。所有任務都在本機跑的 run 不做這項檢查。Supervisor 也被要求:repo 附有驗收測試時,每個任務的驗收只跑自己負責的部分加上依賴任務的部分,全套留給最後;要交給人繼續開發的軟體,計畫最後有一個交接任務(README 寫結構、執行、測試、如何擴充,專案自己的測試指令,`.gitignore`,不 commit 依賴與產物)。

實驗分支裡的候選必須預設開啟,引擎照分支原樣、不帶任何參數執行評分指令。實驗量到的分數若和 `psv/integration` 完全相同,多半是 Worker 把候選關掉了、引擎量到的其實是舊流程,所以這次嘗試判為失敗並重做;若候選開著確實得到相同分數,證據裡要寫 `same_score_reason` 說明原因。

### 時間上限是決策點

Worker 到達時間上限時不會被直接砍掉。`collect` 會把它列在 `decisions`,附上 engine 驗證過的進度(分支上的 commit 數、是否已推送、距離上次 commit 多久)和 Worker 的畫面(未驗證),由 Supervisor 用 `decide` 決定:`extend` 延長(不超過起始上限的 `maxExtendFactor` 倍,預設 2,也不超過專案剩餘的時間預算)、`submit` 停下並驗收它已提交的內容、`stop` 停下並保留 commit 給下一次嘗試。`decisionMinutes`(預設 10 分鐘)內沒有決定,或到達硬上限,Worker 會被停下,已 commit 的內容仍會推送並驗收;這一步由 extension 執行,不需要模型回應。超時不再自動把下次的時間乘 1.5,也不再升 tier:要多給時間,由 Supervisor 在 `dispatch` 時用 `minutes` 指定。

Supervisor 的模型呼叫失敗(端點連不上、供應商故障,Pi 自己的重試也用完)時,不算 Supervisor 決定停下:extension 不會立刻催它(那樣會連續失敗、用完催促次數後永遠閒置),而是 1、2、5、10 分鐘後叫醒它,之後每 15 分鐘再試,run 沒完成就一直試;期間 hc/herdr 顯示 working 與錯誤訊息。叫醒時會要它先 `collect` 再 `plan_read`,補上這段時間停下的 Worker。操作者自己輸入訊息會取消排定的重試。

Worker 做到一半就結束自己那一輪(停在輸入框、分支還沒推上去)時,engine 會直接送訊息要它繼續做完並推送,不會叫醒 Supervisor 的模型,也不算一次失敗。最多提醒 `budgets.maxReminders`(預設 2)次,之後仍沒推送才照舊判為失敗並重派;journal 會記一筆 `reminded`。

### 機器或模型故障時

規劃與判斷由 Supervisor(LLM)負責;狀態、故障偵測、預算結算和故障恢復由 engine 負責,不需要模型:

- **Worker 停下就由 engine 結算**:extension 的看守一發現 Worker 停了,就直接執行驗收、合併、記錄分數,再把結果寫在喚醒訊息裡交給 Supervisor。模型連不上時也照樣結算,看守不會停。
- **機器連不上不計時**:hc 回報機器不是 `connected`,或 `hc wait` 失敗且機器連 `true` 都跑不了時,那台機器上的 Worker 標為 `offline`,這段時間不算進它的時限,也不算進 `maxMinutes`。
- **連不上太久就改派**:超過 `budgets.offlineMinutes`(預設 10 分鐘),engine 放棄這次嘗試(不扣嘗試次數、不升級),立刻依原計畫把任務派到其他可用的機器;原機器回來後,engine 會把被放棄的 Worker 停掉,不會兩邊同時跑完。
- **shared 資料夾所在機器離線**:新 Worker 用自己機器上現有的副本開工;做完的成果先留在 Worker 機器上,等 shared 機器回來再補送(`status` 的 `sharedNotCopied`)。`plan.md`、`state.json`、journal 和 `psv/integration` 本來就只存在執行 Supervisor 的這台機器上,不依賴任何 Worker 機器。
- **Supervisor 的模型備援**:`config.json` 的 `fallbackModels`(如 `["anthropic/claude-opus-5-5"]`)是模型呼叫失敗時依序改用的模型,應該走和主模型不同的路線(另一個 proxy 或 provider)。用備援 30 分鐘後,下一次喚醒會試著換回主模型。
- **告警**:只有 engine 自己救不回來時才通知人:遺失的任務沒有任何機器能接手,或 Supervisor 的模型在所有備援上都連不上。一律記在 journal(`alert`);`config.json` 的 `alert.command` 會同時執行,訊息在 `$PSV_ALERT`,例如 `{"alert": {"command": "echo \"$PSV_ALERT\" >> ~/psv-alerts.log"}}`,或改成送到手機通知服務的指令。同一件事半小時內只通知一次。

每次派工會在 Worker 所在機器的 herdr 以 git worktree 開啟該任務的 workspace,顯示該 Worker 的 terminal;同一專案的任務都歸在一個以專案命名的 workspace 底下,它本身的 pane 顯示該專案 `plan.md` 的執行狀況(各任務狀態、所在機器與 agent、預算用量),由 Supervisor 每次更新進度時寫到該機器的專案資料夾;最後一個任務結束時一併關閉。只在 Worker 所在的機器開啟,執行 Supervisor 的這台不會開。任務驗收後自動關閉。Worker 的 terminal 帶有 `herdr-native.hidden=1` 標籤,herdr 不會把它加進你原有的 workspace。該機器沒有執行中的 herdr 時略過,也可在 `config.json` 設 `"workspaces": false` 關閉。

在一般資料夾執行時,`pi-supervisor` 會自動 `git init` 並建立一個空的首次 commit(家目錄、`/` 與系統暫存目錄除外)。Worker 只看得到已 commit 的內容,資料夾裡既有但未提交的檔案需要你先自行提交。

repo 有 `origin` 時,所有機器都從 `origin` 取得程式碼並推回分支。沒有 `origin` 時,Supervisor 會透過 SSH 在每台機器的 `~/.pi-supervisor/hub/` 放一份 bare repo 來交換分支。

預設預算:每個任務 3 次嘗試、連續改寫計畫 3 次、總共 40 次派工、Worker 執行時間合計 480 分鐘、單一 Worker 60 分鐘、單次驗收 15 分鐘。`plan.md` 開頭的 `> ` 幾行是目前狀況:baseline 是否通過、主幹與最佳分數、未合併的實驗、預算用量;`pi-supervisor status` 也有同樣的資訊(`baseline`、`scores`、`decisions`)。

`~/.config/pi-supervisor/config.json`(皆為選填):

```json
{
  "model": "magpie/codex/gpt-6.2-sol",
  "agents": { "pi-bolt": ["env", "SSH_CONNECTION=1", "pi-bolt", "--approve", "--model", "magpie/codex/gpt-6.2-sol"] },
  "prefer": ["pi-bolt"],
  "budgets": { "maxDispatches": 40, "maxMinutes": 480 },
  "minFreeGb": 5,
  "shared": { "machine": "leon", "root": "psv-shared", "ssh": "leon" },
  "maxFileMb": 50,
  "tiers": {
    "lightest": { "agent": "agy", "model": "Gemini 4 Hydrogen (Low)", "attemptMinutes": 15 },
    "light":    { "agent": "agy", "model": "Gemini 4 Hydrogen (Medium)", "attemptMinutes": 30 },
    "medium":   { "attemptMinutes": 60, "choices": [
      { "agent": "codex",   "model": "gpt-6.2-sol",                            "effort": "high" },
      { "agent": "claude",  "model": "claude-opus-5-5",                        "effort": "high" },
      { "agent": "pi-bolt", "model": "magpie/codex/gpt-6.2-sol",               "effort": "high" },
      { "agent": "pi-bolt", "model": "magpie/opencode-go/deepseek-v4.1-flash", "effort": "high" } ] },
    "tough":    { "choices": [
      { "agent": "claude", "model": "claude-fable-5-2", "effort": "high",  "attemptMinutes": 30 },
      { "agent": "claude", "model": "claude-opus-5-5",  "effort": "xhigh", "attemptMinutes": 120 } ] }
  }
}
```

`model` 是 Supervisor 本身用的 Pi 模型,未設定時用 Pi 的預設;`pi-supervisor -- --model X` 可單次覆寫。範例中的 `magpie/...` 經由 magpie gateway,一個 Codex 帳號額度用完會自動換下一個。`agents` 覆寫各 agent 的啟動指令,任務內容會附加為最後一個參數。設定了 `prefer` 時,Worker 只會使用清單內的 agent,依序選用;未列出的名稱直接當作程式或 `hc` template 名稱。預設值讓 `claude`、`codex`、`pi`、`pi-bolt`、`agy`、`gemini`、`opencode` 以關閉所有權限詢問的方式執行,因為無人值守時 agent 不能停下來等人回答。Worker 因此擁有該機器上執行帳號的全部權限。

Supervisor 依任務難度為每個任務標 `tier`(由輕到重 `lightest`、`light`、`medium`、`tough`,未標為 `medium`,也是最常用的一級)。每一級在 `tiers` 設定 Worker 的 agent、模型與單次時間上限:模型以 `--model` 傳給該級的 agent(取代 agent 指令中原有的 `--model`);沒設 `agent` 就依 `prefer` 選,沒設 `model` 就用 agent 指令本身的模型;未設 `attemptMinutes` 時 lightest 15 分鐘、light 30 分鐘、medium 用 `budgets.attemptMinutes`、tough 120 分鐘。一級也可以用 `choices` 列出多組 agent/模型(每組可另設 `attemptMinutes`,以及思考程度 `effort`:claude 以 `--effort`、pi / pi-bolt 以 `--thinking`、codex 以 `-c model_reasoning_effort` 傳入;agy 的程度寫在模型名稱裡,例如 `Gemini 4 Hydrogen (Low)`),同一級的任務會分散到這幾組:目前執行中最少的那組優先,同數時依列出順序。`tiers` 指定的 agent 即使不在 `prefer` 也可使用。Agent 若拒絕自己的設定檔或給它的模型,該機器上的這個 agent 會被標為不可用,改用其他選擇。若沒有任何機器能跑某一級的 agent(未安裝、未登入、額度用完),任務直接改用上一級;若只是機器忙碌或磁碟不足,則等待而不升級。任務本身指定了 `agent` 時固定用它,仍套用該級的時間上限,但模型只在它就是該級的 agent 時才換。任務失敗一次,下一次嘗試就升一級(最高 tough);之後重寫計畫也不會把它降回去,除非任務的描述或驗收指令被改寫(視為新的工作)。重試的時間上限不會少於先前任何一次嘗試;前一次因超時失敗時,再加五成。前一次嘗試若已 push 了部分成果,下一次嘗試會拿到它的 branch,從那裡接著做。

大檔案不走 git。設定 `shared` 後,`machine` 那台的 `~/<root>/<專案>/` 是共享資料夾,Worker 以環境變數 `PSV_SHARED` 取得它在自己機器上的路徑,並且只寫入 `$PSV_SHARED/<任務 ID>/`。其他機器在同一路徑保留一份副本:派工前以 rsync 從 `ssh` 指定的位址(預設為該機器在 hc 中的 ssh 位址)取回整個資料夾,任務驗收通過後把它自己的子資料夾送回;因此每台 Worker 機器都要能免密碼 ssh 到該機器。`$PSV_SHARED/<任務 ID>/local/` 放只有該次執行需要的檔案(checkpoint、venv、下載的權重、快取),留在原機器,不會複製;回傳在獨立的隱藏 terminal 中執行,最多 60 分鐘,不受 hc exec 十分鐘的限制。驗收指令同樣拿得到 `PSV_SHARED`。不論是否設定 `shared`,分支歷史中只要有超過 `maxFileMb`(預設 50 MB)的檔案,該次嘗試即判定失敗,提示 Worker 改放共享資料夾。

派工前會檢查該機器工作資料夾所在磁碟的剩餘空間,少於 `minFreeGb`(預設 5 GB)時不派到那台,改派其他機器,也不會用掉任務的嘗試次數;15 分鐘後再重新檢查。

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

## 測試

```sh
npm test
```
