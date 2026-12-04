# WebGen-Bench 測試

用 [WebGen-Bench](https://github.com/mnluzimu/WebGen-Bench) 的題目測 `pi-supervisor`,並以它的 WebVoyager UI agent 驗收。

```sh
python3 bench/webgen/show.py            # 列出 101 題;加題號看全文與測試案例,加關鍵字篩選
bench/webgen/tmux.sh 000010 000046   # 啟動並在 tmux session「webgen」中每題開一個 window(Supervisor、評測、log 三個 pane)
bench/webgen/start.sh 000010      # 建立 runs/000010,把題目交給 pi-supervisor(在 hc terminal 內執行)
bench/webgen/eval.sh 000010       # 取出 psv/integration 的成品,啟動網站,跑該題的 UI 測試案例
```

- 環境在 `$WEBGEN_HOME`(預設 `~/webgen-bench-eval`):`WebGen-Bench/` 是原始 repo,`venv/` 是 Python 環境,`tools/` 內有 pm2,`runs/<id>/` 是交給 Supervisor 的 repo,`eval/<id>-<時間>/` 是評測輸出。
- 判定用的視覺模型讀取 repo 根目錄 `.env` 的 `VISION_BASE`、`VISION_MODEL`、`VISION_API_KEY`(OpenAI chat completions 相容,需可收圖片)。
- Supervisor 只拿到題目的 `instruction` 與啟動方式的要求,看不到 `ui_instruct` 測試案例。
- 對原始 repo 的唯一修改:`webvoyager/run.py` 的模型位址改由 `WEBVOYAGER_BASE_URL` 提供(`eval.sh` 會自動套用)。
- pm2 使用獨立的 `PM2_HOME`,不會影響你自己的 pm2 程序。
