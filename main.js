/**
 * POLYJUICE — Electron Main Process
 * 
 * 브라우저/프로그램 창 외부에 플로팅 패널로 붙어서 동작합니다.
 * - 화면 오른쪽에 도킹되는 플로팅 패널 (항상 최상위)
 * - 전역 단축키: Ctrl+Shift+G → 현재 앱에서 선택된 텍스트 캡처
 * - 시스템 트레이 상주
 * - 접기/펼치기 토글
 */

const { app, BrowserWindow, globalShortcut, clipboard, Tray, Menu, ipcMain, screen, nativeImage, dialog, net } = require("electron");
const path = require("path");
const fs = require("fs/promises");

const gotSingleInstanceLock = app.requestSingleInstanceLock();

let PDFParse = null;
let mammoth = null;
let Tesseract = null;
let JSZip = null;
let CFB = null;

// pdf-parse v2는 함수가 아니라 PDFParse 클래스를 내보냄
try { ({ PDFParse } = require("pdf-parse")); } catch (_) {}
try { CFB = require("cfb"); } catch (_) {}
try { mammoth = require("mammoth"); } catch (_) {}
try { Tesseract = require("tesseract.js"); } catch (_) {}
try { JSZip = require("jszip"); } catch (_) {}

let mainWindow = null;
let tray = null;
let isCollapsed = false;

const MAX_FILE_BYTES = 40 * 1024 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 250000;
const STORE_FILE = "geulfit-store.json";

// ─── 설정 ───
const PANEL_WIDTH = 380;
const PANEL_HEIGHT_RATIO = 0.85; // 화면 높이의 85%
// 접힘 상태: 화면 가장자리에 붙는 미니 포스트잇 크기
const COLLAPSED_W = 36;
const COLLAPSED_H = 140;
let expandedBounds = null; // 접기 전 패널 크기·위치 저장

