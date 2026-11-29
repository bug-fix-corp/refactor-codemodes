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

  it('isolates failed files without aborting valid files and writes codemod-errors.log', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-errlog-'));
    try {
      const brokenFile = path.join(tmpDir, 'broken.js');
      const validFile = path.join(tmpDir, 'valid.js');
      const brokenSrc = 'const x = a && && ???;\n';
      fs.writeFileSync(brokenFile, brokenSrc);
      fs.writeFileSync(validFile, 'export const v = a && a.b && a.b.c;\n');

      const summary = await runCodemods({
        config: {
          target: '.',
          rules: {
            'optional-chaining': { enabled: true },
          },
        },
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        errorLog: 'codemod-errors.log',
        write: true,
        color: false,
      });

      // Valid file succeeded, broken file stayed untouched
      assert.equal(summary.changedCount, 1);
      assert.equal(fs.readFileSync(validFile, 'utf8'), 'export const v = a?.b?.c;\n');
      assert.equal(fs.readFileSync(brokenFile, 'utf8'), brokenSrc);

      // Error captured and persisted to codemod-errors.log
      assert.equal(summary.errors.length, 1);
      assert.equal(summary.errors[0].rule, 'optional-chaining');
      assert.equal(summary.errors[0].relativePath, 'broken.js');
      assert.ok(summary.errorLogPath && fs.existsSync(summary.errorLogPath));

      const logContent = fs.readFileSync(summary.errorLogPath, 'utf8');
      assert.ok(logContent.includes('Rule: optional-chaining (transform)'));
      assert.ok(logContent.includes('File: broken.js'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
