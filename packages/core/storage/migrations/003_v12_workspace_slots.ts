import type { Migration } from './001_initial_schema.js';

export const V12_WORKSPACE_SLOTS_MIGRATION: Migration = {
  id: '003',
  name: 'v12_workspace_slots',
  sql: `
-- 1. Active workspace slot persistence per bot (1..5)
ALTER TABLE bots
  ADD COLUMN active_workspace_slot INTEGER NOT NULL DEFAULT 1 CHECK (active_workspace_slot BETWEEN 1 AND 5);

-- 2. Optional workspace slot per thread (1..5 when open in workspace, NULL when in History)
ALTER TABLE threads
  ADD COLUMN workspace_slot INTEGER CHECK (workspace_slot BETWEEN 1 AND 5);

-- 3. Non-destructive migration of existing per-bot open threads:
-- Keep the 5 most recent open threads per bot in slots 1..5; move overflow (>5) & closed tabs to History.
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY primary_bot_id
      ORDER BY updated_at DESC, created_at DESC, tab_order ASC, id ASC
    ) AS rn
  FROM threads
  WHERE tab_open = 1 AND primary_bot_id IS NOT NULL
)
UPDATE threads
SET
  workspace_slot = CASE
    WHEN id IN (SELECT id FROM ranked WHERE rn <= 5)
      THEN (SELECT rn FROM ranked WHERE ranked.id = threads.id)
    ELSE NULL
  END,
  tab_open = CASE
    WHEN id IN (SELECT id FROM ranked WHERE rn <= 5) THEN 1
    ELSE 0
  END,
  tab_order = CASE
    WHEN id IN (SELECT id FROM ranked WHERE rn <= 5)
      THEN (SELECT rn - 1 FROM ranked WHERE ranked.id = threads.id)
    ELSE tab_order
  END,
  is_active_tab = CASE
    WHEN id IN (SELECT id FROM ranked WHERE rn <= 5) THEN is_active_tab
    ELSE 0
  END
WHERE primary_bot_id IS NOT NULL;

-- 4. Sync bots.active_workspace_slot to the active kept slot (or first kept slot, or 1 if none)
UPDATE bots
SET active_workspace_slot = COALESCE(
  (
    SELECT workspace_slot
    FROM threads
    WHERE primary_bot_id = bots.id AND workspace_slot IS NOT NULL
    ORDER BY is_active_tab DESC, workspace_slot ASC
    LIMIT 1
  ),
  1
);

-- 5. Sync threads.is_active_tab with bots.active_workspace_slot
UPDATE threads
SET is_active_tab = CASE
  WHEN workspace_slot IS NOT NULL
   AND workspace_slot = (SELECT active_workspace_slot FROM bots WHERE bots.id = threads.primary_bot_id)
  THEN 1
  ELSE 0
END
WHERE primary_bot_id IS NOT NULL;

-- 6. Enforce at most one thread per (primary_bot_id, workspace_slot) when slotted
CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_bot_slot
  ON threads(primary_bot_id, workspace_slot)
  WHERE workspace_slot IS NOT NULL AND primary_bot_id IS NOT NULL;
`,
};
