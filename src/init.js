import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  FLAVORS,
  FRAMEWORKS,
  OPT_IN_RULES,
  detectProjectDefaults,
  getExtensionsForProfile,
  isCodemodCompatible,
  sortCodemodsByPipelineOrder,
} from './profiles.js';
import { loadAvailableCodemods } from './runner.js';

/**
 * Render a clean, commented `codemods.config.js` tailored to the target project.
 */
export function renderConfigFile({
  target,
  flavor,
  framework,
  isESMPackage,
  codemods,
}) {
  const extensions = getExtensionsForProfile(flavor, framework);
  const exportPrefix = isESMPackage ? 'export default' : 'module.exports =';

  const orderedCodemods = sortCodemodsByPipelineOrder(codemods);
  const ruleBlocks = [];
  for (const mod of orderedCodemods) {
    const compat = isCodemodCompatible(mod, { flavor, framework });
    const isOptIn = mod.defaultEnabled === false || OPT_IN_RULES.has(mod.slug);
    const enabledByDefault = compat.compatible && !isOptIn;
    const defaultOpts = { ...(mod.defaultOptions ?? {}) };
    if (mod.slug === 'fix-barrel-imports' && flavor === 'typescript') {
      defaultOpts.includeExtension = false;
    }
    const optLines = Object.entries(defaultOpts).map(
      ([k, v]) => `      ${k}: ${JSON.stringify(v)},`
    );

    const lines = [];
    if (mod.description) {
      lines.push(`    // ${mod.description}`);
    }
    if (!compat.compatible) {
      lines.push(`    // Disabled (${compat.reason})`);
    } else if (isOptIn) {
      lines.push('    // Opt-in architectural / structural rule');
    }
    lines.push(`    '${mod.slug}': {`);
    lines.push(`      enabled: ${enabledByDefault},`);
    lines.push(...optLines);
    lines.push('    },');
    ruleBlocks.push(lines.join('\n'));
  }

  return `/**
 * Refactor Codemods Configuration
 *
 * Run \`npx refactor-codemodes --list\` to inspect rule status,
 * \`npx refactor-codemodes\` to preview diffs (dry-run), and
 * \`npx refactor-codemodes --write\` to apply changes on disk.
 */
${exportPrefix} {
  // Directory (or array of directories) to scan recursively
  target: ${JSON.stringify(target)},

  // Language flavor: 'vanilla' | 'esm' | 'commonjs' | 'typescript'
  flavor: ${JSON.stringify(flavor)},

  // Project framework: 'none' | 'react' | 'vue' | 'svelte' | 'node'
  framework: ${JSON.stringify(framework)},

  // File extensions scanned recursively
  extensions: ${JSON.stringify(extensions)},

  // Directories skipped during traversal
  ignore: ['node_modules', 'dist', 'build', 'coverage', '.git'],

  // Active refactoring pipeline (executed top-to-bottom)
  rules: {
${ruleBlocks.join('\n\n')}
  },
};
`;
}

async function promptChoice(rl, title, choices, defaultId) {
  console.log(`\n${title}`);
  choices.forEach((choice, idx) => {
    const marker = choice.id === defaultId ? ' (detected default)' : '';
    console.log(`  ${idx + 1}) ${choice.id.padEnd(12)} - ${choice.label}${marker}`);
  });

  const answer = (
    await rl.question(`Select [1-${choices.length}] or name (default: ${defaultId}): `)
  ).trim();

  if (!answer) return defaultId;

  const num = Number(answer);
  if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
    return choices[num - 1].id;
  }

  const byId = choices.find((c) => c.id.toLowerCase() === answer.toLowerCase());
  return byId ? byId.id : defaultId;
}

/**
 * Create `codemods.config.js` in `projectRoot` interactively or via CLI flags.
 */
export async function initConfigCommand({
  projectRoot = process.cwd(),
  codemodsDir,
  target: targetOverride,
  flavor: flavorOverride,
  framework: frameworkOverride,
  yes = false,
  force = false,
  input = process.stdin,
  output = process.stdout,
}) {
  const absRoot = path.resolve(projectRoot);
  const configPath = path.join(absRoot, 'codemods.config.js');
  const detected = detectProjectDefaults(absRoot);
  const interactive = !yes && Boolean(input.isTTY);

  let target = targetOverride ?? detected.target;
  let flavor = flavorOverride ?? detected.flavor;
  let framework = frameworkOverride ?? detected.framework;

  if (interactive) {
    const rl = readline.createInterface({ input, output });
    try {
      if (fs.existsSync(configPath) && !force) {
        const overwriteAns = (
          await rl.question('codemods.config.js already exists in this directory. Overwrite? [y/N]: ')
        ).trim();
        if (!/^y(es)?$/i.test(overwriteAns)) {
          return { created: false, aborted: true, configPath };
        }
      }

      if (!targetOverride) {
        const targetAns = (
          await rl.question(`Target directory to refactor (default: ${target}): `)
        ).trim();
        if (targetAns) target = targetAns;
      }

      if (!flavorOverride) {
        flavor = await promptChoice(rl, 'Select JavaScript / language flavor:', FLAVORS, flavor);
      }

      if (!frameworkOverride) {
        framework = await promptChoice(rl, 'Select framework:', FRAMEWORKS, framework);
      }
    } finally {
      rl.close();
    }
  } else if (fs.existsSync(configPath) && !force) {
    throw new Error(
      `codemods.config.js already exists at ${configPath}. Pass --force to overwrite.`
    );
  }

  // Validate flavor/framework IDs if provided via flags
  if (!FLAVORS.some((f) => f.id === flavor)) {
    throw new Error(
      `Unsupported flavor "${flavor}". Valid flavors: ${FLAVORS.map((f) => f.id).join(', ')}`
    );
  }
  if (!FRAMEWORKS.some((f) => f.id === framework)) {
    throw new Error(
      `Unsupported framework "${framework}". Valid frameworks: ${FRAMEWORKS.map((f) => f.id).join(', ')}`
    );
  }

  const available = await loadAvailableCodemods(codemodsDir);
  const uniqueCodemods = Array.from(
    new Map(Array.from(available.values()).map((m) => [m.filePath, m])).values()
  );

  // Use ESM `export default` only when the target project's package.json declares `"type": "module"`
  const isESMPackage = detected.isESMPackage;
  const content = renderConfigFile({
    target,
    flavor,
    framework,
    isESMPackage,
    codemods: uniqueCodemods,
  });

  fs.writeFileSync(configPath, content, 'utf8');
  return {
    created: true,
    aborted: false,
    configPath,
    target,
    flavor,
    framework,
  };
}
