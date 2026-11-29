import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCodemods } from '../src/runner.js';

const CODEMODS_DIR = path.resolve(import.meta.dirname, '../codemods');

describe('Rails-style codemod runner', () => {
  it('previews changes in dry-run mode without modifying disk, then writes when write=true', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-runner-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'utils'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'utils/str.js'),
        'export function capitalize(s) { return s; }\n'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'utils/index.js'),
        "export { capitalize } from './str.js';\n"
      );

      const appFile = path.join(tmpDir, 'app.js');
      const originalApp = [
        "import { capitalize } from './utils';",
        'export const name = user && user.info && user.info.name;',
        'export const label = capitalize(name);',
        '',
      ].join('\n');
      fs.writeFileSync(appFile, originalApp);

      const config = {
        target: '.',
        rules: {
          'fix-barrel-imports': { enabled: true },
          'optional-chaining': { enabled: true },
        },
      };

      // 1. Dry-run: disk must stay untouched
      const drySummary = await runCodemods({
        config,
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: false,
        color: false,
      });

      assert.equal(drySummary.changedCount, 1);
      assert.deepEqual(drySummary.results[0].appliedRules, [
        'fix-barrel-imports',
        'optional-chaining',
      ]);
      assert.equal(fs.readFileSync(appFile, 'utf8'), originalApp);

      // 2. Disable `optional-chaining` in config and verify only `fix-barrel-imports` runs
      const barrelOnlySummary = await runCodemods({
        config: {
          target: '.',
          rules: {
            'fix-barrel-imports': { enabled: true },
            'optional-chaining': { enabled: false },
          },
        },
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: false,
        color: false,
      });

      assert.equal(barrelOnlySummary.changedCount, 1);
      assert.ok(barrelOnlySummary.results[0].after.includes('user && user.info && user.info.name'));
      assert.ok(barrelOnlySummary.results[0].after.includes("from './utils/str.js'"));

      // 3. Write mode: updates file on disk
      const writeSummary = await runCodemods({
        config,
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: true,
        color: false,
      });

      assert.equal(writeSummary.changedCount, 1);
      assert.equal(
        fs.readFileSync(appFile, 'utf8'),
        [
          "import { capitalize } from './utils/str.js';",
          'export const name = user?.info?.name;',
          'export const label = capitalize(name);',
          '',
        ].join('\n')
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
