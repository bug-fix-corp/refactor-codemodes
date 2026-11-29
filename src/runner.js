import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as astToolkit from './ast.js';
import { formatUnifiedDiff } from './diff.js';
import { getExtensionsForProfile, isCodemodCompatible } from './profiles.js';

const DEFAULT_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const DEFAULT_IGNORE = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
];

/**
 * Normalize `rules` from `codemods.config.js` into an ordered list of
 * `{ name, enabled, options }` descriptors.
 */
export function normalizeRulesConfig(rulesConfig = {}) {
  const normalized = [];

  if (Array.isArray(rulesConfig)) {
    for (const entry of rulesConfig) {
      if (typeof entry === 'string') {
        normalized.push({ name: entry, enabled: true, options: {} });
      } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
        const [name, opts = {}] = entry;
        const enabled = opts.enabled !== false;
        const { enabled: _omit, ...rest } = opts;
        normalized.push({ name, enabled, options: rest });
      } else if (entry && typeof entry === 'object' && entry.name) {
        const { name, enabled = true, options = {} } = entry;
        normalized.push({ name, enabled: Boolean(enabled), options });
      }
    }
    return normalized;
  }

  for (const [name, value] of Object.entries(rulesConfig)) {
    if (typeof value === 'boolean') {
      normalized.push({ name, enabled: value, options: {} });
    } else if (value && typeof value === 'object') {
      const enabled = value.enabled !== false;
      const { enabled: _omit, ...rest } = value;
      normalized.push({ name, enabled, options: rest });
    }
  }

  return normalized;
}

/**
 * Load `codemods.config.js` from disk.
 */