// ─── 메인 윈도우 생성 ───
function createWindow() {
  const display = screen.getPrimaryDisplay();
  const { width: screenW, height: screenH } = display.workAreaSize;
  const panelH = Math.round(screenH * PANEL_HEIGHT_RATIO);
  const panelY = Math.round((screenH - panelH) / 2);

  mainWindow = new BrowserWindow({
    width: PANEL_WIDTH,
    height: panelH,
    x: screenW - PANEL_WIDTH - 12,
    y: panelY,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: true,
    skipTaskbar: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // 너비는 고정(min=max), 높이만 화면의 50%~100% 사이에서 조정 가능
  mainWindow.setMinimumSize(PANEL_WIDTH, Math.round(screenH * 0.5));
  mainWindow.setMaximumSize(PANEL_WIDTH, screenH);

  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  // 부드러운 등장
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  });

  // 닫기 시 트레이로 최소화
  mainWindow.on("close", (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

// ─── 패널 접기/펼치기 ───
function toggleCollapse() {
  if (!mainWindow) return;
  const display = screen.getPrimaryDisplay();
  const { width: screenW, height: screenH } = display.workAreaSize;

  if (isCollapsed) {
    // 펼치기: 접기 전 크기·위치로 복원, 높이 리사이즈 재허용
    const panelH = Math.round(screenH * PANEL_HEIGHT_RATIO);
    const b = expandedBounds || {
      x: screenW - PANEL_WIDTH - 12,
      y: Math.round((screenH - panelH) / 2),
      width: PANEL_WIDTH,
      height: panelH
    };
    mainWindow.setMinimumSize(PANEL_WIDTH, Math.round(screenH * 0.5));
    mainWindow.setMaximumSize(PANEL_WIDTH, screenH);
    mainWindow.setResizable(true);
    mainWindow.setBounds(b);
    isCollapsed = false;
  } else {
    // 접기: 화면 오른쪽 가장자리의 미니 포스트잇으로, 크기 고정
    expandedBounds = mainWindow.getBounds();
    mainWindow.setResizable(false);
    mainWindow.setMinimumSize(COLLAPSED_W, COLLAPSED_H);
    mainWindow.setMaximumSize(COLLAPSED_W, COLLAPSED_H);
    mainWindow.setBounds({
      x: screenW - COLLAPSED_W,
      y: expandedBounds.y + Math.round(expandedBounds.height / 3),
      width: COLLAPSED_W,
      height: COLLAPSED_H
    });
    isCollapsed = true;
  }
  mainWindow.webContents.send("collapse-state", isCollapsed);
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const display = screen.getPrimaryDisplay();
  const { width: screenW, height: screenH } = display.workAreaSize;
  const panelH = Math.round(screenH * PANEL_HEIGHT_RATIO);
  if (isCollapsed) {
    const b = expandedBounds || {
      x: screenW - PANEL_WIDTH - 12,
      y: Math.round((screenH - panelH) / 2),
      width: PANEL_WIDTH,
      height: panelH
    };
    mainWindow.setMinimumSize(PANEL_WIDTH, Math.round(screenH * 0.5));
    mainWindow.setMaximumSize(PANEL_WIDTH, screenH);
    mainWindow.setResizable(true);
    mainWindow.setBounds(keepBoundsOnScreen(b));
    isCollapsed = false;
    mainWindow.webContents.send("collapse-state", false);
  } else {
    mainWindow.setBounds(keepBoundsOnScreen(mainWindow.getBounds()));
  }
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
}

function keepBoundsOnScreen(bounds) {
  const display = screen.getDisplayMatching(bounds);
  const area = display.workArea;
  const minHeight = Math.round(area.height * 0.5);
  const width = Math.min(bounds.width || PANEL_WIDTH, area.width);
  const height = Math.min(Math.max(bounds.height || Math.round(area.height * PANEL_HEIGHT_RATIO), minHeight), area.height);
  return {
    x: Math.min(Math.max(bounds.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(bounds.y, area.y), area.y + area.height - height),
    width,
    height
  };
}

// ─── 선택 텍스트 캡처 (전역 단축키 / 패널 버튼) ───
// 원리: 이전 클립보드 저장 → (패널이 포커스면 Alt+Tab으로 원래 앱 복귀) →
//       Ctrl+C 시뮬레이션 → 딜레이 후 클립보드 읽기 → 복원
function captureSelection() {
  const prevClip = clipboard.readText();
  const { exec } = require("child_process");
  // 패널 버튼으로 실행하면 포커스가 패널에 있어 Ctrl+C가 원래 앱에 전달되지 않음
  // → Alt+Tab(직전 창 전환) 후 복사
  const panelFocused = mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused();

  const done = () => {
    setTimeout(() => {
      const text = clipboard.readText();
      if (text && text !== prevClip) {
        mainWindow.webContents.send("captured-text", text);
        showMainWindow();
      }
      // 클립보드 복원
      clipboard.writeText(prevClip);
    }, 350);
  };

  if (process.platform === "win32") {
    const keys = panelFocused
      ? "[System.Windows.Forms.SendKeys]::SendWait('%{TAB}'); Start-Sleep -Milliseconds 350; [System.Windows.Forms.SendKeys]::SendWait('^c')"
      : "[System.Windows.Forms.SendKeys]::SendWait('^c')";
    exec('powershell -command "Add-Type -AssemblyName System.Windows.Forms; ' + keys + '"', done);
  } else if (process.platform === "darwin") {
    const script = panelFocused
      ? "tell application \\\"System Events\\\"\\nkeystroke tab using command down\\ndelay 0.35\\nkeystroke \\\"c\\\" using command down\\nend tell"
      : "tell application \\\"System Events\\\" to keystroke \\\"c\\\" using command down";
    exec('osascript -e "' + script + '"', done);
  }
}

// ─── 변환 결과를 원래 앱의 커서 위치에 자동 입력 ───
// 클립보드에 쓰고 → Alt+Tab으로 직전 앱 복귀 → Ctrl+V 시뮬레이션
function pasteToTarget(text) {
  clipboard.writeText(text);
  const { exec } = require("child_process");
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      exec('powershell -command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(\'%{TAB}\'); Start-Sleep -Milliseconds 350; [System.Windows.Forms.SendKeys]::SendWait(\'^v\')"', () => resolve(true));
    } else if (process.platform === "darwin") {
      exec('osascript -e "tell application \\"System Events\\"\\nkeystroke tab using command down\\ndelay 0.35\\nkeystroke \\"v\\" using command down\\nend tell"', () => resolve(true));
    } else {
      resolve(false);
    }
  });
}

// ─── 시스템 트레이 ───
function createTray() {
  // 간단한 16x16 아이콘 (실제로는 icons/에서 로드)
  const iconPath = path.join(__dirname, "icons", "icon16.png");
  let trayIcon;
  try {
    trayIcon = nativeImage.createFromPath(iconPath);
  } catch (e) {
    // 폴백: 빈 아이콘
    trayIcon = nativeImage.createEmpty();
  }

  tray = new Tray(trayIcon);
  tray.setToolTip("POLYJUICE — 스타일 에이전트");

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "POLYJUICE 열기",
      click: () => {
        showMainWindow();
      }
    },
    {
      label: "선택한 글 가져오기 (Ctrl+Shift+G)",
      click: captureSelection
    },
    { type: "separator" },
    {
      label: "접기/펼치기",
      click: toggleCollapse
    },
    { type: "separator" },
    {
      label: "종료",
      click: () => {
        app.isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);

  tray.on("click", () => {
    showMainWindow();
  });
}

// ─── IPC 핸들러 ───
ipcMain.on("toggle-collapse", () => toggleCollapse());
ipcMain.on("capture-selection", () => captureSelection());
ipcMain.on("drag-window", (e, { deltaX, deltaY }) => {
  if (!mainWindow) return;
  const bounds = mainWindow.getBounds();
  mainWindow.setBounds({
    x: bounds.x + deltaX,
    y: bounds.y + deltaY,
    width: bounds.width,
    height: bounds.height
  });
});

// 하단 핸들 드래그로 높이 조절 (투명 프레임리스 창은 OS 기본 엣지 리사이즈가 동작하지 않아 직접 구현)
ipcMain.on("resize-window", (e, deltaY) => {
  if (!mainWindow || mainWindow.isDestroyed() || isCollapsed) return;
  const bounds = mainWindow.getBounds();
  mainWindow.setBounds(keepBoundsOnScreen({ ...bounds, height: bounds.height + deltaY }));
});

// 클립보드에 텍스트 쓰기 (변환 결과 복사)
ipcMain.handle("write-clipboard", (e, text) => {
  clipboard.writeText(text);
  return true;
});

// 클립보드 읽기
ipcMain.handle("read-clipboard", () => {
  return clipboard.readText();
});

// 원래 앱 커서 위치에 자동 입력
ipcMain.handle("paste-to-target", (e, text) => pasteToTarget(text));

ipcMain.handle("load-store", async () => {
  try {
    const raw = await fs.readFile(getStorePath(), "utf8");
    return JSON.parse(raw);
  } catch (_) {
    return { profiles: [], settings: {} };
  }
});

ipcMain.handle("save-store", async (_event, data) => {
  const safe = {
    profiles: Array.isArray(data?.profiles) ? data.profiles : [],
    settings: data?.settings && typeof data.settings === "object" ? data.settings : {}
  };
  const file = getStorePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file + ".tmp", JSON.stringify(safe, null, 2), "utf8");
  await fs.rename(file + ".tmp", file);
  return true;
});

