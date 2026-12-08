# DevEval 測試

用 [DevEval(DevBench)](https://github.com/open-compass/DevEval) 的 22 個 repository 測 `pi-supervisor`:只給它 PRD,由它自己寫設計文件、`plan.md` 並派工完成,最後用 DevEval 隱藏的測試驗收。

```sh
bench/deveval/show.sh                 # 列出 22 個 repository;加名稱看 PRD 與哪些內容不給 Supervisor
bench/deveval/herdr.sh lice readtime  # 啟動並在 mac-m1 每題開一個 workspace「<題名>」(左:Supervisor;右:plan.md 每個任務一行,顯示狀態、tier、標題,按 e 用 $EDITOR 修改 plan.md、存檔後通知 Supervisor 以 plan_read 接手,按 b 問 Supervisor 側問題(btw);評測在隱藏的 hc terminal `<Supervisor 名稱>-eval`)
bench/deveval/tmux.sh lice readtime   # 同上,但改開在本機 tmux session「deveval」
bench/deveval/start.sh lice           # 建立 runs/lice,把 PRD 交給 pi-supervisor(在 hc terminal 內執行)
bench/deveval/eval.sh lice            # 取出 psv/integration 的成品,加上隱藏測試,在 leon 上用 uv 執行
bench/deveval/eval.sh lice --reference   # 改評 DevEval 自己的參考實作,用來確認評測流程本身沒問題
```

- `herdr.sh` 的觀察用 workspace 開在 Supervisor 所在的本機(herdr 上的機器 `$DEVEVAL_SELF`,預設 `mac-m1`),由 `$DEVEVAL_SERVER`(預設 `leon`)的 herdr 以 `--machine` 開,pane 直接是本機的 shell。這是 debug 用的畫面。
- 環境在 `$DEVEVAL_HOME`(預設 `~/deveval-bench-eval`):`DevEval/` 是原始 repo(第一次執行時自動 clone),`runs/<repo>/` 是交給 Supervisor 的 repo,`eval/<repo>-<時間>/` 是評測輸出。
- Supervisor 拿到的:PRD 全文,加上 DevEval 的 `required_files` 中的資料與建置檔(例如 lice 的 `templates/`)。參考的 UML、架構文件、原始碼與測試都不給。
- 評測在 `$DEVEVAL_GRADER`(預設 `leon`,需有 uv)上以 `hc exec` 執行:成品經 stdin 傳入暫存資料夾,依賴裝進新的 uv virtualenv(Python `$DEVEVAL_PYTHON`,預設 3.10,與 DevEval 的參考環境相同),結束後刪除。單次上限 10 分鐘。測試以該機器的帳號直接執行,沒有容器隔離,與 Worker 在該機器上的權限相同。
- 分數是 acceptance test 的通過率:它們依 PRD 的用法從外部呼叫程式。unit test 會 import 參考實作的內部名稱,PRD 沒有規定這些名稱,所以另列在 `summary.json` 的 `unit`,不算進分數。
- 目前只評 Python 的 10 題;Java、C++、JavaScript 的題目可以啟動,但 `eval.sh` 會拒絕評分。
