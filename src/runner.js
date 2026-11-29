import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as astToolkit from './ast.js';
import { formatUnifiedDiff } from './diff.js';
import { getExtensionsForProfile, isCodemodCompatible } from './profiles.js';

const DEFAULT_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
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

  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith('.js') && !entry.name.endsWith('.mjs')) continue;
    if (entry.name.startsWith('_')) continue;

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
 * Recursively collect target JavaScript/TypeScript files while respecting ignore patterns.
 */
export function collectTargetFiles(
  targetPaths,
  { extensions = DEFAULT_EXTENSIONS, ignore = DEFAULT_IGNORE } = {}
) {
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
    const rootBase =
      fs.existsSync(absRoot) && fs.statSync(absRoot).isDirectory()
        ? absRoot
        : path.dirname(absRoot);
    walk(absRoot, rootBase);
  }

  return Array.from(discovered).sort();
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Execute active codemods on a project using a virtual filesystem overlay.
 */
export async function runCodemods(params = {}) {
  const configDir = params.configDir ?? process.cwd();
  const config = params.config ?? {};
  const codemodsDir =
    params.codemodsDir ?? path.resolve(configDir, config.codemodsDir ?? './codemods');

  const flavor = params.flavor ?? config.flavor ?? 'vanilla';
  const framework = params.framework ?? config.framework ?? 'none';
  const useCache = Boolean(params.cache ?? config.cache ?? false);

  const rawTargets = params.target ?? config.target ?? './src';
  const targetList = (Array.isArray(rawTargets) ? rawTargets : [rawTargets]).map((t) =>
    path.resolve(configDir, t)
  );

  const extensions = config.extensions ?? getExtensionsForProfile(flavor, framework);
  const ignore = [...new Set([...DEFAULT_IGNORE, ...(config.ignore ?? [])])];

  const available = await loadAvailableCodemods(codemodsDir);
  const configuredRules = normalizeRulesConfig(config.rules);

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
        options: { ...(mod.defaultOptions ?? {}), ...(existingCfg?.options ?? {}) },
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
        options: { ...(mod.defaultOptions ?? {}), ...rule.options },
      });
    }
  }

  const initialFiles = collectTargetFiles(targetList, { extensions, ignore });

  // Virtual filesystem state
  const originalContents = new Map(); // absPath -> string (files that existed on disk initially)
  const workingContents = new Map(); // absPath -> string (live virtual content)
  const activeFileSet = new Set(initialFiles); // files currently in target working set
  const createdFiles = new Set(); // files newly created during pipeline (not on disk initially)
  const deletedFiles = new Set(); // files marked deleted during pipeline
  const appliedRulesByFile = new Map(); // absPath -> string[]
  const sharedCache = new Map();

  function recordAppliedRule(absPath, ruleName) {
    if (!ruleName) return;
    if (!appliedRulesByFile.has(absPath)) {
      appliedRulesByFile.set(absPath, []);
    }
    const arr = appliedRulesByFile.get(absPath);
    if (arr[arr.length - 1] !== ruleName) {
      arr.push(ruleName);
    }
  }

  function invalidateCachesForFile(absPath) {
    sharedCache.get('barrel:moduleAnalysis')?.delete(absPath);
    sharedCache.get('project:astCache')?.delete(absPath);
  }

  for (const filePath of initialFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    originalContents.set(filePath, content);
    workingContents.set(filePath, content);
    appliedRulesByFile.set(filePath, []);
  }

  // Optional content-hash cache for pure single-file pipelines
  const hasCrossFileRules = activeRules.some(
    ({ codemod }) =>
      Boolean(codemod.crossFile) ||
      typeof codemod.setup === 'function' ||
      typeof codemod.teardown === 'function'
  );
  const cacheFilePath = path.join(configDir, '.codemod-cache.json');
  const pipelineSignature = sha256(
    JSON.stringify({
      flavor,
      framework,
      rules: activeRules.map(({ codemod, options }) => [codemod.name, options]),
    })
  );
  let diskCache = {};
  if (useCache && !hasCrossFileRules && fs.existsSync(cacheFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
      if (parsed.signature === pipelineSignature && parsed.files) {
        diskCache = parsed.files;
      }
    } catch {
      diskCache = {};
    }
  }

  function createProjectView(currentRuleName) {
    const view = {
      rootDir: configDir,
      env: { flavor, framework },
      cache: sharedCache,

      get allFiles() {
        return Array.from(activeFileSet).sort();
      },

      fileExists(absPath) {
        const resolved = path.resolve(absPath);
        if (deletedFiles.has(resolved)) return false;
        if (workingContents.has(resolved)) return true;
        try {
          return fs.statSync(resolved).isFile();
        } catch {
          return false;
        }
      },

      readFile(absPath) {
        const resolved = path.resolve(absPath);
        if (deletedFiles.has(resolved)) return null;
        if (workingContents.has(resolved)) {
          return workingContents.get(resolved);
        }
        try {
          const diskContent = fs.readFileSync(resolved, 'utf8');
          if (!originalContents.has(resolved) && !createdFiles.has(resolved)) {
            originalContents.set(resolved, diskContent);
          }
          workingContents.set(resolved, diskContent);
          return diskContent;
        } catch {
          return null;
        }
      },

      writeFile(absPath, content) {
        const resolved = path.resolve(absPath);
        const existedOnDisk = originalContents.has(resolved) || fs.existsSync(resolved);
        if (!existedOnDisk && !originalContents.has(resolved)) {
          createdFiles.add(resolved);
        } else if (existedOnDisk && !originalContents.has(resolved)) {
          originalContents.set(resolved, fs.readFileSync(resolved, 'utf8'));
        }
        const prev = deletedFiles.has(resolved) ? null : workingContents.get(resolved);
        deletedFiles.delete(resolved);
        workingContents.set(resolved, content);
        activeFileSet.add(resolved);
        if (prev !== content) {
          recordAppliedRule(resolved, currentRuleName);
          invalidateCachesForFile(resolved);
        }
      },

      createFile(absPath, content) {
        view.writeFile(absPath, content);
      },

      deleteFile(absPath) {
        const resolved = path.resolve(absPath);
        if (!originalContents.has(resolved) && !createdFiles.has(resolved) && fs.existsSync(resolved)) {
          originalContents.set(resolved, fs.readFileSync(resolved, 'utf8'));
        }
        workingContents.delete(resolved);
        activeFileSet.delete(resolved);
        if (createdFiles.has(resolved)) {
          createdFiles.delete(resolved);
          deletedFiles.delete(resolved);
        } else {
          deletedFiles.add(resolved);
          recordAppliedRule(resolved, currentRuleName);
        }
        invalidateCachesForFile(resolved);
      },

      moveFile(fromAbs, toAbs, newContent) {
        const resolvedFrom = path.resolve(fromAbs);
        const resolvedTo = path.resolve(toAbs);
        if (resolvedFrom === resolvedTo) {
          if (typeof newContent === 'string') view.writeFile(resolvedTo, newContent);
          return;
        }
        const content = typeof newContent === 'string' ? newContent : view.readFile(resolvedFrom);
        if (content == null) return;
        view.deleteFile(resolvedFrom);
        view.createFile(resolvedTo, content);
      },

      resolveImport(fromFile, specifier) {
        if (!specifier || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
          return null;
        }
        const baseAbs = path.resolve(path.dirname(fromFile), specifier);
        if (view.fileExists(baseAbs)) return baseAbs;
        for (const ext of RESOLVABLE_EXTENSIONS) {
          if (view.fileExists(baseAbs + ext)) return baseAbs + ext;
        }
        for (const ext of RESOLVABLE_EXTENSIONS) {
          const idx = path.join(baseAbs, `index${ext}`);
          if (view.fileExists(idx)) return idx;
        }
        return null;
      },

      toImportPath(fromFile, toFile, includeExtension = flavor !== 'typescript') {
        let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
        if (!includeExtension) {
          for (const ext of RESOLVABLE_EXTENSIONS) {
            if (rel.endsWith(ext)) {
              rel = rel.slice(0, -ext.length);
              break;
            }
          }
        }
        if (!rel.startsWith('./') && !rel.startsWith('../')) {
          rel = `./${rel}`;
        }
        return rel;
      },
    };

    return view;
  }

  // Filter out cache-hit clean files when cache is active on single-file runs
  const skippedByCache = new Set();
  if (useCache && !hasCrossFileRules) {
    for (const filePath of initialFiles) {
      const contentHash = sha256(originalContents.get(filePath));
      if (diskCache[filePath] === contentHash) {
        skippedByCache.add(filePath);
      }
    }
  }

  // Execute codemods in configured pipeline order (isolating per-file / per-hook errors)
  const failFast = Boolean(params.failFast ?? config.failFast ?? false);
  const errors = [];

  function recordError(ruleName, phase, filePath, err) {
    if (failFast) throw err;
    const relPath = filePath
      ? path.relative(configDir, filePath).split(path.sep).join('/')
      : null;
    errors.push({
      timestamp: new Date().toISOString(),
      rule: ruleName,
      phase,
      filePath: filePath ?? null,
      relativePath: relPath,
      message: err?.message ?? String(err),
      stack: err?.stack ?? String(err),
    });
  }

  for (const { codemod, options } of activeRules) {
    const projectView = createProjectView(codemod.name);
    const baseApi = astToolkit.createFileApi({ flavor, framework });

    if (typeof codemod.setup === 'function') {
      try {
        await codemod.setup({ options, api: baseApi, project: projectView });
      } catch (err) {
        recordError(codemod.name, 'setup', null, err);
        continue;
      }
    }

    if (typeof codemod.transform === 'function') {
      const snapshotFiles = projectView.allFiles;
      for (const filePath of snapshotFiles) {
        if (skippedByCache.has(filePath)) continue;
        if (deletedFiles.has(filePath)) continue;

        const before = workingContents.get(filePath);
        if (typeof before !== 'string') continue;

        const fileApi = astToolkit.createFileApi({ filePath, flavor, framework });
        try {
          const result = await codemod.transform({
            filePath,
            source: before,
            options,
            api: fileApi,
            project: projectView,
          });

          if (typeof result === 'string' && result !== before && !deletedFiles.has(filePath)) {
            projectView.writeFile(filePath, result);
          }
        } catch (err) {
          recordError(codemod.name, 'transform', filePath, err);
        }
      }
    }

    if (typeof codemod.teardown === 'function') {
      try {
        await codemod.teardown({ options, api: baseApi, project: projectView });
      } catch (err) {
        recordError(codemod.name, 'teardown', null, err);
      }
    }
  }

  // Collect all modified, created, and deleted files
  const candidatePaths = new Set([
    ...originalContents.keys(),
    ...workingContents.keys(),
    ...deletedFiles,
  ]);
  const sortedPaths = Array.from(candidatePaths).sort();

  const results = [];
  for (const filePath of sortedPaths) {
    const before = originalContents.has(filePath) ? originalContents.get(filePath) : null;
    const after = deletedFiles.has(filePath)
      ? null
      : workingContents.has(filePath)
        ? workingContents.get(filePath)
        : null;

    if (before === after) continue;

    const status = before === null ? 'created' : after === null ? 'deleted' : 'modified';
    const relPath = path.relative(configDir, filePath).split(path.sep).join('/');
    const appliedRules = appliedRulesByFile.get(filePath) ?? [];
    const diff = formatUnifiedDiff(relPath, before, after, {
      color: params.color,
      appliedRules,
    });

    results.push({
      filePath,
      relativePath: relPath,
      status,
      before,
      after,
      appliedRules,
      diff,
    });
  }

  if (params.write) {
    // 1. Delete removed files first (helps case-insensitive renames too)
    for (const item of results) {
      if (item.status === 'deleted' && fs.existsSync(item.filePath)) {
        fs.unlinkSync(item.filePath);
      }
    }
    // 2. Write modified and newly created files
    for (const item of results) {
      if (item.status === 'created' || item.status === 'modified') {
        fs.mkdirSync(path.dirname(item.filePath), { recursive: true });
        fs.writeFileSync(item.filePath, item.after, 'utf8');
      }
    }
  }

  // Persist content-hash cache for clean files when `--cache` is enabled
  if (useCache && !hasCrossFileRules) {
    const nextCacheFiles = { ...diskCache };
    for (const filePath of initialFiles) {
      const finalSource = workingContents.get(filePath);
      if (typeof finalSource === 'string') {
        const before = originalContents.get(filePath);
        if (params.write || finalSource === before) {
          nextCacheFiles[filePath] = sha256(finalSource);
        }
      }
    }
    try {
      fs.writeFileSync(
        cacheFilePath,
        JSON.stringify({ signature: pipelineSignature, files: nextCacheFiles }, null, 2),
        'utf8'
      );
    } catch {
      // Ignore cache write errors on read-only filesystems
    }
  }

  let errorLogPath = null;
  const errorLogSetting = params.errorLog ?? config.errorLog ?? false;
  if (errors.length > 0 && errorLogSetting) {
    const resolvedLogPath =
      typeof errorLogSetting === 'string'
        ? path.resolve(configDir, errorLogSetting)
        : path.join(configDir, 'codemod-errors.log');
    errorLogPath = writeErrorLog(resolvedLogPath, errors);
  }

  return {
    write: Boolean(params.write),
    flavor,
    framework,
    scannedCount: initialFiles.length,
    cachedSkipCount: skippedByCache.size,
    changedCount: results.length,
    activeRules: activeRules.map((r) => r.codemod.name),
    skippedRules,
    errors,
    errorLogPath,
    results,
  };
}

/**
 * Write structured failure details to `codemod-errors.log` and return the path written.
 */
export function writeErrorLog(logFilePath, errors) {
  const absLog = path.resolve(logFilePath);
  const header = [
    `# Refactor Codemodes Error Log`,
    `# Generated: ${new Date().toISOString()}`,
    `# Total Errors: ${errors.length}`,
    '',
  ].join('\n');

  const body = errors
    .map((e, idx) => {
      const loc = e.relativePath || e.filePath || '(project-level hook)';
      return [
        `[${idx + 1}] Rule: ${e.rule} (${e.phase})`,
        `    File: ${loc}`,
        `    Time: ${e.timestamp}`,
        `    Error: ${e.message}`,
        `    Stack:`,
        String(e.stack)
          .split('\n')
          .map((line) => `      ${line}`)
          .join('\n'),
      ].join('\n');
    })
    .join('\n\n' + '-'.repeat(72) + '\n\n');

  fs.mkdirSync(path.dirname(absLog), { recursive: true });
  fs.writeFileSync(absLog, `${header}${body}\n`, 'utf8');
  return absLog;
}
