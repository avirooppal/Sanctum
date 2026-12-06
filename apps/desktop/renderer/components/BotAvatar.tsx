import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot } from '@sanctum/contracts';
import catPlayingUrl from '../assets/avatars/cat-playing.webp';
import catSleepingUrl from '../assets/avatars/cat-sleeping.webp';
import goldenRetrieverUrl from '../assets/avatars/golden-retriever.webp';
import koalaUrl from '../assets/avatars/koala.webp';
import toadUrl from '../assets/avatars/toad.webp';
import {
  getBotAccent,
  getBotAccentHex,
  getBotAvatarId,
  type BotAvatarId,
  type ThemeMode,
} from '../types.js';

export const BOT_AVATAR_SRC: Readonly<Record<BotAvatarId, string>> = {
  'cat-playing': catPlayingUrl,
  'cat-sleeping': catSleepingUrl,
  'golden-retriever': goldenRetrieverUrl,
  toad: toadUrl,
  koala: koalaUrl,
};

function getInitialReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface AnimatedAvatarProps {
  readonly src: string;
  readonly alt: string;
  readonly size?: number;
  readonly borderRadius?: number;
  readonly borderColor?: string;
  readonly className?: string;
  readonly avatarId?: string;
  readonly testId?: string;
}

/**
 * Renders an animated `.webp` avatar that:
 * - plays smoothly while visible in the viewport and window is active
 * - pauses automatically onto a `<canvas>` frame when off-screen or window-hidden (`data-paused="true"`)
 * - renders a static still frame on `<canvas>` when `prefers-reduced-motion: reduce` is active (`data-reduced-motion="true"`)
 */
export function AnimatedAvatar({
  src,
  alt,
  size = 32,
  borderRadius = 9,
  borderColor,
  className = 'bot-avatar bot-avatar-photo',
  avatarId,
  testId,
}: AnimatedAvatarProps) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [isInViewport, setIsInViewport] = useState(true);
  const [isDocHidden, setIsDocHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(getInitialReducedMotion);
  const [canvasActive, setCanvasActive] = useState(false);

  const paused = !isInViewport || isDocHidden;
  const shouldFreeze = paused || prefersReducedMotion;

  const drawFrameToCanvas = useCallback((): boolean => {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas || !img.complete || img.naturalWidth === 0) {
      return false;
    }
    const dpr = typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
    const targetPx = Math.max(1, Math.round(size * dpr));
    if (canvas.width !== targetPx || canvas.height !== targetPx) {
      canvas.width = targetPx;
      canvas.height = targetPx;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return true;
  }, [size]);

  // Reset frozen snapshot whenever avatar source changes
  useEffect(() => {
    setCanvasActive(false);
  }, [src]);

  // Observe viewport visibility so off-screen animated avatars pause
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) {
          setIsInViewport(entry.isIntersecting);
        }
      },
      { threshold: 0.01 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Pause when window/tab is hidden
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      setIsDocHidden(document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  // Track prefers-reduced-motion dynamically
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(media.matches);
    const onChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);

  // Freeze onto <canvas> when paused or reduced motion is enabled; resume <img> otherwise
  useLayoutEffect(() => {
    if (!shouldFreeze) {
      setCanvasActive(false);
      return;
    }
    if (drawFrameToCanvas()) {
      setCanvasActive(true);
    }
  }, [shouldFreeze, src, drawFrameToCanvas]);

  const handleImgLoad = () => {
    if (shouldFreeze && drawFrameToCanvas()) {
      setCanvasActive(true);
    }
  };

  return (
    <span
      ref={containerRef}
      className={className}
      data-testid={testId}
      data-avatar-id={avatarId}
      data-paused={paused ? 'true' : 'false'}
      data-reduced-motion={prefersReducedMotion ? 'true' : 'false'}
      style={{
        width: size,
        height: size,
        borderRadius,
        ...(borderColor ? { borderColor } : {}),
      }}
      aria-hidden="true"
    >
      <canvas
        ref={canvasRef}
        className={`bot-avatar-canvas ${canvasActive ? 'active' : ''}`.trim()}
      />
      {!canvasActive && (
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          className={shouldFreeze ? 'bot-avatar-preloading' : undefined}
          onLoad={handleImgLoad}
        />
      )}
    </span>
  );
}

interface BotAvatarProps {
  readonly bot: Pick<Bot, 'name' | 'avatar'>;
  readonly theme: ThemeMode;
  readonly size?: number;
}

/**
 * Renders animated agent avatars (`cat-playing`, `cat-sleeping`, `golden-retriever`, `toad`, `koala`)
 * framed cleanly with the bot's curated WCAG-AA accent color.
 */
export function BotAvatar({ bot, theme, size = 32 }: BotAvatarProps) {
  const radius = size >= 40 ? 12 : 9;
  const accent = getBotAccent(bot);
  const ringColor = getBotAccentHex(accent, theme);
  const avatarId = getBotAvatarId(bot);
  const avatarSrc = BOT_AVATAR_SRC[avatarId];

  return (
    <AnimatedAvatar
      src={avatarSrc}
      alt={bot.name}
      size={size}
      borderRadius={radius}
      borderColor={ringColor}
      avatarId={avatarId}
    />
  );
}