function getStorePath() {
  return path.join(app.getPath("userData"), STORE_FILE);
}

// ─── 앱 라이프사이클 ───
ipcMain.handle("select-learning-files", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "스타일 참고 자료 선택",
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Documents and Images", extensions: ["txt", "md", "csv", "json", "html", "htm", "pdf", "docx", "hwp", "hwpx", "png", "jpg", "jpeg", "webp", "bmp"] },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle("read-learning-sources", async (_event, sources) => {
  const items = [];
  for (const source of sources || []) {
    try {
      const text = source.type === "url"
        ? await extractTextFromUrl(source.value)
        : await extractTextFromFile(source.value);
      items.push({ ok: true, type: source.type, value: source.value, text: cleanExtractedText(text) });
    } catch (error) {
      items.push({ ok: false, type: source.type, value: source.value, error: error.message || String(error) });
    }
  }
  return items;
});

const URL_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

async function extractTextFromUrl(url) {
  // Node fetch(undici)는 Windows 인증서 저장소·시스템 프록시를 무시해 사내망에서
  // self-signed certificate 오류가 나므로, Chromium 네트워크 스택(net.fetch)을 사용
  const response = await net.fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
    headers: {
      // 기본 UA는 다수 사이트에서 차단되므로 브라우저 UA 사용
      "User-Agent": URL_UA,
      "Accept": "text/html,application/xhtml+xml,application/pdf,text/plain,*/*"
    }
  });
  if (!response.ok) throw new Error(`URL fetch failed (${response.status})`);
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const buffer = Buffer.from(await response.arrayBuffer());

  if (contentType.includes("pdf") || /\.pdf(\?|#|$)/i.test(url)) return extractPdfText(buffer);

  const body = decodeWithCharset(buffer, contentType);
  if (!contentType.includes("html") && !/<html[\s>]/i.test(body)) return body;

  // HTML 페이지는 숨김 창에서 실제 렌더링 후 본문만 추출
  // (네이버 블로그의 mainFrame iframe, JS 렌더링 페이지, 사이트 메뉴/푸터 제거 대응)
  // ERR_FAILED 등 일시적 로드 실패가 있어 1회 재시도
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const rendered = await extractReadableTextFromPage(url);
      if (rendered && rendered.trim().length >= 100) return rendered;
      break; // 로드는 됐지만 본문이 빈약하면 재시도 대신 폴백
    } catch (_) {}
  }
  const fallback = stripHtml(body); // 렌더링 실패 시 정적 HTML 폴백
  // 로그인 필요·접근 제한·빈 페이지 등 내용을 얻지 못한 경우 명확히 안내
  if (fallback.replace(/\s+/g, "").length < 50) {
    throw new Error("열람할 수 없는 페이지입니다 (로그인 필요, 접근 제한 또는 내용 없음)");
  }
  return fallback;
}

