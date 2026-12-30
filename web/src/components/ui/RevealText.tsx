import React, { useMemo } from 'react';
import { motion } from 'motion/react';
import { CURVES, prefersReducedMotion } from '../../lib/motion';

function splitPreserveText(text: string): string[] {
  if (!text) return [];
  const hasSpaces = /\s/.test(text);
  const parts = hasSpaces ? text.split(/(\s+)/).filter((part) => part.length > 0) : Array.from(text);
  const nonSpaceCount = parts.filter((p) => !/^\s+$/.test(p)).length;
  if (nonSpaceCount > 12) {
    return [text];
  }
  return parts;
}

export function RevealText({
  text,
  as = 'h1',
  className,
  style,
}: {
  text: string;
  as?: 'h1' | 'h2' | 'p' | 'span';
  className?: string;
  style?: React.CSSProperties;
}) {
  const reduceMotion = prefersReducedMotion();
  const segments = useMemo(() => splitPreserveText(text), [text]);
  const Tag = as;

  if (reduceMotion || segments.length === 0) {
    return (
      <Tag className={className} style={style}>
        {text}
      </Tag>
    );
  }

  const nonSpaceTotal = Math.max(1, segments.filter((s) => !/^\s+$/.test(s)).length);
  const stagger = Math.min(0.028, 0.14 / Math.max(1, nonSpaceTotal - 1));
  let animatedIdx = 0;

  return (
    <Tag className={className} style={style}>
      {segments.map((segment, idx) => {
        if (/^\s+$/.test(segment)) {
          return <React.Fragment key={`ws-${idx}`}>{segment}</React.Fragment>;
        }
        const delay = animatedIdx * stagger;
        animatedIdx += 1;
        return (
          <motion.span
            key={`${text}-${idx}`}
            initial={{ opacity: 0, y: 5, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            transition={{ duration: 0.24, delay, ease: CURVES.outQuart }}
            style={{ display: 'inline-block' }}
          >
            {segment}
          </motion.span>
        );
      })}
    </Tag>
  );
}
