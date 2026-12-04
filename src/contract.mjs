import { createHash } from 'node:crypto';

export function requireThat(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
