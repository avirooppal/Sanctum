import { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface UiSelectOption {
  readonly value: string;
  readonly label: string;
}

interface UiSelectProps {
  readonly id?: string;
  readonly testId?: string;
  readonly ariaLabel?: string;
  readonly options: ReadonlyArray<UiSelectOption>;
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly disabled?: boolean;
  /** Visual variant matching the surrounding form control. */
  readonly className?: string;
}

/**
 * App-styled dropdown replacing native <select> (whose popup list is rendered
 * by the OS and ignores the Sanctum light/dark tokens). Role=listbox with
 * keyboard support: arrows move, Enter/Space selects, Escape closes.
 */
export function UiSelect({
  id,
  testId,
  ariaLabel,
  options,
  value,
  onChange,
  disabled = false,
  className = 'form-input',
}: UiSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuUp, setMenuUp] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedLabel = selectedIndex >= 0 ? options[selectedIndex]!.label : '';

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const openMenu = (focusSelected: boolean) => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const spaceBelow = window.innerHeight - rect.bottom;
      setMenuUp(spaceBelow < 280);
    }
    setActiveIndex(focusSelected && selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  };

  const commit = (index: number) => {
    const opt = options[index];
    if (opt) onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMenu(true);
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((i) => Math.min(options.length - 1, i + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((i) => Math.max(0, i - 1));
        break;
      case 'Home':
        e.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        e.preventDefault();
        setActiveIndex(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        commit(activeIndex);
        break;
      case 'Escape':
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        break;
      case 'Tab':
        setOpen(false);
        break;
      default:
        break;
    }
  };

  return (
    <div className="ui-select-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        data-testid={testId}
        className={`ui-select ${className}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          if (open) {
            setOpen(false);
          } else {
            openMenu(true);
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <span className="ui-select-label">{selectedLabel}</span>
        <ChevronDown
          size={15}
          strokeWidth={1.7}
          className={`ui-select-chevron ${open ? 'open' : ''}`}
        />
      </button>
      {open && !disabled && (
        <div
          className={`ui-select-menu ${menuUp ? 'up' : ''}`}
          role="listbox"
          aria-label={ariaLabel}
          data-testid={testId ? `${testId}-menu` : undefined}
        >
          {options.map((opt, i) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                data-value={opt.value}
                className={`ui-select-option ${i === activeIndex ? 'active' : ''} ${
                  selected ? 'selected' : ''
                }`}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => commit(i)}
              >
                <span className="ui-select-option-label">{opt.label}</span>
                {selected && <Check size={14} strokeWidth={2} className="ui-select-check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
