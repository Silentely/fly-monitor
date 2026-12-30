import React, { useId, useState } from 'react';
import { motion } from 'motion/react';
import { SPRING_SWITCH } from '../../lib/motion';

export interface SpringSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: React.ReactNode;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
  id?: string;
}

export function SpringSwitch({
  checked,
  onChange,
  label,
  ariaLabel,
  title,
  disabled = false,
  size = 'md',
  id,
}: SpringSwitchProps) {
  const autoId = useId();
  const controlId = id ?? autoId;
  const labelId = `${controlId}-label`;
  const [pressed, setPressed] = useState(false);

  const baseWidth = size === 'sm' ? 10 : 12;
  const pressedWidth = size === 'sm' ? 13 : 16;

  const toggle = () => {
    if (disabled) return;
    onChange(!checked);
  };

  const switchEl = (
    <button
      id={controlId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={label && !ariaLabel ? labelId : undefined}
      title={title}
      disabled={disabled}
      className={`spring-switch ${size === 'sm' ? 'sm' : ''} ${checked ? 'checked' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        toggle();
      }}
      onPointerDown={() => {
        if (!disabled) setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !disabled) {
          setPressed(true);
        }
      }}
      onKeyUp={() => setPressed(false)}
      onBlur={() => setPressed(false)}
    >
      <motion.span
        layout
        className="spring-switch-thumb"
        initial={false}
        animate={{ width: pressed ? pressedWidth : baseWidth }}
        transition={SPRING_SWITCH}
        aria-hidden="true"
      />
    </button>
  );

  if (!label) return switchEl;

  return (
    <span
      className={`spring-switch-wrap ${disabled ? 'disabled' : ''}`}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button') === null) {
          toggle();
        }
      }}
    >
      {switchEl}
      <span id={labelId} className="spring-switch-label">
        {label}
      </span>
    </span>
  );
}