// 렌더링된 페이지에서 본문 컨테이너의 innerText를 추출하는 스크립트
// (innerText는 줄바꿈이 보존되어 서식 구조 분석에 유리)
const PAGE_EXTRACT_SCRIPT = `(function () {
  function fromDoc(doc) {
    if (!doc || !doc.body) return "";
    var sels = [
      ".se-main-container",              // 네이버 스마트에디터 본문
      "#postViewArea",                   // 네이버 구 에디터 본문
      ".tt_article_useless_p_margin",    // 티스토리 본문
      ".wrap_body",                      // 브런치 본문
      "#articleBodyContents", "#dic_area", ".article_view", // 뉴스류
      "article", "main", "#content"
    ];
    for (var i = 0; i < sels.length; i++) {
      var el = doc.querySelector(sels[i]);
      if (el && el.innerText && el.innerText.trim().length > 200) return el.innerText;
    }
    return doc.body.innerText || "";
  }
  var frame = document.querySelector("iframe#mainFrame, iframe[name=mainFrame]");
  if (frame) {
    try {
      var t = fromDoc(frame.contentDocument);
      if (t && t.trim().length > 100) return t;
    } catch (e) {}
  }
  return fromDoc(document);
})()`;

function extractReadableTextFromPage(url) {
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 900,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        images: false
      }
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!win.isDestroyed()) win.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error("page render timeout")), 30000);
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    win.loadURL(url, { userAgent: URL_UA }).then(async () => {
      try {
        // 동적 렌더링·iframe 로딩 대기: 본문이 잡힐 때까지 최대 4회 재시도
        let text = "";
        for (let i = 0; i < 4 && !settled; i++) {
          await new Promise(r => setTimeout(r, 1200));
          if (win.isDestroyed()) return;
          text = String(await win.webContents.executeJavaScript(PAGE_EXTRACT_SCRIPT, true) || "");
          if (text.trim().length >= 300) break;
        }
        finish(resolve, text);
      } catch (e) {
        finish(reject, e);
      }
    }).catch(e => finish(reject, e));
  });
}

