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
  { id: 'react', label: 'React', extraExtensions: ['.jsx', '.tsx'] },
  { id: 'vue', label: 'Vue', extraExtensions: [] },
  { id: 'svelte', label: 'Svelte', extraExtensions: [] },
  { id: 'node', label: 'Node.js Backend', extraExtensions: [] },
];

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
  let target = fs.existsSync(path.join(absRoot, 'src')) ? './src' : '.';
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

  if ('react' in allDeps || 'next' in allDeps || 'preact' in allDeps) {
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
