import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const entry = new URL('../src/server.ts', import.meta.url).pathname;

describe('server command line', () => {
  it.each(['abc', '70000', '-1', '3.5'])(
    'rejects --port %s before opening the database',
    (port) => {
      const run = spawnSync(process.execPath, ['--import', 'tsx', entry, '--port', port], {
        encoding: 'utf8',
        timeout: 20_000,
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain(`invalid --port value: ${port}`);
    },
  );
});
