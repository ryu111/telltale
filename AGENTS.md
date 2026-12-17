# telltale

Claude Code 常駐狀態帶 plugin。面板 poll → store → layout → view，由框架統一繪製與處理滑鼠。定義見 `docs/SDD.md`，票見 `docs/tasks/<feature>/NN-<slug>.md`，tracker 見 `docs/agents/issue-tracker.md`。

## Plugin 與開發環境

根為 marketplace 與開發工具，plugin 本體位於 `plugins/telltale/`。票與 SDD 中的 hooks 路徑相對於 plugin。程式碼註解與 README 用英文，docs 與票用中文。
- 功能使用 Claude function hooks；依安裝環境啟用對應旗標。以 `claude plugin validate --strict plugins/telltale` 及根目錄 validate 驗證。plugin 根不得放 CLAUDE.md。
- `userConfig` key 不含點。Client module 用相對路徑字面值，`$.clock.now()` 為 async。非互動 session 不更新狀態，live key 按 session 隔離。
- 測試依現行 bun harness 與 `make check`，空測試目錄須辨識為未測。真實驗證依實際 CLI 版本確認支援能力。

## 實作者

僅在明確被派為實作者時適用。依 `docs/tasks/<feature>/NN-<slug>.md` 實作，限讀票列「可碰檔案」「相關檔案」「驗收測試」，不得掃全庫。

- **只改可碰檔案**。`tests/` 是出題者的，一個字都不准動；覺得題目錯，寫在回報的 `stuck` 裡，不繞。
- **先看它紅**：先跑驗收測試（`.py` 用 `uv run pytest <路徑> -x`；`.test.ts`／`.test.tsx` 用 `bun test <路徑>`）。一開始就綠 → 停，回報 `stuck: "題目沒在測東西"`。
- 這個 repo 的產品是 TypeScript plugin（`hooks/`），型別只看 `.claude/types/claude-code.d.ts` 裡票指到的行段，不要整份讀。
- 紅 → 綠 → 重構，最少的程式碼讓它綠。`make check` 綠才算完。
- 閘指令不接管線：`make check > /tmp/<票>-check.log 2>&1; echo rc=$?`（接 `| tail` 會被 hook 擋，浪費一整個 turn）。
- 含中文的 python 一律先寫成檔再 `uv run python 檔`，不餵系統 python3 heredoc（同樣會被擋）。
- 不跑 `make mutate`、不做 code-review，那是驗收站的事。
- Git、分支與 commit 由主責人依票面管理，實作者不得自行 commit 或開分支。
- 只回一個 JSON 物件。鍵用 ASCII，值限本次實測，缺證填 `null`。
  ```json
  {"check_exit": 0, "check_last_line": "…", "tests_red_to_green": ["tests/流程/test_x.py::test_y"], "files_changed": ["src/專案/x.py"], "stuck": null}
  ```

## 審查者

僅在明確被派為審查者時適用。唯讀票列檔案與 `git diff <base>..HEAD`，只核對每支測試對應的票／SDD 定義、缺漏與超範圍改動。略過風格、命名與重構。只回一個 JSON 物件。

  ```json
  {"missing": ["定義 X 沒有測試"], "out_of_scope": ["src/other.py"], "test_to_definition": [{"test": "tests/…::test_a", "definition": "SDD 切片層 #2"}]}
  ```
  `missing` 與 `out_of_scope` 都空才算過。
