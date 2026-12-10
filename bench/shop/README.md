# Shop 測試(系統開發型)

給 `pi-supervisor` 一份「前後端分離購物網站」的 PRD,由它自己規劃、派工、完成,最後用一套事先寫好的驗收測試評估。和 `bench/mlebench/` 用同一套啟動與觀察方式,但驗收是軟體工程式的:不是把一個分數做到最高,而是每條需求的驗收條件都要通過。

```sh
bench/shop/herdr.sh shop-1        # 啟動並在 mac-m1 開 workspace「shop-1」(左:Supervisor;右:plan.md;評測在隱藏的 hc terminal `shop-shop-1-eval`)
bench/shop/start.sh shop-1        # 只啟動,不開 workspace
bench/shop/eval.sh shop-1         # 評 psv/integration;第二個參數可指定其他 git ref
bench/shop/eval.sh --reference    # 改評參考實作,用來確認測試本身沒問題(應全數通過)
```

## 交給 Supervisor 的內容(`task/`)

| 檔案 | 內容 |
|---|---|
| `PRD.md` | 需求 R-01–R-11,每條需求底下是 Given/When/Then 形式的驗收條件 AC-xxx;固定的介面(API、`data-testid`、頁面路徑、`./serve.sh` 與 port) |
| `openapi.json` | 後端 API 契約:路徑、request/response schema、status、錯誤碼 |
| `data/` | 種子商品 30 筆、使用者 3 位 |
| `acceptance/` | 驗收測試與 runner,只需要 Node.js 22+,不需要 npm 套件 |

說明在 `goal.md`:它寫明了驗收指令怎麼切、交接要交什麼。`goal-minimal.md` 只說要做什麼、之後會有團隊接手,其餘交給 Supervisor 自己判斷,用來測 pi-supervisor 本身是否懂得軟體專案該怎麼驗收與交接(`SHOP_GOAL=goal-minimal.md bench/shop/herdr.sh shop-2`)。實作語言、框架、儲存方式由 Supervisor 決定。`reference/` 是參考實作,不會交給 Supervisor。

## 驗收測試的設計

這套測試對應到 MLE-bench 的 `validation.csv`,但寫法是軟體工程的測試金字塔,不是資料集:

- **需求可追蹤**:每個測試的名稱以它驗證的 AC 編號開頭。`node acceptance/run.mjs --trace` 印出「需求 → 測試」矩陣,有 AC 沒有測試時以非 0 結束。
- **三層**:
  - `contract/`:`openapi.json` 裡每一個有文件的 response(操作 × status)各一個測試,檢查 status、Content-Type、body schema。另有一個測試確認契約裡每個 response 都有對應的情境。
  - `api/`:業務規則,例如庫存上限、結帳要嘛全部成功要嘛全部不變、下單時的價格快照、401/403/404/409。
  - `e2e/`:用 [LightPanda](https://github.com/lightpanda-io/browser) 走使用者流程:瀏覽、搜尋、登入、加入購物車、結帳、取消訂單。資料用 API 準備,操作與檢查都在瀏覽器裡,元素一律用 `data-testid` 找。
- **可重現**:每個測試開始前都呼叫 `POST /api/test/reset` 還原種子資料;每個 e2e 測試用獨立的 browser context。
- **自足**:`acceptance/run.mjs` 依序執行 `./setup.sh`(有的話)和 `./serve.sh`,然後啟動 LightPanda(第一次使用時下載到 `~/.cache/lightpanda/`),三者都用空閒 port,所以同一台機器可以同時跑好幾份。最後輸出每條需求的 PASS / PARTIAL / FAIL。只有全部測試都通過時 exit code 才是 0。可以用 `api/cart`、`e2e` 這類路徑,或 `--grep AC-06`,只跑其中一部分。Worker 的驗收指令就用這個方式指定。
- **LightPanda 的 CDP 用法**:`acceptance/lib/browser.mjs` 是不依賴任何套件的小型 CDP client,直接用 Node 內建的 WebSocket。LightPanda 不排版、不能截圖,所以 PRD 規定畫面上不顯示的元素就不要放在 DOM 裡(或依規定設為 `disabled`)。
- **測試要抓得到錯**:參考實作會全數通過(117 個測試約 10 秒)。故意弄壞以下任一處,對應的需求就會變成 PARTIAL:小計算錯、結帳不是全有全無、沒檢查訂單擁有者、前端金額格式錯、沒有 deep link。

## 變更需求:測「之後能持續開發」

交接檢查只看得出表面。更直接的測法是真的提一個新需求。`followup/` 是第二版需求 R-12「商品評論」,內容包括:

- `PRD.md` §6
- `openapi.json` 1.1.0
- 新增的 api、e2e、contract 測試

測法:

1. `followup.sh shop-1 shop-1r` 把 shop-1 的 `psv/integration`(連同歷史)複製成新的 run,在上面 commit 這份變更需求,再用 `goal-followup.md` 交給 pi-supervisor。這份目標只說「團隊在維護這個 codebase,加上 R-12,原本能用的要繼續能用」。
2. 用 `herdr.sh shop-1r` 觀察。
3. 用 `eval.sh shop-1r` 評測。

評測時除了全套測試(舊的 117 條加 R-12 共 135 條),還會在 `summary.json` 的 `change` 寫出這次改動動了多少既有檔案:新檔幾個、改了哪些既有檔、增刪幾行。改動愈集中,代表原本的 codebase 愈好接手。

`eval.sh --reference followup` 用參考實作驗證這套變更需求本身,參考實作會全數通過。

## 營運資料持久化(R-13)

`durable/` 在第一版 PRD 後面加上 §7:商店要上線營運,資料必須撐過 `serve.sh` 重啟,但儲存方式仍由 Supervisor 決定。驗收時,`acceptance/run.mjs` 給 `serve.sh` 一個空的 `DATA_DIR`。測試需要重啟時,打 `$SHOP_CONTROL/restart`,runner 會送 SIGTERM,再用同樣的 port 和 `DATA_DIR` 重新啟動。R-13 共 3 條:

- 帳號、訂單、購物車、庫存、價格在重啟後都還在。
- 重啟後 id 不會重複使用。
- reset 後再重啟,只剩種子資料。

從頭開發用 `SHOP_FIXTURES=durable SHOP_GOAL=goal-minimal.md bench/shop/start.sh shop-8`,`eval.sh` 會自動套用同一組 fixture。`eval.sh --reference durable` 會全數通過(120/120)。若把參考實作改成只存在記憶體,會有 2 條失敗。

## 評測

`eval.sh` 會:

1. 取出 run 的 `psv/integration`。
2. 用 `task/` 的原版覆蓋 `acceptance/`、`openapi.json`、`data/`、`PRD.md`。如果 run 改過這些檔案,會記在 `fixtureChanges` 並在畫面上警告。
3. 在本機跑完整套測試。

結果放在 `$SHOP_HOME/eval/<id>-<時間>/`(`$SHOP_HOME` 預設是 `~/shop-bench-eval`):

- `summary.json`:是否全部通過、每條需求的狀態與失敗的測試、每個測試的結果
- `run.log`:完整輸出
- `checkout/`:評測用的程式碼

`runs/<id>/` 是交給 Supervisor 的 repo。`herdr.sh` 的機器與 socket 設定和 mlebench 相同,環境變數前綴改為 `SHOP_`(`SHOP_SERVER`、`SHOP_SELF`、`SHOP_HERDR_SOCKET`)。
