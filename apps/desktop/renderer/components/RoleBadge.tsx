import { Code2, Mail, MessageSquare, Search } from 'lucide-react';
import type { RoleId } from '@sanctum/contracts';

const ROLE_LABELS: Record<Exclude<RoleId, 'custom'>, string> = {
  researcher: 'Researcher',
  inbox_helper: 'Inbox',
  coding_buddy: 'Coding',
  assistant: 'Assistant',
};

export function formatRoleLabel(roleId?: RoleId | null): string {
  if (!roleId || roleId === 'custom') return 'Custom';
  return ROLE_LABELS[roleId];
}

export function RoleBadge({ roleId }: { readonly roleId?: RoleId | null }) {
  if (!roleId || roleId === 'custom') return null;
  const Icon =
    roleId === 'researcher'
      ? Search
      : roleId === 'inbox_helper'
        ? Mail
        : roleId === 'coding_buddy'
          ? Code2
          : MessageSquare;
  return (
    <span className="role-badge" data-testid={`role-badge-${roleId}`} title={`Role: ${ROLE_LABELS[roleId]}`}>
      <Icon size={11} strokeWidth={1.8} aria-hidden="true" />
      <span>{ROLE_LABELS[roleId]}</span>
    </span>
  );
}
