import { describe, expect, it } from 'vitest';
import { dbText } from '../src/text';

describe('dbText', () => {
  it('strips NUL characters Postgres text refuses, and nothing else', () => {
    expect(dbText('PE\u0000PE\u0000')).toBe('PEPE');
    expect(dbText('Ünïcode 🚀 ok')).toBe('Ünïcode 🚀 ok');
  });
});
