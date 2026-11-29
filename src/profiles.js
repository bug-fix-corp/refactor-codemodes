import fs from 'node:fs';
import path from 'node:path';

export const FLAVORS = [
  {
    id: 'vanilla',
    label: 'Vanilla JavaScript (ESNext)',
    extensions: ['.js', '.mjs', '.cjs'],
  },
  {
    id: 'esm',
    label: 'JavaScript ES Modules (ESM)',
    extensions: ['.js', '.mjs'],
  },
  {
    id: 'commonjs',
    label: 'JavaScript CommonJS (require / module.exports)',
    extensions: ['.js', '.cjs'],
  },
  {
    id: 'typescript',
    label: 'TypeScript (.ts / .tsx)',
    extensions: ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'],
  },
];

export const FRAMEWORKS = [
  { id: 'none', label: 'None (Vanilla / DOM / Standard JS)', extraExtensions: [] },
  { id: 'lit', label: 'LitElement / Lit Web Components', extraExtensions: [] },
  { id: 'react', label: 'React', extraExtensions: ['.jsx', '.tsx'] },
  { id: 'vue', label: 'Vue', extraExtensions: [] },
  { id: 'svelte', label: 'Svelte', extraExtensions: [] },
  { id: 'node', label: 'Node.js Backend', extraExtensions: [] },
];

/**
 * Recommended top-to-bottom execution order across all built-in codemods:
 *   1. Module format & multi-file architectural decomposition
 *   2. Cross-file barrel & subpath import resolution
 *   3. Class encapsulation & LitElement component upgrades
 *   4. ESNext syntax, null-safety, runtime, async, control-flow & DOM optimizations
 *   5. Final import deduplication, unused-import pruning & file layout standardization
 */
export const PIPELINE_ORDER = [
  // 1. Module format & architectural file organization
  'commonjs-to-esm',
  'break-circular-imports',
  'one-class-per-file',
  'one-function-per-file',
  'named-exports-over-default',
  'match-filename-to-export',

  // 2. Barrel & library import resolution
  'lit-barrel-tag-imports',
  'fix-barrel-imports',
  'subpath-library-imports',
  'remove-unused-barrels',
  'privatize-internal-exports',

  // 3. Class hygiene & LitElement Web Components
  'extract-stateless-helpers',
  'encapsulate-private-members',
  'lit-extract-static-styles',
  'lit-boolean-attributes',

  // 4. Syntax, null-safety, runtime, async, control-flow & DOM
  'dead-code-cleanup',
  'var-to-const-let',
  'optional-chaining',
  'nullish-coalescing',
  'logical-assignment',
  'destructuring-access',
  'object-shorthand',
  'object-array-spread',
  'template-literals',
  'modern-builtins',
  'array-method-optimizations',
  'hoist-allocations',
  'foreach-to-for-of',
  'promises-to-async-await',
  'remove-redundant-async',
  'parallelize-awaits',
  'guard-clauses',
  'simplify-boolean-expressions',
  'dom-optimizations',

  // 5. Final import hygiene & structure
  'dedupe-imports',
  'remove-unused-imports',
  'standardize-file-structure',
];

/**
 * Structural / file-splitting / file-renaming / opinionated rules that are listed in
 * `codemods.config.js` as `enabled: false` by default so users opt in intentionally.
 */
export const OPT_IN_RULES = new Set([
  'commonjs-to-esm',
  'one-class-per-file',
  'one-function-per-file',
  'named-exports-over-default',
  'match-filename-to-export',
  'remove-unused-barrels',
  'privatize-internal-exports',
  'extract-stateless-helpers',
  'encapsulate-private-members',
  'foreach-to-for-of',
  'promises-to-async-await',
  'guard-clauses',
  'standardize-file-structure',
]);

/**
 * Sort codemod descriptors according to `PIPELINE_ORDER`, placing any custom user rules after.
 */
