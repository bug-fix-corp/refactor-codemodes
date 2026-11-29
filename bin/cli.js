#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  loadConfig,
  loadAvailableCodemods,
  normalizeRulesConfig,
  runCodemods,
  writeErrorLog,
} from '../src/runner.js';
import { initConfigCommand } from '../src/init.js';
import { isCodemodCompatible } from '../src/profiles.js';

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');
const BUILTIN_CONFIG_PATH = path.join(PACKAGE_ROOT, 'codemods.config.js');
const BUILTIN_CODEMODS_DIR = path.join(PACKAGE_ROOT, 'codemods');

const HELP_TEXT = `
Refactor Codemodes CLI

Usage:
  refactor-codemodes init [options]       Create codemods.config.js in your project root
  refactor-codemodes [options] [target]   Preview or apply configured codemods

Commands:
  init                  Interactive wizard to generate codemods.config.js in current project

Options:
  -w, --write           Apply changes to files on disk (default: dry-run diff preview)
  -l, --list            List all codemods and their activation status in codemods.config.js
  -t, --target <path>   Override target directory or file path
  -o, --only <names>    Run only specific codemod(s), comma-separated (e.g. optional-chaining)
      --flavor <name>   JS flavor ('vanilla' | 'esm' | 'commonjs' | 'typescript')
      --framework <fw>  Framework ('none' | 'lit' | 'react' | 'vue' | 'svelte' | 'node')
      --cache           Enable SHA-256 content cache (.codemod-cache.json) for single-file runs
  -c, --config <path>   Path to config file (default: ./codemods.config.js)
  -y, --yes             Skip interactive prompts in \`init\` and use detected defaults/flags
  -f, --force           Overwrite existing codemods.config.js during \`init\`
      --no-color        Disable ANSI colors in output
  -h, --help            Show this help message
`.trim();

