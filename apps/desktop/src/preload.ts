// The Atlas window's preload (#506): its only door to this app's main process is Master's terminal (window.atlasTerminal).
// Sandboxed and context-isolated; the main process answers only the Atlas page's top frame (terminal.ts, fromAtlasPage).
import { contextBridge, ipcRenderer } from 'electron';
import { TERMINAL_CHANNELS as C, type TerminalBridge, type TerminalEvent } from '@atlas/shared/terminal';

const bridge: TerminalBridge = {
  open: (o) => ipcRenderer.invoke(C.open, o),
  restart: (o) => ipcRenderer.invoke(C.restart, o),
  write: (chatId, data) => ipcRenderer.send(C.write, chatId, data),
  resize: (chatId, cols, rows) => ipcRenderer.send(C.resize, chatId, cols, rows),
  ack: (chatId) => ipcRenderer.send(C.ack, chatId),
  close: (chatId) => ipcRenderer.send(C.close, chatId),
  on: (listener) => {
    const f = (_e: unknown, ev: TerminalEvent) => listener(ev);
    ipcRenderer.on(C.event, f);
    return () => void ipcRenderer.off(C.event, f);
  },
};
contextBridge.exposeInMainWorld('atlasTerminal', bridge);
