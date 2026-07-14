/**
 * 글핏 — Preload Script
 * renderer ↔ main 프로세스 간 안전한 브릿지
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("geulfit", {
  // 패널 접기/펼치기
  toggleCollapse: () => ipcRenderer.send("toggle-collapse"),

  // 선택 텍스트 캡처 트리거
  captureSelection: () => ipcRenderer.send("capture-selection"),

  // 윈도우 드래그
  dragWindow: (deltaX, deltaY) => ipcRenderer.send("drag-window", { deltaX, deltaY }),

  // 윈도우 높이 리사이즈 (하단 핸들 드래그)
  resizeWindow: (deltaY) => ipcRenderer.send("resize-window", deltaY),

  // 클립보드
  writeClipboard: (text) => ipcRenderer.invoke("write-clipboard", text),
  readClipboard: () => ipcRenderer.invoke("read-clipboard"),
  pasteToTarget: (text) => ipcRenderer.invoke("paste-to-target", text),
  selectLearningFiles: () => ipcRenderer.invoke("select-learning-files"),
  readLearningSources: (sources) => ipcRenderer.invoke("read-learning-sources", sources),
  loadStore: () => ipcRenderer.invoke("load-store"),
  saveStore: (data) => ipcRenderer.invoke("save-store", data),

  // 이벤트 수신
  onCapturedText: (callback) => {
    ipcRenderer.on("captured-text", (e, text) => callback(text));
  },
  onCollapseState: (callback) => {
    ipcRenderer.on("collapse-state", (e, collapsed) => callback(collapsed));
  }
});
