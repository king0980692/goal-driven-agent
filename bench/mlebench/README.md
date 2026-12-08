# MLE-bench 測試

用 [MLE-bench](https://github.com/openai/mle-bench) 的 Kaggle 比賽測 `pi-supervisor`:只給它比賽的公開資料與 MLE-bench 的 agent 說明,由它自己規劃、訓練模型並交出 `submission/submission.csv`,最後用 MLE-bench 的評分程式對隱藏答案評分。

```sh
mlebench prepare -c spooky-author-identification --data-dir ~/mle-bench-data   # 在 ~/mle-bench-src/.venv 執行;需要 ~/.kaggle/kaggle.json 並先在 Kaggle 加入該比賽
bench/mlebench/herdr.sh spooky-author-identification   # 啟動並在 mac-m1 開 workspace「<比賽>」(左:Supervisor;右:plan.md 每個任務一行,顯示狀態、tier、標題,按 e 用 $EDITOR 修改 plan.md、存檔後通知 Supervisor 以 plan_read 接手,按 b 問 Supervisor 側問題(btw);評分在隱藏的 hc terminal `<Supervisor 名稱>-eval`)
bench/mlebench/start.sh spooky-author-identification   # 只啟動,不開 workspace
bench/mlebench/eval.sh spooky-author-identification    # 評 psv/integration 的 submission/submission.csv
```

- 比賽資料在 `$MLEBENCH_DATA`(預設 `~/mle-bench-data`),MLE-bench 原始碼在 `$MLEBENCH_SRC`(預設 `~/mle-bench-src`)。只有 `prepared/public/` 會複製到 repo 的 `data/`,`prepared/private/` 的答案只在評分時使用。
- 執行與評分輸出在 `$MLEBENCH_HOME`(預設 `~/mle-bench-eval`):`runs/<比賽>/` 是交給 Supervisor 的 repo,`eval/<比賽>-<時間>/summary.json` 是 `mlebench grade-sample` 的結果,另加上這個分數在原始 leaderboard 的名次。
- 交給 Supervisor 的說明在 `goal.md`。
- 觀察用的 workspace 開在 Supervisor 所在的本機(herdr 上的機器 `$MLEBENCH_SELF`,預設 `mac-m1`):本機沒有自己的 herdr server,由 `$MLEBENCH_SERVER`(預設 `leon`)的 herdr 以 `--machine` 開,pane 直接是本機的 shell。這是 debug 用的畫面;各任務的 worktree workspace 仍由 pi-supervisor 開在 Worker 所在的機器。hc terminal 名稱為 `ml-<比賽>`。
- 與 DevEval(`bench/deveval/`)互不相依;兩者都只借用 `bench/webgen/` 的 `watch.sh` 與 `status_line.py` 顯示 log 和進度。
