# Lite Player

輕量可攜的 Windows 本機 3D VRM 虛擬角色播放器，專為 OBS 視窗擷取直播與錄影設計，基於 `@livliv-dev/player`、`three`、`@pixiv/three-vrm`、`@mediapipe/tasks-vision` 與 `pywebview`（Edge WebView2）。

## 可攜版目錄結構（`dist/`）

```text
dist/
├── LitePlayer.exe     # 主程式（純 GUI，無主控台黑窗）
├── config.json        # 統一設定檔（模型位置角度、常用表情、打光手感、鏡頭校正）
├── models/            # 直接放 .vrm 模型檔案（也可拖曳進視窗）
├── snapshots/         # 透明底 PNG 截圖輸出資料夾
└── webview/           # WebView2 本機快取（完全不汙染桌面或系統 Edge 設定檔）
```

## 開發與打包

### 1. 前端建置（Node.js 18+）

```powershell
npm install
npm run typecheck
npm run build
```

### 2. 桌面版打包（Python 3.11+ `.venv`）

```powershell
python -m venv .venv
.\.venv\Scripts\pip install pywebview pyinstaller
.\.venv\Scripts\python.exe desktop\make_icon.py
.\.venv\Scripts\pyinstaller.exe --noconfirm --distpath . LitePlayer.spec
```

### 3. 執行自動化測試

```powershell
npm run typecheck
.\.venv\Scripts\python.exe -m unittest desktop\test_app.py -v
```

### 4. GitHub Actions 手動發佈 Release

在 GitHub 倉庫的 **Actions → Build & Release Windows Portable → Run workflow** 輸入版號（例如 `0.0.2`），即會在乾淨的 `windows-latest` 環境自動跑完型別檢查、單元測試、打包 `LitePlayer-v<版號>-win64.zip` 並發佈到 Releases（不會在每次 commit 自動觸發）。

## 架構筆記

* **視窗置頂**：`pywebview` 內建 `winforms.py` 的 `on_top` 屬性在背景執行緒呼叫會觸發 WinForms 跨執行緒死鎖，因此 `desktop/app.py` 改用純 Win32 `EnumWindows` + `SetWindowPos(..., SWP_ASYNCWINDOWPOS)` 非同步切換置頂。
* **OBS 擷取不卡幀**：透過 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 停用被遮擋視窗降頻並自動放行本機麥克風／攝影機權限。
* **授權**：原始碼採用 Apache-2.0（見 `LICENSE` 與 `NOTICE`）。