// content-type 헤더 또는 <meta charset>으로 EUC-KR 등 UTF-8 이외 페이지 대응
function decodeWithCharset(buffer, contentType) {
  let charset = (contentType.match(/charset=([\w-]+)/) || [])[1];
  let text = buffer.toString("utf8");
  if (!charset) {
    const meta = text.slice(0, 4096).match(/charset\s*=\s*["']?([\w-]+)/i);
    charset = meta && meta[1];
  }
  if (charset && !/^utf-?8$/i.test(charset)) {
    try { text = new TextDecoder(charset).decode(buffer); } catch (_) {}
  }
  return text;
}

async function extractPdfText(buffer) {
  if (!PDFParse) throw new Error("PDF parser is not installed");
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    return limitExtractedText(result.text || "");
  } finally {
    if (typeof parser.destroy === "function") await parser.destroy().catch(() => {});
  }
}

async function extractTextFromFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const stat = await fs.stat(filePath);
  const isImage = [".png", ".jpg", ".jpeg", ".webp", ".bmp"].includes(ext);
  const maxBytes = isImage ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
  if (stat.size > maxBytes) {
    throw new Error(`File is too large (${Math.ceil(stat.size / 1024 / 1024)}MB). Limit is ${Math.floor(maxBytes / 1024 / 1024)}MB.`);
  }
  const buffer = await fs.readFile(filePath);

  if ([".txt", ".md", ".csv", ".json"].includes(ext)) return limitExtractedText(buffer.toString("utf8"));
  if ([".html", ".htm"].includes(ext)) return limitExtractedText(stripHtml(buffer.toString("utf8")));

  if (ext === ".pdf") return extractPdfText(buffer);

  if (ext === ".docx") {
    if (!mammoth) throw new Error("DOCX parser is not installed");
    const data = await mammoth.extractRawText({ buffer });
    return limitExtractedText(data.value || "");
  }

  if (ext === ".hwpx") return limitExtractedText(await extractHwpxText(buffer));
  if (ext === ".hwp") return limitExtractedText(extractHwpText(buffer));

  if (isImage) {
    if (!Tesseract) throw new Error("OCR parser is not installed");
    const result = await Tesseract.recognize(buffer, "kor+eng");
    return limitExtractedText(result?.data?.text || "");
  }

  throw new Error(`Unsupported file type: ${ext || "unknown"}`);
}

function limitExtractedText(text) {
  text = String(text || "");
  if (text.length <= MAX_EXTRACTED_CHARS) return text;
  const head = Math.floor(MAX_EXTRACTED_CHARS * 0.55);
  const tail = MAX_EXTRACTED_CHARS - head;
  return text.slice(0, head) + "\n\n[...omitted for stability...]\n\n" + text.slice(text.length - tail);
}

// HWP 5.0(.hwp) — OLE 복합문서 → 섹션 압축 해제 → 레코드 순회
// 레코드 헤더의 level 필드로 본문 문단과 표(셀) 문단을 구분하고,
// 표는 〔표 R×C〕…〔/표〕 블록으로 감싸서 분석기가 분리할 수 있게 한다.
const HWP_EXT_CTRL = new Set([1, 2, 3, 4, 11, 12, 14, 15, 16, 17, 18, 21, 22, 23]); // 8 wchar 차지
const HWP_CTRL_TBL = 0x74626C20; // 'tbl ' 컨트롤 ID

function hwpDecodeParaText(data) {
  let out = "", i = 0;
  while (i + 1 < data.length) {
    const c = data.readUInt16LE(i);
    if (c >= 32) { out += String.fromCharCode(c); i += 2; }
    else if (HWP_EXT_CTRL.has(c)) { i += 16; }
    else if (c === 9) { out += "\t"; i += 2; }
    else if (c === 10 || c === 13) { out += "\n"; i += 2; }
    else { i += 2; }
  }
  return out;
}

