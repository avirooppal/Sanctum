interface PanelSwitchProps {
  readonly checked: boolean;
  readonly onChange: (next: boolean) => void;
  readonly ariaLabel: string;
  readonly disabled?: boolean;
  readonly testId?: string;
}

export function PanelSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  testId,
}: PanelSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      data-testid={testId}
      className={`panel-switch ${checked ? 'on' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
    />
  );
}
