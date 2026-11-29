import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as astToolkit from '../src/ast.js';
import fixBarrelImports from '../codemods/fix-barrel-imports.js';

function createVirtualProject(filesObj) {
  const filesMap = new Map();
  for (const [relPath, content] of Object.entries(filesObj)) {
    filesMap.set(path.resolve('/proj', relPath), content);
  }

  return {
    rootDir: '/proj',
    allFiles: Array.from(filesMap.keys()),
    cache: new Map(),
    fileExists(absPath) {
      return filesMap.has(path.resolve(absPath));
    },
    readFile(absPath) {
      return filesMap.get(path.resolve(absPath)) ?? null;
    },
  };
}

function runOnFile(filesObj, targetRelPath, options = {}) {
  const project = createVirtualProject(filesObj);
  const absTarget = path.resolve('/proj', targetRelPath);
  return fixBarrelImports.transform({
    filePath: absTarget,
    source: project.readFile(absTarget),
    options,
    api: astToolkit,
    project,
  });
}

describe('fix-barrel-imports codemod', () => {
  it('recursively resolves nested barrel exports (export *, named, and default-as-named)', () => {
    const files = {
      'src/ui/buttons/PrimaryButton.js': 'export default function PrimaryButton() {}',
      'src/ui/buttons/SecondaryButton.js': 'export function SecondaryButton() {}',
      'src/ui/buttons/index.js': `
        export { default as PrimaryButton } from './PrimaryButton.js';
        export { SecondaryButton as AltButton } from './SecondaryButton.js';
      `,
      'src/ui/Modal.js': 'export const Modal = {};',
      'src/ui/index.js': `
        export * from './buttons/index.js';
        export { Modal } from './Modal.js';
      `,
      'src/app.js': `import { PrimaryButton, AltButton as Secondary, Modal } from './ui';\n`,
    };

    const output = runOnFile(files, 'src/app.js');
    assert.equal(
      output,
      [
        "import PrimaryButton from './ui/buttons/PrimaryButton.js';",
        "import { SecondaryButton as Secondary } from './ui/buttons/SecondaryButton.js';",
        "import { Modal } from './ui/Modal.js';",
        '',
      ].join('\n')
    );
  });

  it('supports import-then-export barrel pattern (`import X from ...; export { X }`)', () => {
    const files = {
      'src/lib/logger.js': 'export default function log() {}',
      'src/lib/index.js': `
        import log from './logger.js';
        export { log as logger };
      `,
      'src/main.js': `import { logger } from './lib/index.js';\n`,
    };

    const output = runOnFile(files, 'src/main.js');
    assert.equal(output, "import logger from './lib/logger.js';\n");
  });

  it('keeps local exports declared directly inside a mixed barrel while splitting re-exports', () => {
    const files = {
      'src/pkg/helper.js': 'export function helper() {}',
      'src/pkg/index.js': `
        export const VERSION = '2.0.0';
        export { helper } from './helper.js';
      `,
      'src/consumer.js': `import { VERSION, helper } from './pkg/index.js';\n`,
    };

    const output = runOnFile(files, 'src/consumer.js');
    assert.equal(
      output,
      [
        "import { VERSION } from './pkg/index.js';",
        "import { helper } from './pkg/helper.js';",
        '',
      ].join('\n')
    );
  });

  it('merges specifiers cleanly when consumer already imports from the resolved module', () => {
    const files = {
      'src/utils/math.js': 'export function add() {}\nexport function sub() {}',
      'src/utils/index.js': "export * from './math.js';",
      'src/calc.js': [
        "import { add } from './utils/math.js';",
        "import { sub } from './utils/index.js';",
        '',
      ].join('\n'),
    };

    const output = runOnFile(files, 'src/calc.js');
    assert.equal(output, "import { add, sub } from './utils/math.js';\n");
  });

  it('does not bypass modules with top-level side effects unless ignoreSideEffects is true', () => {
    const files = {
      'src/sdk/client.js': 'export function createClient() {}',
      'src/sdk/index.js': `
        registerGlobalTelemetry();
        export { createClient } from './client.js';
      `,
      'src/entry.js': "import { createClient } from './sdk/index.js';\n",
    };

    assert.equal(runOnFile(files, 'src/entry.js'), "import { createClient } from './sdk/index.js';\n");
    assert.equal(
      runOnFile(files, 'src/entry.js', { ignoreSideEffects: true }),
      "import { createClient } from './sdk/client.js';\n"
    );
  });

  it('handles circular `export *` barrels without infinite recursion', () => {
    const files = {
      'src/a/real.js': 'export const realValue = 42;',
      'src/a/index.js': "export * from '../b/index.js';\nexport * from './real.js';",
      'src/b/index.js': "export * from '../a/index.js';",
      'src/use.js': "import { realValue } from './a/index.js';\n",
    };

    const output = runOnFile(files, 'src/use.js');
    assert.equal(output, "import { realValue } from './a/real.js';\n");
  });
});
