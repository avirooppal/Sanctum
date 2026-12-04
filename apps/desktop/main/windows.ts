import fs from 'node:fs';
import { BrowserWindow, nativeImage, screen } from 'electron';
import { isAllowedElectronUrl } from './egress-lock.js';

export interface WindowPaths {
  readonly preloadPath: string;
  readonly rendererHtmlPath: string;
  readonly devServerUrl?: string;
  readonly iconPath?: string;
}

function loadWindowIcon(iconPath?: string) {
  if (!iconPath || !fs.existsSync(iconPath)) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? undefined : img;
}

function attachNavigationGuards(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedElectronUrl(url)) {
      event.preventDefault();
    }
  });
}

export function createMainWindow(paths: WindowPaths): BrowserWindow {
  const icon = loadWindowIcon(paths.iconPath);
  const win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 820,
    minHeight: 580,
    title: 'Sanctum Desktop',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#FFFFFF',
      symbolColor: '#1D1D1F',
      height: 40,
    },
    backgroundColor: '#FFFFFF',
    autoHideMenuBar: true,
    ...(icon ? { icon } : {}),
    show: true,
    webPreferences: {
      preload: paths.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  });

  win.removeMenu();
  win.setMenuBarVisibility(false);
  attachNavigationGuards(win);

  if (paths.devServerUrl) {
    void win.loadURL(paths.devServerUrl);
  } else {
    void win.loadFile(paths.rendererHtmlPath);
  }

  return win;
}

export function createOverlayWindow(paths: WindowPaths): BrowserWindow {
  const display = screen.getPrimaryDisplay();
  const overlayWidth = 340;
  const overlayHeight = 44;
  const x = Math.round(display.workArea.x + (display.workArea.width - overlayWidth) / 2);
  const y = display.workArea.y + 12;

  const overlay = new BrowserWindow({
    width: overlayWidth,
    height: overlayHeight,
    x,
    y,
    frame: false,
    transparent: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#FFFFFF',
    title: 'Sanctum Status',
    webPreferences: {
      preload: paths.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  });

  attachNavigationGuards(overlay);

  if (paths.devServerUrl) {
    const url = new URL(paths.devServerUrl);
    url.searchParams.set('view', 'overlay');
    void overlay.loadURL(url.toString());
  } else {
    void overlay.loadFile(paths.rendererHtmlPath, { query: { view: 'overlay' } });
  }

  return overlay;
}