function hwpExtractSection(buf) {
  let out = "", pos = 0;
  const openTables = []; // 열려 있는 표들의 CTRL_HEADER level
  let expectTable = -1;  // 'tbl ' 컨트롤을 만나 TABLE 레코드를 기다리는 level

  while (pos + 4 <= buf.length) {
    const header = buf.readUInt32LE(pos); pos += 4;
    const tagId = header & 0x3ff;
    const level = (header >> 10) & 0x3ff;
    let size = (header >> 20) & 0xfff;
    if (size === 0xfff) { if (pos + 4 > buf.length) break; size = buf.readUInt32LE(pos); pos += 4; }
    if (pos + size > buf.length) break;
    const data = buf.subarray(pos, pos + size);

    // 표보다 얕은 레벨의 레코드가 나오면 해당 표는 끝난 것
    while (openTables.length && level <= openTables[openTables.length - 1]) {
      out += "〔/표〕\n";
      openTables.pop();
    }
    if (expectTable >= 0 && level <= expectTable) expectTable = -1;

    if (tagId === 0x47 && size >= 4) { // HWPTAG_CTRL_HEADER
      if (data.readUInt32LE(0) === HWP_CTRL_TBL) expectTable = level;
    } else if (tagId === 0x4D && expectTable >= 0) { // HWPTAG_TABLE: attr(4) + rows(2) + cols(2)
      const rows = size >= 8 ? data.readUInt16LE(4) : 0;
      const cols = size >= 8 ? data.readUInt16LE(6) : 0;
      out += "〔표 " + rows + "×" + cols + "〕\n";
      openTables.push(expectTable);
      expectTable = -1;
    } else if (tagId === 0x43) { // HWPTAG_PARA_TEXT
      const text = hwpDecodeParaText(data);
      if (text) out += text + "\n";
    }
    pos += size;
  }
  while (openTables.length) { out += "〔/표〕\n"; openTables.pop(); }
  return out;
}

function extractHwpText(buffer) {
  if (!CFB) throw new Error("HWP parser is not installed");
  const zlib = require("zlib");
  const cfb = CFB.read(buffer, { type: "buffer" });

  const fh = CFB.find(cfb, "FileHeader");
  if (!fh) throw new Error("HWP 5.0 형식이 아닙니다");
  const flags = fh.content.length >= 40 ? Buffer.from(fh.content).readUInt32LE(36) : 0;
  const compressed = (flags & 1) === 1;

  const sections = cfb.FileIndex
    .map((fi, idx) => ({ name: cfb.FullPaths[idx], fi }))
    .filter(x => /BodyText\/Section\d+$/i.test(x.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!sections.length) throw new Error("본문(BodyText) 섹션이 없습니다");

  let total = "";
  for (const s of sections) {
    const raw = Buffer.from(s.fi.content);
    const body = compressed ? zlib.inflateRawSync(raw) : raw;
    total += hwpExtractSection(body);
  }
  return total;
}

async function extractHwpxText(buffer) {
  if (!JSZip) throw new Error("HWPX parser is not installed");
  const zip = await JSZip.loadAsync(buffer);
  const parts = Object.keys(zip.files)
    .filter((name) => /Contents\/section\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const xmlList = await Promise.all(parts.map((name) => zip.files[name].async("string")));
  return xmlList.map((xml) => xml
    // 표를 마커로 감싸 분석기가 본문과 분리할 수 있게 함
    .replace(/<hp:tbl\b([^>]*)>/g, (m, attrs) => {
      const r = (attrs.match(/rowCnt="(\d+)"/) || [])[1] || "?";
      const c = (attrs.match(/colCnt="(\d+)"/) || [])[1] || "?";
      return "\n〔표 " + r + "×" + c + "〕\n";
    })
    .replace(/<\/hp:tbl>/g, "\n〔/표〕\n")
    .replace(/<hp:br\s*\/>/g, "\n")
    .replace(/<\/hp:p>/g, "\n") // 문단 경계를 줄바꿈으로 보존 (서식 구조 분석용)
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
  ).join("\n");
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>|<\/div>|<\/li>|<\/h[1-6]>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function cleanExtractedText(text) {
  return String(text || "")
    .replace(/\r/g, "")
    // 이미지·도형 대체텍스트 상용구 제거 ("그림입니다. 원본 그림의 크기: 가로 …pixel", "사각형입니다.")
    .replace(/(그림|사각형|타원|도형|화살표|직사각형|둥근 사각형)입니다\.?/g, "")
    .replace(/원본 그림의 크기:[^\n]*/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

if (!gotSingleInstanceLock) {
  app.quit();
} else {
app.on("second-instance", () => showMainWindow());

app.whenReady().then(() => {
  createWindow();
  createTray();

  // 전역 단축키 등록
  globalShortcut.register("CommandOrControl+Shift+G", captureSelection);

  // 접기/펼치기 단축키
  globalShortcut.register("CommandOrControl+Shift+H", toggleCollapse);
});
}

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
  else showMainWindow();
});
