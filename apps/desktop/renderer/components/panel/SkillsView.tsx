import { useState } from 'react';
import type { BotSkill } from '@sanctum/contracts';
import { PanelSwitch } from './PanelSwitch.js';

interface SkillsViewProps {
  readonly skills: ReadonlyArray<BotSkill>;
  readonly onToggleSkill: (skillId: string, enabled: boolean) => Promise<void>;
}

const BUILTIN_SKILLS: ReadonlyArray<{
  readonly id: string;
  readonly title: string;
  readonly desc: string;
}> = [
  {
    id: 'rag_vault',
    title: 'RAG Document Vault',
    desc: 'Search and cite your local documents privately.',
  },
  {
    id: 'ocr',
    title: 'Offline OCR',
    desc: 'Read text from images and scanned PDFs locally.',
  },
  {
    id: 'stt',
    title: 'Speech-to-Text',
    desc: 'Transcribe voice notes and audio recordings offline.',
  },
  {
    id: 'plan_mode',
    title: 'Plan Mode',
    desc: 'Draft a clear step-by-step plan before complex tasks.',
  },
];

export function SkillsView({ skills, onToggleSkill }: SkillsViewProps) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isEnabled = (id: string): boolean => {
    const match = skills.find((s) => s.skillId === id);
    return match ? match.enabled : false;
  };

  const handleToggle = async (skillId: string, next: boolean) => {
    setBusyId(skillId);
    setError(null);
    try {
      await onToggleSkill(skillId, next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update skill.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="panel-stack" data-testid="panel-skills">
      <div className="panel-section-label">Local capabilities</div>
      <div className="panel-card">
        {BUILTIN_SKILLS.map((skill) => {
          const enabled = isEnabled(skill.id);
          return (
            <div key={skill.id} className="panel-row">
              <div>
                <div className="row-title">{skill.title}</div>
                <div className="row-sub">{skill.desc}</div>
              </div>
              <PanelSwitch
                checked={enabled}
                ariaLabel={`Toggle ${skill.title}`}
                testId={`skill-toggle-${skill.id}`}
                disabled={busyId === skill.id}
                onChange={(next) => void handleToggle(skill.id, next)}
              />
            </div>
          );
        })}
      </div>

      {error && (
        <div className="panel-error-inline" role="alert">
          {error}
        </div>
      )}

      <div className="panel-hint">
        All built-in skills run locally on your machine with zero cloud calls.
      </div>
    </div>
  );
}
