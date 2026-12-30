import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, Copy } from 'lucide-react';
import { CURVES, SPRING_PRESS } from '../../lib/motion';
import { useToast } from './ToastProvider';

async function copyTextSafe(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fallback below
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }
}

export function CopyButton({
  value,
  label,
  copiedLabel,
  className = 'btn btn-sm',
  iconOnly = false,
  toastMessage,
}: {
  value: string;
  label: string;
  copiedLabel: string;
  className?: string;
  iconOnly?: boolean;
  toastMessage?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const toast = useToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyTextSafe(value);
    if (!ok || !mountedRef.current) return;
    setCopied(true);
    if (toastMessage) toast.success(toastMessage);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setCopied(false);
    }, 1800);
  };

  return (
    <motion.button
      type="button"
      className={className}
      data-copied={copied ? 'true' : undefined}
      onClick={handleCopy}
      title={copied ? copiedLabel : label}
      aria-label={copied ? copiedLabel : label}
      whileTap={{ scale: 0.97 }}
      transition={SPRING_PRESS}
    >
      <span className="stateful-icon-slot" style={{ width: 12, height: 12 }} aria-hidden="true">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={copied ? 'check' : 'copy'}
            className="stateful-icon-layer"
            initial={{ opacity: 0, scale: 0.55, rotate: copied ? -20 : 12 }}
            animate={{ opacity: 1, scale: 1, rotate: 0 }}
            exit={{ opacity: 0, scale: 0.55, rotate: copied ? 12 : -20 }}
            transition={{ duration: 0.14, ease: CURVES.snappy }}
          >
            {copied ? <Check size={12} color="var(--status-ok)" /> : <Copy size={12} />}
          </motion.span>
        </AnimatePresence>
      </span>
      {!iconOnly && <span>{copied ? copiedLabel : label}</span>}
    </motion.button>
  );
}