async function printRuleStatus(config, codemodsDir, useColor, overrides = {}) {
  const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  const available = await loadAvailableCodemods(codemodsDir);
  const configured = normalizeRulesConfig(config.rules);
  const flavor = overrides.flavor ?? config.flavor ?? 'vanilla';
  const framework = overrides.framework ?? config.framework ?? 'none';

  const uniqueCodemods = new Map();
  for (const mod of available.values()) {
    uniqueCodemods.set(mod.filePath, mod);
  }

  const relConfig = path.relative(process.cwd(), config.configPath) || 'codemods.config.js';
  console.log(
    `${c('1', `Codemod Registry (${relConfig})`)} ${c('36', `[flavor=${flavor}, framework=${framework}]`)}`
  );
  console.log('');

  const seenPaths = new Set();
  let order = 1;

  for (const rule of configured) {
    const mod = available.get(rule.name);
    if (mod) seenPaths.add(mod.filePath);

    const compat = mod
      ? isCodemodCompatible(mod, { flavor, framework })
      : { compatible: true, reason: null };

    let statusBadge;
    let stepLabel = ' -';
    if (!rule.enabled) {
      statusBadge = c('2', '[DISABLED]');
    } else if (!compat.compatible) {
      statusBadge = c('33', '[SKIPPED] ');
    } else {
      statusBadge = c('32;1', '[ENABLED] ');
      stepLabel = `${order++}.`;
    }

    const desc = mod?.description ?? c('31', '(missing file in codemods/)');
    const optsKeys = Object.keys(rule.options ?? {});
    const optsLabel = optsKeys.length > 0 ? c('36', ` options=${JSON.stringify(rule.options)}`) : '';
    const skipNote =
      rule.enabled && !compat.compatible ? c('33', ` (${compat.reason})`) : '';

    console.log(`  ${stepLabel} ${statusBadge} ${c('1', rule.name)}${optsLabel}${skipNote}`);
    console.log(`                 ${c('2', desc)}`);
  }

  for (const [filePath, mod] of uniqueCodemods.entries()) {
    if (seenPaths.has(filePath)) continue;
    console.log(`   - ${c('33', '[UNLISTED]')} ${c('1', mod.slug)}`);
    console.log(`                 ${c('2', mod.description ?? '')}`);
  }
  console.log('');
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      write: { type: 'boolean', short: 'w', default: false },
      list: { type: 'boolean', short: 'l', default: false },
      target: { type: 'string', short: 't' },
      only: { type: 'string', short: 'o' },
      flavor: { type: 'string' },
      framework: { type: 'string' },
      cache: { type: 'boolean', default: false },
      config: { type: 'string', short: 'c' },
      yes: { type: 'boolean', short: 'y', default: false },
      force: { type: 'boolean', short: 'f', default: false },
      'no-color': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }

  const useColor = !values['no-color'] && Boolean(process.stdout.isTTY);
  const c = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);

  // Subcommand: `init` -> creates `codemods.config.js` in the target/current project root
  if (positionals[0] === 'init') {
    const projectRoot = positionals[1] ? path.resolve(process.cwd(), positionals[1]) : process.cwd();
    const res = await initConfigCommand({
      projectRoot,
      codemodsDir: BUILTIN_CODEMODS_DIR,
      target: values.target,
      flavor: values.flavor,
      framework: values.framework,
      yes: values.yes,
      force: values.force,
    });

    if (res.aborted) {
      console.log(c('2', 'Initialization cancelled. Existing codemods.config.js was kept.'));
      return;
    }

    const relOut = path.relative(process.cwd(), res.configPath) || 'codemods.config.js';
    console.log(
      `\n${c('32;1', 'Created')} ${c('1', relOut)} ${c('36', `(target=${res.target}, flavor=${res.flavor}, framework=${res.framework})`)}`
    );
    console.log(
      `Next steps:\n  1. Review active rules in ${relOut}\n  2. Run ${c('1', 'npx refactor-codemodes')} to preview diffs\n  3. Run ${c('1', 'npx refactor-codemodes --write')} to apply refactorings`
    );
    return;
  }

  const localConfigPath = path.resolve(process.cwd(), 'codemods.config.js');
  const usingFallbackConfig = !values.config && !fs.existsSync(localConfigPath);
  const resolvedConfigPath = values.config
    ? path.resolve(process.cwd(), values.config)
    : usingFallbackConfig
      ? BUILTIN_CONFIG_PATH
      : localConfigPath;

  const config = await loadConfig(resolvedConfigPath);
  const candidateCodemodsDir = path.resolve(config.configDir, config.codemodsDir ?? './codemods');
  const codemodsDir = fs.existsSync(candidateCodemodsDir)
    ? candidateCodemodsDir
    : BUILTIN_CODEMODS_DIR;

  if (values.list) {
    await printRuleStatus(config, codemodsDir, useColor, {
      flavor: values.flavor,
      framework: values.framework,
    });
    return;
  }

  const targetOverride =
    positionals.length > 0
      ? positionals.map((p) => path.resolve(process.cwd(), p))
      : values.target
        ? path.resolve(process.cwd(), values.target)
        : usingFallbackConfig
          ? process.cwd()
          : undefined;

  const onlyList = values.only
    ? values.only
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  const summary = await runCodemods({
    config,
    configDir: usingFallbackConfig ? process.cwd() : config.configDir,
    codemodsDir,
    target: targetOverride,
    only: onlyList,
    flavor: values.flavor,
    framework: values.framework,
    cache: values.cache || undefined,
    errorLog: config.errorLog ?? 'codemod-errors.log',
    write: values.write,
    color: useColor,
  });

  const modeBanner = summary.write
    ? c('32;1', 'WRITE MODE')
    : c('36;1', 'DRY-RUN MODE (no files modified)');

  console.log(
    `${modeBanner} | Profile: ${summary.flavor}/${summary.framework} | Active rules: ${summary.activeRules.length ? summary.activeRules.join(' -> ') : '(none)'}`
  );
  console.log(`Scanned ${summary.scannedCount} file(s).\n`);

  if (summary.changedCount > 0) {
    for (const item of summary.results) {
      console.log(item.diff);
      console.log('');
    }

    if (summary.write) {
      console.log(c('32;1', `Updated ${summary.changedCount} file(s) on disk.`));
    } else {
      console.log(
        c(
          '33;1',
          `${summary.changedCount} file(s) would be updated. Re-run with --write to apply changes.`
        )
      );
    }
  } else if (summary.errors.length === 0) {
    console.log(c('32', 'No refactoring changes needed. Everything looks clean!'));
  }

  if (summary.errors.length > 0) {
    console.error('');
    console.error(
      c('31;1', `Encountered ${summary.errors.length} error(s) during refactoring (failed files were left untouched):`)
    );
    for (const err of summary.errors) {
      const where = err.relativePath || err.filePath || err.phase;
      console.error(`  - [${err.rule}] ${where}: ${err.message}`);
    }
    if (summary.errorLogPath) {
      const relLog = path.relative(process.cwd(), summary.errorLogPath) || 'codemod-errors.log';
      console.error(c('33', `Full stack traces written to: ${relLog}`));
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\x1b[31mError:\x1b[0m ${err.message}`);
  try {
    const logPath = writeErrorLog(path.resolve(process.cwd(), 'codemod-errors.log'), [
      {
        timestamp: new Date().toISOString(),
        rule: 'cli',
        phase: 'startup',
        filePath: null,
        relativePath: null,
        message: err?.message ?? String(err),
        stack: err?.stack ?? String(err),
      },
    ]);
    console.error(`Full error details written to: ${path.relative(process.cwd(), logPath) || 'codemod-errors.log'}`);
  } catch {
    // Ignore log write failure on read-only fs
  }
  process.exitCode = 1;
});
