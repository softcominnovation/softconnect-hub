import type { Logger } from '@nestjs/common';

type Level = 'log' | 'warn' | 'error';
type Value = string | number | boolean | null | undefined;

// Only pass selected diagnostic fields. A JSON line triggers Portainer's JSON formatter.
export function writeConsoleEvent(
  logger: Logger,
  level: Level,
  fields: Record<string, Value>,
) {
  try {
    const parts = [`level=${level === 'log' ? 'INFO' : level.toUpperCase()}`];
    for (const [key, value] of Object.entries(fields)) {
      if (value == null || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key)) continue;
      if (typeof value === 'string') {
        if (!/^[\p{L}\d ._:/-]{1,253}$/u.test(value)) continue;
        parts.push(`${key}=${value.includes(' ') ? `"${value}"` : value}`);
      } else if (typeof value === 'boolean' || Number.isFinite(value)) {
        parts.push(`${key}=${value}`);
      }
    }
    logger[level](parts.join(' '));
  } catch {
    // A console failure must never change the HTTP result.
  }
}
