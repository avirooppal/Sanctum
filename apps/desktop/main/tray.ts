import fs from 'node:fs';
import { Menu, Tray, nativeImage } from 'electron';

export interface TrayCallbacks {
  readonly iconPath: string;
  readonly onShow: () => void;
  readonly onStopAll: () => void;
  readonly onQuit: () => void;
}

export class SanctumTray {
  private tray: Tray | null = null;
  private statusSummary = 'All bots idle';
  private readonly callbacks: TrayCallbacks;

  constructor(callbacks: TrayCallbacks) {
    this.callbacks = callbacks;
  }

  public init(): void {
    if (this.tray) return;
    let icon = nativeImage.createEmpty();
    if (fs.existsSync(this.callbacks.iconPath)) {
      icon = nativeImage.createFromPath(this.callbacks.iconPath).resize({ width: 16, height: 16 });
    }
    this.tray = new Tray(icon);
    this.tray.setToolTip('Sanctum Desktop');
    this.tray.on('click', () => this.callbacks.onShow());
    this.rebuildMenu();
  }

  public updateStatus(summary: string): void {
    this.statusSummary = summary;
    if (this.tray) {
      this.tray.setToolTip(`Sanctum Desktop — ${summary}`);
      this.rebuildMenu();
    }
  }

  public destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }

  private rebuildMenu(): void {
    if (!this.tray) return;
    const menu = Menu.buildFromTemplate([
      { label: 'Show Sanctum', click: () => this.callbacks.onShow() },
      { type: 'separator' },
      { label: this.statusSummary, enabled: false },
      { type: 'separator' },
      { label: 'Stop All (Ctrl+Alt+S)', click: () => this.callbacks.onStopAll() },
      { type: 'separator' },
      { label: 'Quit Sanctum', click: () => this.callbacks.onQuit() },
    ]);
    this.tray.setContextMenu(menu);
  }
}
