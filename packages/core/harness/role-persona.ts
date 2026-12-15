import { composeRolePersona, type Bot } from '@sanctum/contracts';

/** System-prompt head for a bot: role persona (if any) layered above the user's own instructions. */
export function composeBotPersona(
  bot: Pick<Bot, 'roleId' | 'roleSettings' | 'instructions'>,
): string {
  const persona = composeRolePersona(bot.roleId ?? 'custom', bot.roleSettings);
  const own = bot.instructions?.trim() ?? '';
  if (!persona) return bot.instructions;
  return own ? `${persona}\n\nUser instructions:\n${own}` : persona;
}
