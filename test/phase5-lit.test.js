import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as astToolkit from '../src/ast.js';
import { runCodemods } from '../src/runner.js';
import litBarrelTagImports from '../codemods/lit-barrel-tag-imports.js';
import litExtractStaticStyles from '../codemods/lit-extract-static-styles.js';
import litBooleanAttributes from '../codemods/lit-boolean-attributes.js';

const CODEMODS_DIR = path.resolve(import.meta.dirname, '../codemods');

function createVirtualProject(filesObj, { flavor = 'vanilla', framework = 'lit' } = {}) {
  const filesMap = new Map();
  for (const [relPath, content] of Object.entries(filesObj)) {
    filesMap.set(path.resolve('/proj', relPath), content);
  }

  return {
    rootDir: '/proj',
    env: { flavor, framework },
    allFiles: Array.from(filesMap.keys()).sort(),
    cache: new Map(),
    fileExists(absPath) {
      return filesMap.has(path.resolve(absPath));
    },
    readFile(absPath) {
      return filesMap.get(path.resolve(absPath)) ?? null;
    },
  };
}

function runBarrelTagCodemod(filesObj, targetRelPath, options = {}, envOpts = {}) {
  const flavor = envOpts.flavor ?? 'vanilla';
  const framework = envOpts.framework ?? 'lit';
  const project = createVirtualProject(filesObj, { flavor, framework });
  const baseApi = astToolkit.createFileApi({ flavor, framework });
  litBarrelTagImports.setup({ options, api: baseApi, project });

  const absTarget = path.resolve('/proj', targetRelPath);
  const fileApi = astToolkit.createFileApi({ filePath: absTarget, flavor, framework });
  return litBarrelTagImports.transform({
    filePath: absTarget,
    source: project.readFile(absTarget),
    options,
    api: fileApi,
    project,
  });
}

function runSingleFileCodemod(codemod, source, options = {}, { filePath = '/proj/src/el.js', flavor = 'vanilla' } = {}) {
  const api = astToolkit.createFileApi({ filePath, flavor, framework: 'lit' });
  return codemod.transform({
    filePath,
    source,
    options,
    api,
  });
}