export async function loadConfig(configPath) {
  const absPath = path.resolve(configPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Configuration file not found: ${absPath}`);
  }
  const mod = await import(`${pathToFileURL(absPath).href}?t=${Date.now()}`);
  return {
    configPath: absPath,
    configDir: path.dirname(absPath),
    ...(mod.default ?? mod),
  };
}

/**
 * Load all codemod modules located in `codemodsDir`.
 */
export async function loadAvailableCodemods(codemodsDir) {
  const absDir = path.resolve(codemodsDir);
  const registry = new Map();
  if (!fs.existsSync(absDir)) return registry;

  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.mjs')) continue;
    if (entry.name.startsWith('_')) continue; // skip templates/helpers like `_template.js`

    const fullPath = path.join(absDir, entry.name);
    const slug = entry.name.replace(/\.(m?js)$/, '');
    const mod = await import(pathToFileURL(fullPath).href);
    const codemod = mod.default ?? mod;
    const name = codemod.name ?? slug;

    registry.set(slug, { ...codemod, name, slug, filePath: fullPath });
    if (name !== slug) {
      registry.set(name, { ...codemod, name, slug, filePath: fullPath });
    }
  }

  return registry;
}

/**
 * Recursively collect target JavaScript files while respecting ignore patterns.
 */
export function collectTargetFiles(targetPaths, { extensions = DEFAULT_EXTENSIONS, ignore = DEFAULT_IGNORE } = {}) {
  const extSet = new Set(extensions);
  const ignoreSet = new Set(ignore);
  const discovered = new Set();

  function shouldIgnore(entryName, relPath) {
    if (ignoreSet.has(entryName)) return true;
    const normalizedRel = relPath.split(path.sep).join('/');
    for (const pattern of ignoreSet) {
      const cleanPattern = pattern.replace(/^\.\//, '').replace(/\/$/, '');
      if (normalizedRel === cleanPattern || normalizedRel.startsWith(`${cleanPattern}/`)) {
        return true;
      }
    }
    return false;
  }

  function walk(currentPath, rootBase) {
    if (!fs.existsSync(currentPath)) return;
    const stat = fs.statSync(currentPath);

    if (stat.isFile()) {
      if (extSet.has(path.extname(currentPath))) {
        discovered.add(path.resolve(currentPath));
      }
      return;
    }

    if (!stat.isDirectory()) return;

    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      const relPath = path.relative(rootBase, fullPath);
      if (shouldIgnore(entry.name, relPath)) continue;

      if (entry.isDirectory()) {
        walk(fullPath, rootBase);
      } else if (entry.isFile() && extSet.has(path.extname(entry.name))) {
        discovered.add(path.resolve(fullPath));
      }
    }
  }

  const roots = Array.isArray(targetPaths) ? targetPaths : [targetPaths];
  for (const root of roots) {
    const absRoot = path.resolve(root);
    const rootBase = fs.existsSync(absRoot) && fs.statSync(absRoot).isDirectory()
      ? absRoot
      : path.dirname(absRoot);
    walk(absRoot, rootBase);
  }

  return Array.from(discovered).sort();
}

/**
 * Execute active codemods on a project.
 *
 * @param {{
 *   config?: object,
 *   configDir?: string,
 *   codemodsDir?: string,
 *   target?: string | string[],
 *   only?: string[],
 *   write?: boolean,
 *   color?: boolean,
 * }} params
 */
export async function runCodemods(params = {}) {
  const configDir = params.configDir ?? process.cwd();
  const config = params.config ?? {};
  const codemodsDir =
    params.codemodsDir ??
    path.resolve(configDir, config.codemodsDir ?? './codemods');

  const flavor = params.flavor ?? config.flavor ?? 'vanilla';
  const framework = params.framework ?? config.framework ?? 'none';

  const rawTargets = params.target ?? config.target ?? './src';
  const targetList = (Array.isArray(rawTargets) ? rawTargets : [rawTargets]).map((t) =>
    path.resolve(configDir, t)
  );

  const extensions = config.extensions ?? getExtensionsForProfile(flavor, framework);
  const ignore = [...new Set([...DEFAULT_IGNORE, ...(config.ignore ?? [])])];

  const available = await loadAvailableCodemods(codemodsDir);
  const configuredRules = normalizeRulesConfig(config.rules);

  // Filter active rules (supporting `--only rule1,rule2` CLI override & flavor/framework compatibility)
  const onlySet = params.only && params.only.length > 0 ? new Set(params.only) : null;
  const activeRules = [];
  const skippedRules = [];

  if (onlySet) {
    for (const ruleName of onlySet) {
      const mod = available.get(ruleName);
      if (!mod) {
        throw new Error(
          `Unknown codemod "${ruleName}". Run with --list to inspect available codemods.`
        );
      }
      const existingCfg = configuredRules.find(
        (r) => r.name === ruleName || r.name === mod.slug
      );
      activeRules.push({
        codemod: mod,
        options: existingCfg?.options ?? {},
      });
    }
  } else {
    for (const rule of configuredRules) {
      if (!rule.enabled) continue;
      const mod = available.get(rule.name);
      if (!mod) {
        throw new Error(
          `Codemod "${rule.name}" is enabled in codemods.config.js, but was not found in ${codemodsDir}`
        );
      }
      const compat = isCodemodCompatible(mod, { flavor, framework });
      if (!compat.compatible) {
        skippedRules.push({ name: mod.name, reason: compat.reason });
        continue;
      }
      activeRules.push({
        codemod: mod,
        options: rule.options,
      });
    }
  }

  const files = collectTargetFiles(targetList, { extensions, ignore });

  // Virtual file overlay so chained/cross-file codemods see up-to-date contents even in dry-run mode
  const originalContents = new Map();
  const workingContents = new Map();
  const appliedRulesByFile = new Map();

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    originalContents.set(filePath, content);
    workingContents.set(filePath, content);
    appliedRulesByFile.set(filePath, []);
  }

  const projectContext = {
    rootDir: configDir,
    env: { flavor, framework },
    allFiles: files,
    cache: new Map(),
    fileExists(absPath) {
      const resolved = path.resolve(absPath);
      if (workingContents.has(resolved)) return true;
      try {
        return fs.statSync(resolved).isFile();
      } catch {
        return false;
      }
    },
    readFile(absPath) {
      const resolved = path.resolve(absPath);
      if (workingContents.has(resolved)) {
        return workingContents.get(resolved);
      }
      try {
        const diskContent = fs.readFileSync(resolved, 'utf8');
        workingContents.set(resolved, diskContent);
        return diskContent;
      } catch {
        return null;
      }
    },
  };

  // Run codemods in configured pipeline order (like Rails middleware/initializers)
  for (const { codemod, options } of activeRules) {
    if (typeof codemod.setup === 'function') {
      const setupApi = astToolkit.createFileApi({ flavor, framework });
      await codemod.setup({ options, api: setupApi, project: projectContext });
    }

    for (const filePath of files) {
      const before = workingContents.get(filePath);
      const fileApi = astToolkit.createFileApi({ filePath, flavor, framework });
      const result = await codemod.transform({
        filePath,
        source: before,
        options,
        api: fileApi,
        project: projectContext,
      });

      if (typeof result === 'string' && result !== before) {
        workingContents.set(filePath, result);
        appliedRulesByFile.get(filePath).push(codemod.name);
        // Clear cached module analysis if a file mutated mid-pipeline
        projectContext.cache.get('barrel:moduleAnalysis')?.delete(filePath);
      }
    }
  }

  const results = [];
  for (const filePath of files) {
    const before = originalContents.get(filePath);
    const after = workingContents.get(filePath);
    if (before === after) continue;

    const relPath = path.relative(configDir, filePath).split(path.sep).join('/');
    const appliedRules = appliedRulesByFile.get(filePath);
    const diff = formatUnifiedDiff(relPath, before, after, {
      color: params.color,
      appliedRules,
    });

    if (params.write) {
      fs.writeFileSync(filePath, after, 'utf8');
    }

    results.push({
      filePath,
      relativePath: relPath,
      before,
      after,
      appliedRules,
      diff,
    });
  }

  return {
    write: Boolean(params.write),
    flavor,
    framework,
    scannedCount: files.length,
    changedCount: results.length,
    activeRules: activeRules.map((r) => r.codemod.name),
    skippedRules,
    results,
  };
}
