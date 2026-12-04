import type { Bot } from '@sanctum/contracts';
import logoUrl from '../assets/logo.jpg';
import catPlayingUrl from '../assets/avatars/cat-playing.webp';
import catSleepingUrl from '../assets/avatars/cat-sleeping.webp';
import goldenRetrieverUrl from '../assets/avatars/golden-retriever.webp';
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
};

interface BotAvatarProps {
  readonly bot: Pick<Bot, 'name' | 'avatar'>;
  readonly theme: ThemeMode;
  readonly size?: number;
}

/**
 * Renders the official Sanctum logo (`logo.jpg`) for the default "Sanctum" bot,
 * and cute bundled agent avatars (`cat-playing`, `cat-sleeping`, `golden-retriever`, `toad`)
 * framed cleanly with the bot's curated WCAG-AA accent color.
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
  const ringColor = getBotAccentHex(accent, theme);
  const avatarId = getBotAvatarId(bot);
  const avatarSrc = BOT_AVATAR_SRC[avatarId];

  return (
    <span
      className="bot-avatar bot-avatar-photo"
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        borderColor: ringColor,
      }}
      aria-hidden="true"
    >
      <img src={avatarSrc} alt={bot.name} />
    </span>
  );
}