describe('Phase 5 — LitElement 2 / Web Components Codemods', () => {
  describe('lit-barrel-tag-imports', () => {
    it('exports expected profile metadata and populates lit:tagMap during setup()', () => {
      assert.equal(litBarrelTagImports.name, 'lit-barrel-tag-imports');
      assert.equal(litBarrelTagImports.crossFile, true);
      assert.deepEqual(litBarrelTagImports.flavors, ['vanilla', 'esm', 'typescript']);
      assert.deepEqual(litBarrelTagImports.frameworks, ['lit']);

      const project = createVirtualProject(
        {
          'src/components/my-btn.js': `
            export class MyBtn extends HTMLElement {}
            customElements.define('my-btn', MyBtn);
          `,
          'src/components/my-dialog.js': `
            class MyDialog extends HTMLElement {}
            window.customElements.define('my-dialog', MyDialog);
          `,
          'src/components/my-card.ts': `
            import { customElement } from 'lit-element';
            @customElement('my-card')
            export class MyCard {}
          `,
        },
        { flavor: 'typescript' }
      );

      const api = astToolkit.createFileApi({ flavor: 'typescript', framework: 'lit' });
      litBarrelTagImports.setup({ options: {}, api, project });

      const tagMap = project.cache.get('lit:tagMap');
      assert.ok(tagMap instanceof Map);
      assert.equal(tagMap.get('my-btn'), path.resolve('/proj/src/components/my-btn.js'));
      assert.equal(tagMap.get('my-dialog'), path.resolve('/proj/src/components/my-dialog.js'));
      assert.equal(tagMap.get('my-card'), path.resolve('/proj/src/components/my-card.ts'));
    });

    it('replaces side-effect barrel import with direct imports only for rendered custom elements', () => {
      const files = {
        'src/components/my-button.js': `
          import { LitElement } from 'lit-element';
          export class MyButton extends LitElement {}
          customElements.define('my-button', MyButton);
        `,
        'src/components/my-badge.js': `
          import { LitElement } from 'lit-element';
          export class MyBadge extends LitElement {}
          window.customElements.define('my-badge', MyBadge);
        `,
        'src/components/my-unused.js': `
          import { LitElement } from 'lit-element';
          export class MyUnused extends LitElement {}
          customElements.define('my-unused', MyUnused);
        `,
        'src/components/index.js': `
          import './my-button.js';
          import './my-badge.js';
          import './my-unused.js';
        `,
        'src/views/home-view.js': [
          "import { LitElement, html } from 'lit-element';",
          "import '../components/index.js';",
          '',
          'export class HomeView extends LitElement {',
          '  render() {',
          '    return html`',
          '      <!-- <my-unused></my-unused> -->',
          '      <my-button class="cta"><my-badge></my-badge></my-button>',
          '    `;',
          '  }',
          '}',
          '',
        ].join('\n'),
      };

      const output = runBarrelTagCodemod(files, 'src/views/home-view.js');
      assert.equal(
        output,
        [
          "import { LitElement, html } from 'lit-element';",
          "import '../components/my-button.js';",
          "import '../components/my-badge.js';",
          '',
          'export class HomeView extends LitElement {',
          '  render() {',
          '    return html`',
          '      <!-- <my-unused></my-unused> -->',
          '      <my-button class="cta"><my-badge></my-badge></my-button>',
          '    `;',
          '  }',
          '}',
          '',
        ].join('\n')
      );
    });

    it('recursively resolves nested barrel re-exports and @customElement decorators', () => {
      const files = {
        'src/ui/forms/text-field.ts': `
          import { LitElement, customElement } from 'lit-element';
          @customElement('ui-text-field')
          export class UiTextField extends LitElement {}
        `,
        'src/ui/forms/checkbox-field.ts': `
          import { LitElement, customElement } from 'lit-element';
          @customElement('ui-checkbox')
          export class UiCheckbox extends LitElement {}
        `,
        'src/ui/forms/index.ts': `
          export { UiTextField } from './text-field';
          export * from './checkbox-field';
        `,
        'src/ui/index.ts': `
          export * from './forms';
        `,
        'src/pages/login-page.ts': [
          "import { LitElement, html } from 'lit-element';",
          "import '../ui';",
          '',
          'export class LoginPage extends LitElement {',
          '  render() {',
          '    return html`<ui-text-field/>`;',
          '  }',
          '}',
          '',
        ].join('\n'),
      };

      const output = runBarrelTagCodemod(files, 'src/pages/login-page.ts', {}, { flavor: 'typescript' });
      assert.equal(
        output,
        [
          "import { LitElement, html } from 'lit-element';",
          "import '../ui/forms/text-field';",
          '',
          'export class LoginPage extends LitElement {',
          '  render() {',
          '    return html`<ui-text-field/>`;',
          '  }',
          '}',
          '',
        ].join('\n')
      );
    });

    it('removes unused component barrel imports by default, or keeps when removeUnusedComponentBarrels=false', () => {
      const files = {
        'src/components/my-button.js': "customElements.define('my-button', class extends HTMLElement {});",
        'src/components/index.js': "import './my-button.js';",
        'src/views/static-view.js': [
          "import { LitElement, html } from 'lit-element';",
          "import '../components/index.js';",
          '',
          'export class StaticView extends LitElement {',
          '  render() {',
          '    return html`<p>No custom elements here</p>`;',
          '  }',
          '}',
          '',
        ].join('\n'),
      };

      const removed = runBarrelTagCodemod(files, 'src/views/static-view.js');
      assert.ok(!removed.includes('../components/index.js'));

      const preserved = runBarrelTagCodemod(files, 'src/views/static-view.js', {
        removeUnusedComponentBarrels: false,
      });
      assert.equal(preserved, files['src/views/static-view.js']);
    });

    it('leaves barrel import untouched when unknown non-component side effects exist in barrel', () => {
      const files = {
        'src/components/my-button.js': "customElements.define('my-button', class extends HTMLElement {});",
        'src/components/index.js': [
          'window.__INIT_DESIGN_TOKENS__();',
          "import './my-button.js';",
        ].join('\n'),
        'src/views/app-shell.js': [
          "import { html } from 'lit-element';",
          "import '../components/index.js';",
          'export const tpl = () => html`<p>Plain</p>`;',
          '',
        ].join('\n'),
      };

      const output = runBarrelTagCodemod(files, 'src/views/app-shell.js');
      assert.equal(output, files['src/views/app-shell.js']);
    });

    it('handles mixed barrels (`import { sharedStyles } from ...` + `<my-button>`) and composes with fix-barrel-imports', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-mixed-barrel-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'components'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'views'), { recursive: true });

        fs.writeFileSync(
          path.join(tmpDir, 'components/styles.js'),
          "import { css } from 'lit-element';\nexport const sharedStyles = css`:host { display: block; }`;\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, 'components/my-button.js'),
          "customElements.define('my-button', class extends HTMLElement {});\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, 'components/my-alert.js'),
          "customElements.define('my-alert', class extends HTMLElement {});\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, 'components/index.js'),
          [
            "import './my-button.js';",
            "import './my-alert.js';",
            "export { sharedStyles } from './styles.js';",
            '',
          ].join('\n')
        );

        const viewPath = path.join(tmpDir, 'views/profile-view.js');
        fs.writeFileSync(
          viewPath,
          [
            "import { LitElement, html } from 'lit-element';",
            "import { sharedStyles } from '../components/index.js';",
            '',
            'export class ProfileView extends LitElement {',
            '  static get styles() {',
            '    return sharedStyles;',
            '  }',
            '  render() {',
            '    return html`<my-button>Save</my-button>`;',
            '  }',
            '}',
            '',
          ].join('\n')
        );

        const summary = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          flavor: 'vanilla',
          framework: 'lit',
          config: {
            target: '.',
            rules: {
              'lit-barrel-tag-imports': { enabled: true },
              'fix-barrel-imports': { enabled: true, ignoreSideEffects: true },
            },
          },
          write: true,
          color: false,
        });

        assert.equal(summary.changedCount, 1);
        const updatedView = fs.readFileSync(viewPath, 'utf8');
        assert.ok(updatedView.includes("import { sharedStyles } from '../components/styles.js';"));
        assert.ok(updatedView.includes("import '../components/my-button.js';"));
        assert.ok(!updatedView.includes('my-alert'));

        // Verify idempotency on second run
        const secondRun = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          flavor: 'vanilla',
          framework: 'lit',
          config: {
            target: '.',
            rules: {
              'lit-barrel-tag-imports': { enabled: true },
              'fix-barrel-imports': { enabled: true, ignoreSideEffects: true },
            },
          },
          write: false,
          color: false,
        });
        assert.equal(secondRun.changedCount, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('handles circular barrels and skips components already directly imported', () => {
      const files = {
        'src/components/a-el.js': "customElements.define('a-el', class extends HTMLElement {});",
        'src/components/b-el.js': "customElements.define('b-el', class extends HTMLElement {});",
        'src/components/sub.js': "import './index.js';\nimport './b-el.js';",
        'src/components/index.js': "import './a-el.js';\nimport './sub.js';",
        'src/app.js': [
          "import { html } from 'lit-element';",
          "import './components/a-el.js';",
          "import './components/index.js';",
          'export const tpl = () => html`<a-el></a-el><b-el></b-el>`;',
          '',
        ].join('\n'),
      };

      const output = runBarrelTagCodemod(files, 'src/app.js');
      assert.equal(
        output,
        [
          "import { html } from 'lit-element';",
          "import './components/a-el.js';",
          "import './components/b-el.js';",
          'export const tpl = () => html`<a-el></a-el><b-el></b-el>`;',
          '',
        ].join('\n')
      );
    });
  });

  describe('lit-extract-static-styles', () => {
    it('extracts static <style> from render() into static get styles() and imports css from lit-element', () => {
      const input = [
        "import { LitElement, html } from 'lit-element';",
        '',
        'export class UserCard extends LitElement {',
        '  static get properties() {',
        '    return { name: { type: String } };',
        '  }',
        '',
        '  render() {',
        '    return html`',
        '      <style>',
        '        :host {',
        '          display: block;',
        '          padding: 16px;',
        '        }',
        '        .name {',
        '          font-weight: bold;',
        '        }',
        '      </style>',
        '      <div class="name">${this.name}</div>',
        '    `;',
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      assert.equal(
        output,
        [
          "import { LitElement, html, css } from 'lit-element';",
          '',
          'export class UserCard extends LitElement {',
          '  static get properties() {',
          '    return { name: { type: String } };',
          '  }',
          '',
          '  static get styles() {',
          '    return css`',
          '      :host {',
          '        display: block;',
          '        padding: 16px;',
          '      }',
          '      .name {',
          '        font-weight: bold;',
          '      }',
          '    `;',
          '  }',
          '',
          '  render() {',
          '    return html`',
          '      <div class="name">${this.name}</div>',
          '    `;',
          '  }',
          '}',
          '',
        ].join('\n')
      );
    });

    it('merges into existing static get styles() and matches `lit` package import', () => {
      const input = [
        "import { LitElement, html } from 'lit';",
        "import { sharedStyles } from './shared-styles.js';",
        '',
        'export class StatusPill extends LitElement {',
        '  static get styles() {',
        '    return sharedStyles;',
        '  }',
        '',
        '  render() {',
        '    return html`<style>:host { display: inline-flex; }</style><span>${this.status}</span>`;',
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      assert.ok(output.includes("import { LitElement, html, css } from 'lit';"));
      assert.ok(
        output.includes('return [sharedStyles, css`:host { display: inline-flex; }`];')
      );
      assert.ok(output.includes('return html`<span>${this.status}</span>`;'));
    });

    it('appends cleanly when static get styles() already returns an array and css is already imported', () => {
      const input = [
        "import { LitElement, html, css } from 'lit-element';",
        "import { resetStyles, themeStyles } from './theme.js';",
        '',
        'export class ToolbarEl extends LitElement {',
        '  static get styles() {',
        '    return [resetStyles, themeStyles];',
        '  }',
        '',
        '  render() {',
        '    return html`<style>.bar { height: 48px; }</style><div class="bar"></div>`;',
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      // Must NOT duplicate `css` specifier
      assert.ok(output.includes("import { LitElement, html, css } from 'lit-element';"));
      assert.ok(
        output.includes('return [resetStyles, themeStyles, css`.bar { height: 48px; }`];')
      );
    });

    it('skips extraction when <style> contains dynamic ${...} expressions', () => {
      const input = [
        "import { LitElement, html } from 'lit-element';",
        '',
        'export class DynamicBox extends LitElement {',
        '  render() {',
        '    return html`',
        '      <style>',
        '        :host {',
        '          background: ${this.accentColor};',
        '        }',
        '      </style>',
        '      <div>${this.label}</div>',
        '    `;',
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      assert.equal(output, input);
    });

    it('ignores non-LitElement classes', () => {
      const input = [
        "import { html } from 'lit-html';",
        '',
        'export class PlainRenderer {',
        '  render() {',
        '    return html`<style>.x { color: red; }</style><div class="x"></div>`;',
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      assert.equal(output, input);
    });

    it('preserves CSS escape sequences (e.g. \\2022) accurately in raw and cooked template values', () => {
      const input = [
        "import { LitElement, html } from 'lit-element';",
        '',
        'export class BulletItem extends LitElement {',
        '  render() {',
        "    return html`<style>li::before { content: '\\\\2022'; }</style><li>${this.text}</li>`;",
        '  }',
        '}',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litExtractStaticStyles, input);
      assert.ok(output.includes("return css`li::before { content: '\\\\2022'; }`;"));
      assert.ok(output.includes('return html`<li>${this.text}</li>`;'));
    });
  });

  describe('lit-boolean-attributes', () => {
    it('prefixes double-quoted, single-quoted, and unquoted dynamic boolean attributes with ?', () => {
      const input = [
        "import { html } from 'lit-element';",
        '',
        'export const view = (state) => html`',
        '  <button class="${state.cls}" disabled="${state.isDisabled}" autofocus=${state.focus}>',
        '    Submit',
        '  </button>',
        "  <input type=\"checkbox\" checked='${state.checked}' readonly=\"${state.ro}\" required=${state.req}/>",
        '  <details open="${state.open}" hidden="${state.hidden}">',
        '    <select multiple="${state.multi}">',
        '      <option selected="${state.sel}">One</option>',
        '    </select>',
        '  </details>',
        '  <form novalidate="${state.noVal}"></form>',
        '`;',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litBooleanAttributes, input);
      assert.equal(
        output,
        [
          "import { html } from 'lit-element';",
          '',
          'export const view = (state) => html`',
          '  <button class="${state.cls}" ?disabled="${state.isDisabled}" ?autofocus=${state.focus}>',
          '    Submit',
          '  </button>',
          "  <input type=\"checkbox\" ?checked='${state.checked}' ?readonly=\"${state.ro}\" ?required=${state.req}/>",
          '  <details ?open="${state.open}" ?hidden="${state.hidden}">',
          '    <select ?multiple="${state.multi}">',
          '      <option ?selected="${state.sel}">One</option>',
          '    </select>',
          '  </details>',
          '  <form ?novalidate="${state.noVal}"></form>',
          '`;',
          '',
        ].join('\n')
      );
    });

    it('does NOT transform aria-*, data-*, ?attr, .prop, @event, composite strings, text content, or comments', () => {
      const input = [
        "import { html } from 'lit-element';",
        '',
        'export const safeView = (s) => html`',
        '  <!-- <button disabled="${s.disabled}">commented</button> -->',
        '  <button',
        '    ?disabled="${s.alreadyBool}"',
        '    .disabled="${s.propBind}"',
        '    @open="${s.onOpen}"',
        '    aria-disabled="${s.ariaDis}"',
        '    data-disabled="${s.dataDis}"',
        '    disabled="is-${s.partial}"',
        '    checked="${s.partial}-end"',
        '    hidden="${s.a}${s.b}"',
        '    draggable="${s.drag}"',
        '    title="${s.title}"',
        '  >',
        '    Text outside tag: disabled="${s.inText}"',
        '  </button>',
        '`;',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litBooleanAttributes, input);
      assert.equal(output, input);
    });

    it('transforms nested html templates (e.g. inside .map()) and member-expression LitHtml.html tags', () => {
      const input = [
        'export const list = (items) => LitHtml.html`',
        '  <ul>',
        '    ${items.map((item) => html`<li hidden="${item.archived}"><input checked="${item.done}"></li>`)}',
        '  </ul>',
        '`;',
        '',
      ].join('\n');

      const output = runSingleFileCodemod(litBooleanAttributes, input);
      assert.equal(
        output,
        [
          'export const list = (items) => LitHtml.html`',
          '  <ul>',
          '    ${items.map((item) => html`<li ?hidden="${item.archived}"><input ?checked="${item.done}"></li>`)}',
          '  </ul>',
          '`;',
          '',
        ].join('\n')
      );
    });
  });

  describe('End-to-end LitElement 2 pipeline via runCodemods', () => {
    it('applies all three Phase 5 LitElement 2 codemods cleanly in a single pipeline', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-phase5-pipeline-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'components'), { recursive: true });
        fs.mkdirSync(path.join(tmpDir, 'views'), { recursive: true });

        fs.writeFileSync(
          path.join(tmpDir, 'components/app-icon.js'),
          "customElements.define('app-icon', class extends HTMLElement {});\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, 'components/app-spinner.js'),
          "customElements.define('app-spinner', class extends HTMLElement {});\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, 'components/index.js'),
          "import './app-icon.js';\nimport './app-spinner.js';\n"
        );

        const formFile = path.join(tmpDir, 'views/settings-form.js');
        fs.writeFileSync(
          formFile,
          [
            "import { LitElement, html } from 'lit-element';",
            "import '../components/index.js';",
            '',
            'export class SettingsForm extends LitElement {',
            '  render() {',
            '    return html`',
            '      <style>',
            '        :host {',
            '          display: block;',
            '        }',
            '      </style>',
            '      <form novalidate="${this.skipValidation}">',
            '        <button disabled="${this.saving}">',
            '          <app-icon></app-icon>',
            '        </button>',
            '      </form>',
            '    `;',
            '  }',
            '}',
            '',
          ].join('\n')
        );

        const summary = await runCodemods({
          configDir: tmpDir,
          codemodsDir: CODEMODS_DIR,
          flavor: 'vanilla',
          framework: 'lit',
          config: {
            target: '.',
            rules: {
              'lit-barrel-tag-imports': { enabled: true },
              'lit-extract-static-styles': { enabled: true },
              'lit-boolean-attributes': { enabled: true },
            },
          },
          write: true,
          color: false,
        });

        assert.equal(summary.changedCount, 1);
        assert.deepEqual(summary.results[0].appliedRules, [
          'lit-barrel-tag-imports',
          'lit-extract-static-styles',
          'lit-boolean-attributes',
        ]);

        const finalCode = fs.readFileSync(formFile, 'utf8');
        assert.equal(
          finalCode,
          [
            "import { LitElement, html, css } from 'lit-element';",
            "import '../components/app-icon.js';",
            '',
            'export class SettingsForm extends LitElement {',
            '  static get styles() {',
            '    return css`',
            '      :host {',
            '        display: block;',
            '      }',
            '    `;',
            '  }',
            '',
            '  render() {',
            '    return html`',
            '      <form ?novalidate="${this.skipValidation}">',
            '        <button ?disabled="${this.saving}">',
            '          <app-icon></app-icon>',
            '        </button>',
            '      </form>',
            '    `;',
            '  }',
            '}',
            '',
          ].join('\n')
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
