import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initConfigCommand } from '../src/init.js';
import { loadConfig, runCodemods } from '../src/runner.js';
import { isCodemodCompatible } from '../src/profiles.js';

const CODEMODS_DIR = path.resolve(import.meta.dirname, '../codemods');

describe('codemod init & flavor/framework profiles', () => {
  it('auto-detects CommonJS vs ESM projects and writes codemods.config.js in project root', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-init-cjs-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src'));
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ name: 'sample-app', version: '1.0.0' })
      );

      const res = await initConfigCommand({
        projectRoot: tmpDir,
        codemodsDir: CODEMODS_DIR,
        yes: true,
      });

      assert.equal(res.created, true);
      assert.equal(res.target, './src');
      assert.equal(res.flavor, 'vanilla');
      assert.equal(res.framework, 'none');

      const raw = fs.readFileSync(res.configPath, 'utf8');
      assert.ok(raw.includes('module.exports = {'));

      const loaded = await loadConfig(res.configPath);
      assert.equal(loaded.flavor, 'vanilla');
      assert.equal(loaded.framework, 'none');
      assert.equal(loaded.rules['optional-chaining'].enabled, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-detects TypeScript + React projects and refactors .ts / .tsx files cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-init-ts-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src/components'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'react-ts-app',
          type: 'module',
          dependencies: { react: '^19.0.0' },
          devDependencies: { typescript: '^5.0.0' },
        })
      );
      fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), '{}');

      // Barrel + TSX component + TS generic helper
      fs.writeFileSync(
        path.join(tmpDir, 'src/components/Badge.tsx'),
        'export function Badge({ label }: { label: string }) { return <span>{label}</span>; }\n'
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src/components/index.ts'),
        "export { Badge } from './Badge';\nexport const identity = <T>(x: T): T => x;\n"
      );
      const pagePath = path.join(tmpDir, 'src/App.tsx');
      fs.writeFileSync(
        pagePath,
        [
          "import { Badge } from './components';",
          'export const wrap = <T,>(x: T): T => x;',
          'export function App(props: { user?: { profile?: { title?: string } } }) {',
          '  const title = props.user && props.user.profile && props.user.profile.title;',
          '  return <Badge label={title ?? "Guest"} />;',
          '}',
          '',
        ].join('\n')
      );

      const initRes = await initConfigCommand({
        projectRoot: tmpDir,
        codemodsDir: CODEMODS_DIR,
        yes: true,
      });

      assert.equal(initRes.flavor, 'typescript');
      assert.equal(initRes.framework, 'react');

      const config = await loadConfig(initRes.configPath);
      assert.equal(config.rules['fix-barrel-imports'].includeExtension, false);

      const summary = await runCodemods({
        config,
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: true,
        color: false,
      });

      assert.equal(summary.changedCount, 1);
      const updated = fs.readFileSync(pagePath, 'utf8');
      assert.ok(updated.includes("import { Badge } from './components/Badge';"));
      assert.ok(updated.includes('const title = props.user?.profile?.title;'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('skips codemods whose flavor or framework metadata does not match the project profile', async () => {
    const reactOnlyRule = {
      name: 'react-hooks-rule',
      flavors: ['*'],
      frameworks: ['react'],
    };
    assert.equal(
      isCodemodCompatible(reactOnlyRule, { flavor: 'vanilla', framework: 'none' }).compatible,
      false
    );
    assert.equal(
      isCodemodCompatible(reactOnlyRule, { flavor: 'vanilla', framework: 'react' }).compatible,
      true
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemod-cjs-skip-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'index.js'), 'const v = a && a.b && a.b.c;\n');
      const summary = await runCodemods({
        config: {
          target: '.',
          flavor: 'commonjs',
          framework: 'node',
          rules: {
            'fix-barrel-imports': { enabled: true },
            'optional-chaining': { enabled: true },
          },
        },
        configDir: tmpDir,
        codemodsDir: CODEMODS_DIR,
        write: false,
        color: false,
      });

      assert.deepEqual(summary.activeRules, ['optional-chaining']);
      assert.equal(summary.skippedRules.length, 1);
      assert.equal(summary.skippedRules[0].name, 'fix-barrel-imports');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
