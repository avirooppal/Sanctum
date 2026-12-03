import type { Bot } from '@sanctum/contracts';
import logoUrl from '../assets/logo.jpg';
import { getBotAccent, getBotAccentHex, type ThemeMode } from '../types.js';

interface BotAvatarProps {
  readonly bot: Pick<Bot, 'name' | 'avatar'>;
  readonly theme: ThemeMode;
  readonly size?: number;
}

/**
 * Renders the official Sanctum logo (`logo.jpg`) for the default "Sanctum" bot,
 * and original minimal geometric SVG emblems (rounded square, circle, hexagon, diamond)
 * with 2 crisp eyes in the bot's curated WCAG-AA accent color for all other bots.
 */
export function BotAvatar({ bot, theme, size = 32 }: BotAvatarProps) {
  const isSanctum = bot.name.trim().toLowerCase() === 'sanctum';
  const radius = size >= 40 ? 12 : 9;

  if (isSanctum) {
    return (
      <span
        className="bot-avatar bot-avatar-logo"
        style={{ width: size, height: size, borderRadius: radius }}
        aria-hidden="true"
      >
        <img src={logoUrl} alt="Sanctum" />
      </span>
    );
  }

  const accent = getBotAccent(bot);
  const fill = getBotAccentHex(accent, theme);
  let shapeSeed = 0;
  for (let i = 0; i < bot.name.length; i += 1) {
    shapeSeed += bot.name.charCodeAt(i);
  }
  const variant = shapeSeed % 4;

  return (
    <span
      className="bot-avatar"
      style={{ width: size, height: size, borderRadius: radius }}
      aria-hidden="true"
    >
      <svg width={size} height={size} viewBox="0 0 32 32" fill="none">
        {variant === 0 && <rect x="3" y="3" width="26" height="26" rx="8" fill={fill} />}
        {variant === 1 && <circle cx="16" cy="16" r="13" fill={fill} />}
        {variant === 2 && (
          <polygon points="16,2 28,9 28,23 16,30 4,23 4,9" fill={fill} />
        )}
        {variant === 3 && (
          <rect
            x="6.5"
            y="6.5"
            width="19"
            height="19"
            rx="5"
            transform="rotate(45 16 16)"
            fill={fill}
          />
        )}
        <circle cx="12.2" cy="15.2" r="2.1" fill="#FFFFFF" />
        <circle cx="19.8" cy="15.2" r="2.1" fill="#FFFFFF" />
      </svg>
    </span>
  );
}