export function sortCodemodsByPipelineOrder(codemods) {
  const rank = new Map(PIPELINE_ORDER.map((slug, idx) => [slug, idx]));
  return [...codemods].sort((a, b) => {
    const rA = rank.has(a.slug) ? rank.get(a.slug) : 10_000;
    const rB = rank.has(b.slug) ? rank.get(b.slug) : 10_000;
    if (rA !== rB) return rA - rB;
    return a.slug.localeCompare(b.slug);
  });
}

/**
 * Compute default file extensions for a given `{ flavor, framework }` pair.
 */
export function getExtensionsForProfile(flavor = 'vanilla', framework = 'none') {
  const flavorEntry = FLAVORS.find((f) => f.id === flavor) ?? FLAVORS[0];
  const frameworkEntry = FRAMEWORKS.find((f) => f.id === framework) ?? FRAMEWORKS[0];

  const combined = new Set(flavorEntry.extensions);
  for (const ext of frameworkEntry.extraExtensions) {
    if (ext === '.tsx' && flavor !== 'typescript') continue;
    combined.add(ext);
  }
  return Array.from(combined);
}

/**
 * Check whether a codemod supports the configured project `{ flavor, framework }`.
 * Codemods without `flavors` / `frameworks` restrictions (or containing `'*'`) match everything.
 */
export function isCodemodCompatible(codemod, { flavor = 'vanilla', framework = 'none' } = {}) {
  const supportedFlavors = codemod.flavors;
  if (
    Array.isArray(supportedFlavors) &&
    supportedFlavors.length > 0 &&
    !supportedFlavors.includes('*') &&
    !supportedFlavors.includes(flavor)
  ) {
    return {
      compatible: false,
      reason: `requires flavor: ${supportedFlavors.join(' | ')} (current: ${flavor})`,
    };
  }

  const supportedFrameworks = codemod.frameworks;
  const activeFrameworks = Array.isArray(framework) ? framework : [framework];
  if (
    Array.isArray(supportedFrameworks) &&
    supportedFrameworks.length > 0 &&
    !supportedFrameworks.includes('*') &&
    !activeFrameworks.some((fw) => supportedFrameworks.includes(fw))
  ) {
    return {
      compatible: false,
      reason: `requires framework: ${supportedFrameworks.join(' | ')} (current: ${activeFrameworks.join(', ')})`,
    };
  }

  return { compatible: true, reason: null };
}

/**
 * Inspect a target project root directory to suggest smart defaults during `codemod init`.
 */
export function detectProjectDefaults(projectRoot) {
  const absRoot = path.resolve(projectRoot);
  const target = fs.existsSync(path.join(absRoot, 'src')) ? './src' : '.';
  let flavor = 'vanilla';
  let framework = 'none';
  let isESMPackage = false;

  const pkgPath = path.join(absRoot, 'package.json');
  let pkg = null;
  if (fs.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      pkg = null;
    }
  }

  if (pkg?.type === 'module') {
    isESMPackage = true;
  }

  const allDeps = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
    ...(pkg?.peerDependencies ?? {}),
  };

  if (fs.existsSync(path.join(absRoot, 'tsconfig.json')) || 'typescript' in allDeps) {
    flavor = 'typescript';
  } else if (pkg?.type === 'commonjs') {
    flavor = 'commonjs';
  } else if (pkg?.type === 'module') {
    flavor = 'vanilla';
  }

  if ('lit-element' in allDeps || 'lit' in allDeps || 'lit-html' in allDeps) {
    framework = 'lit';
  } else if ('react' in allDeps || 'next' in allDeps || 'preact' in allDeps) {
    framework = 'react';
  } else if ('vue' in allDeps || 'nuxt' in allDeps) {
    framework = 'vue';
  } else if ('svelte' in allDeps || '@sveltejs/kit' in allDeps) {
    framework = 'svelte';
  } else if ('express' in allDeps || 'fastify' in allDeps || '@nestjs/core' in allDeps) {
    framework = 'node';
  }

  return {
    target,
    flavor,
    framework,
    isESMPackage,
  };
}
