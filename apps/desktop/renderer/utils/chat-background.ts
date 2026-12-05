import type { CSSProperties } from 'react';
import type { ChatBackground } from '@sanctum/contracts';
import type { ThemeMode } from '../types.js';

export const DEFAULT_CHAT_BACKGROUND: ChatBackground = {
  kind: 'none',
  presetId: null,
  imageFilename: null,
  dim: 0,
};

export interface BackgroundPresetDef {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly svgLight: string;
  readonly svgDark: string;
  readonly tileSize: string;
}

function encodeSvgDataUri(svg: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(svg.trim())}")`;
}

export const BACKGROUND_PRESETS: ReadonlyArray<BackgroundPresetDef> = [
  {
    id: 'dots',
    label: 'Subtle Dots',
    description: 'Calm monochrome dot matrix',
    tileSize: '18px 18px',
    svgLight: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="1.1" fill="#1D1D1F" fill-opacity="0.11"/></svg>`,
    svgDark: `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="1.1" fill="#F2F2F5" fill-opacity="0.11"/></svg>`,
  },
  {
    id: 'grid',
    label: 'Soft Grid',
    description: 'Quiet architectural graph lines',
    tileSize: '28px 28px',
    svgLight: `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M 28 0 L 0 0 0 28" fill="none" stroke="#1D1D1F" stroke-opacity="0.065" stroke-width="1"/></svg>`,
    svgDark: `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><path d="M 28 0 L 0 0 0 28" fill="none" stroke="#F2F2F5" stroke-opacity="0.075" stroke-width="1"/></svg>`,
  },
  {
    id: 'grain',
    label: 'Paper Grain',
    description: 'Fine crosshatch texture',
    tileSize: '20px 20px',
    svgLight: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M0 20L20 0M-5 5L5 -5M15 25L25 15" stroke="#1D1D1F" stroke-opacity="0.055" stroke-width="1"/></svg>`,
    svgDark: `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M0 20L20 0M-5 5L5 -5M15 25L25 15" stroke="#F2F2F5" stroke-opacity="0.065" stroke-width="1"/></svg>`,
  },
  {
    id: 'waves',
    label: 'Minimal Waves',
    description: 'Gentle repeating wave lines',
    tileSize: '48px 24px',
    svgLight: `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24" viewBox="0 0 48 24"><path d="M0 12 Q12 4 24 12 T48 12" fill="none" stroke="#1D1D1F" stroke-opacity="0.075" stroke-width="1.2"/></svg>`,
    svgDark: `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24" viewBox="0 0 48 24"><path d="M0 12 Q12 4 24 12 T48 12" fill="none" stroke="#F2F2F5" stroke-opacity="0.085" stroke-width="1.2"/></svg>`,
  },
];

export function parseBotBackground(backgroundJson?: string | null): ChatBackground | null {
  if (!backgroundJson) return null;
  try {
    const parsed = JSON.parse(backgroundJson) as Partial<ChatBackground>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.kind !== 'none' && parsed.kind !== 'preset' && parsed.kind !== 'image') {
      return null;
    }
    const dim =
      typeof parsed.dim === 'number' && Number.isFinite(parsed.dim)
        ? Math.min(80, Math.max(0, parsed.dim))
        : 0;
    return {
      kind: parsed.kind,
      presetId: typeof parsed.presetId === 'string' ? parsed.presetId : null,
      imageFilename: typeof parsed.imageFilename === 'string' ? parsed.imageFilename : null,
      dim,
    };
  } catch {
    return null;
  }
}

export function getBackgroundLayerStyle(
  bg: ChatBackground,
  theme: ThemeMode,
  resolvedImageUrl?: string | null,
): CSSProperties {
  if (bg.kind === 'preset' && bg.presetId) {
    const preset = BACKGROUND_PRESETS.find((p) => p.id === bg.presetId);
    if (preset) {
      return {
        backgroundImage: encodeSvgDataUri(theme === 'dark' ? preset.svgDark : preset.svgLight),
        backgroundRepeat: 'repeat',
        backgroundSize: preset.tileSize,
      };
    }
  }
  if (bg.kind === 'image' && resolvedImageUrl) {
    return {
      backgroundImage: `url("${resolvedImageUrl}")`,
      backgroundRepeat: 'no-repeat',
      backgroundSize: 'cover',
      backgroundPosition: 'center center',
    };
  }
  return {};
}

export function getBackgroundScrimStyle(bg: ChatBackground, theme: ThemeMode): CSSProperties {
  if (bg.kind === 'none') return {};
  const clamped = Math.min(80, Math.max(0, bg.dim ?? 0));
  const opacity = Number((clamped / 100).toFixed(2));
  const rgb = theme === 'dark' ? '28, 28, 30' : '255, 255, 255';
  return {
    backgroundColor: `rgba(${rgb}, ${opacity})`,
  };
}

export function describeBackground(bg: ChatBackground | null): string {
  if (!bg) return 'Using global default';
  if (bg.kind === 'none') return 'Plain canvas';
  if (bg.kind === 'preset') {
    const preset = BACKGROUND_PRESETS.find((p) => p.id === bg.presetId);
    return preset ? preset.label : 'Preset pattern';
  }
  return 'Custom image';
}
