import path from 'node:path';

/**
 * Codemod: fix-barrel-imports
 *
 * Recursively traces barrel files (`index.js` or pure re-export modules) across the project
 * and rewrites imports to point directly to the defining source modules.
 *
 * Handles:
 *   - Named re-exports:       `export { Foo, Bar as Baz } from './Foo.js'`
 *   - Default-as-named:       `export { default as Button } from './Button.js'`
 *   - Default re-exports:     `export { default } from './Main.js'`
 *   - Namespace re-exports:   `export * as helpers from './helpers.js'`
 *   - Recursive wildcards:    `export * from './nested/index.js'`
 *   - Import-then-export:     `import Btn from './Btn.js'; export { Btn };`
 *   - Cycle protection & side-effect safety
 */

const SUPPORTED_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];

function toPosixImportPath(fromFile, toFile, includeExtension = true) {
  let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');
  if (!includeExtension) {
    for (const ext of SUPPORTED_EXTENSIONS) {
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
}

function isRelativeSpecifier(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

/**
 * Resolve a relative module specifier from `fromFile` using `project.fileExists`.
 */
function resolveModulePath(fromFile, specifier, project) {
  if (!isRelativeSpecifier(specifier)) return null;
  const baseAbs = path.resolve(path.dirname(fromFile), specifier);

  // 1. Exact path match (e.g. './Button.js')
  if (project.fileExists(baseAbs)) return baseAbs;

  // 2. Append extension (e.g. './Button' -> './Button.js')
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (project.fileExists(baseAbs + ext)) return baseAbs + ext;
  }

  // 3. Directory index file (e.g. './components' -> './components/index.js')
  for (const ext of SUPPORTED_EXTENSIONS) {
    const indexCandidate = path.join(baseAbs, `index${ext}`);
    if (project.fileExists(indexCandidate)) return indexCandidate;
  }

  return null;
}

/**
 * Determine whether a top-level statement has potential module-evaluation side effects.
 */
function statementHasSideEffects(stmt, t) {
  if (
    t.isImportDeclaration(stmt) ||
    t.isExportAllDeclaration(stmt) ||
    t.isFunctionDeclaration(stmt) ||
    t.isClassDeclaration(stmt) ||
    t.isEmptyStatement(stmt)
  ) {
    return false;
  }

  if (t.isExportNamedDeclaration(stmt)) {
    if (!stmt.declaration) return false;
    return statementHasSideEffects(stmt.declaration, t);
  }

  if (t.isExportDefaultDeclaration(stmt)) {
    const decl = stmt.declaration;
    if (
      t.isFunctionDeclaration(decl) ||
      t.isClassDeclaration(decl) ||
      t.isIdentifier(decl) ||
      t.isObjectExpression(decl) ||
      t.isArrowFunctionExpression(decl) ||
      t.isFunctionExpression(decl)
    ) {
      return false;
    }
    return true;
  }

  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.some((d) => {
      if (!d.init) return false;
      return (
        t.isCallExpression(d.init) ||
        t.isNewExpression(d.init) ||
        t.isAwaitExpression(d.init) ||
        t.isAssignmentExpression(d.init)
      );
    });
  }

  return true;
}

/**
 * Parse and index exports of a module file, caching results across the entire run.
 */
function analyzeModule(filePath, api, project) {
  let analysisMap = project.cache.get('barrel:moduleAnalysis');
  if (!analysisMap) {
    analysisMap = new Map();
    project.cache.set('barrel:moduleAnalysis', analysisMap);
  }
  if (analysisMap.has(filePath)) {
    return analysisMap.get(filePath);
  }

  const source = project.readFile(filePath);
  if (source == null) {
    analysisMap.set(filePath, null);
    return null;
  }

  const { parse, t } = api;
  let ast;
  try {
    ast = parse(source, { filePath });
  } catch {
    analysisMap.set(filePath, null);
    return null;
  }

  const localExports = new Set();
  const reExports = new Map(); // exportedName -> { targetPath, importedName }
  const starReExports = []; // resolved target file paths
  const importedBindings = new Map(); // localName -> { targetPath, importedName }
  let hasSideEffects = false;

  const body = ast.program.body;

  // Pass 1: collect top-level imports (supports `import X from './X.js'; export { X };` barrels)
  for (const stmt of body) {
    if (statementHasSideEffects(stmt, t)) {
      hasSideEffects = true;
    }

    if (t.isImportDeclaration(stmt) && stmt.importKind !== 'type') {
      const targetPath = resolveModulePath(filePath, stmt.source.value, project);
      if (!targetPath) continue;

      for (const spec of stmt.specifiers) {
        if (t.isImportDefaultSpecifier(spec)) {
          importedBindings.set(spec.local.name, { targetPath, importedName: 'default' });
        } else if (t.isImportNamespaceSpecifier(spec)) {
          importedBindings.set(spec.local.name, { targetPath, importedName: '*' });
        } else if (t.isImportSpecifier(spec)) {
          const importedName = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value;
          importedBindings.set(spec.local.name, { targetPath, importedName });
        }
      }
    }
  }

  // Pass 2: collect local exports, direct re-exports, and wildcard re-exports
  for (const stmt of body) {
    if (t.isExportAllDeclaration(stmt)) {
      const targetPath = resolveModulePath(filePath, stmt.source.value, project);
      if (targetPath) starReExports.push(targetPath);
      continue;
    }

    if (t.isExportDefaultDeclaration(stmt)) {
      if (t.isIdentifier(stmt.declaration) && importedBindings.has(stmt.declaration.name)) {
        reExports.set('default', importedBindings.get(stmt.declaration.name));
      } else {
        localExports.add('default');
      }
      continue;
    }

    if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.source) {
        const targetPath = resolveModulePath(filePath, stmt.source.value, project);
        if (!targetPath) continue;

        for (const spec of stmt.specifiers) {
          if (t.isExportNamespaceSpecifier(spec)) {
            const exportedName = t.isIdentifier(spec.exported)
              ? spec.exported.name
              : spec.exported.value;
            reExports.set(exportedName, { targetPath, importedName: '*' });
          } else if (t.isExportDefaultSpecifier(spec)) {
            reExports.set(spec.exported.name, { targetPath, importedName: 'default' });
          } else if (t.isExportSpecifier(spec)) {
            const importedName = t.isIdentifier(spec.local)
              ? spec.local.name
              : spec.local.value;
            const exportedName = t.isIdentifier(spec.exported)
              ? spec.exported.name
              : spec.exported.value;
            reExports.set(exportedName, { targetPath, importedName });
          }
        }
      } else if (stmt.declaration) {
        const decl = stmt.declaration;
        if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) {
          if (decl.id) localExports.add(decl.id.name);
        } else if (t.isVariableDeclaration(decl)) {
          for (const d of decl.declarations) {
            if (t.isIdentifier(d.id)) {
              localExports.add(d.id.name);
            }
          }
        }
      } else {
        // `export { Foo, Bar as Baz }` without source
        for (const spec of stmt.specifiers) {
          if (!t.isExportSpecifier(spec)) continue;
          const localName = t.isIdentifier(spec.local) ? spec.local.name : spec.local.value;
          const exportedName = t.isIdentifier(spec.exported)
            ? spec.exported.name
            : spec.exported.value;

          if (importedBindings.has(localName)) {
            reExports.set(exportedName, importedBindings.get(localName));
          } else {
            localExports.add(exportedName);
          }
        }
      }
    }
  }

  const info = {
    filePath,
    localExports,
    reExports,
    starReExports,
    hasSideEffects,
  };
  analysisMap.set(filePath, info);
  return info;
}

/**
 * Recursively follow barrel re-exports to locate the true module and exported symbol name.
 */
function resolveSymbolOrigin(modulePath, symbolName, api, project, options, visited = new Set()) {
  const visitKey = `${modulePath}::${symbolName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const info = analyzeModule(modulePath, api, project);
  if (!info) return null;

  // Never bypass a module that executes top-level side effects unless explicitly configured
  if (info.hasSideEffects && !options.ignoreSideEffects && visited.size > 1) {
    if (
      info.localExports.has(symbolName) ||
      info.reExports.has(symbolName) ||
      info.starReExports.length > 0
    ) {
      return { filePath: modulePath, exportedName: symbolName };
    }
  }

  if (info.hasSideEffects && !options.ignoreSideEffects && visited.size === 1) {
    return { filePath: modulePath, exportedName: symbolName };
  }

  // 1. Explicit named/default/namespace re-export
  if (info.reExports.has(symbolName)) {
    const { targetPath, importedName } = info.reExports.get(symbolName);
    if (importedName === '*') {
      return { filePath: targetPath, exportedName: '*' };
    }
    const deeper = resolveSymbolOrigin(targetPath, importedName, api, project, options, visited);
    return deeper ?? { filePath: targetPath, exportedName: importedName };
  }

  // 2. Declared directly in this module
  if (info.localExports.has(symbolName)) {
    return { filePath: modulePath, exportedName: symbolName };
  }

  // 3. Wildcard `export * from '...'` (ESM `export *` never forwards `default`)
  if (symbolName !== 'default') {
    for (const starTarget of info.starReExports) {
      const deeper = resolveSymbolOrigin(
        starTarget,
        symbolName,
        api,
        project,
        options,
        new Set(visited)
      );
      if (deeper) return deeper;
    }
  }

  return null;
}

/**
 * Build one or more ImportDeclaration AST nodes for a target module path and resolved bindings.
 */
function buildImportDeclarations(sourceLiteral, entries, t) {
  const declarations = [];
  let defaultLocal = null;
  const namedSpecs = [];
  const namespaceLocals = [];

  for (const entry of entries) {
    if (entry.exportedName === '*') {
      namespaceLocals.push(entry.localName);
    } else if (entry.exportedName === 'default' && !defaultLocal) {
      defaultLocal = entry.localName;
    } else if (entry.exportedName === 'default') {
      // Multiple aliases of the same default export: `import Foo, { default as Bar } from '...'`
      namedSpecs.push(
        t.importSpecifier(t.identifier(entry.localName), t.identifier('default'))
      );
    } else {
      namedSpecs.push(
        t.importSpecifier(t.identifier(entry.localName), t.identifier(entry.exportedName))
      );
    }
  }

  if (defaultLocal || namedSpecs.length > 0) {
    const specifiers = [];
    if (defaultLocal) {
      specifiers.push(t.importDefaultSpecifier(t.identifier(defaultLocal)));
    }
    specifiers.push(...namedSpecs);
    declarations.push(t.importDeclaration(specifiers, t.stringLiteral(sourceLiteral)));
  }

  for (const nsLocal of namespaceLocals) {
    declarations.push(
      t.importDeclaration(
        [t.importNamespaceSpecifier(t.identifier(nsLocal))],
        t.stringLiteral(sourceLiteral)
      )
    );
  }

  return declarations;
}

export default {
  name: 'fix-barrel-imports',
  description:
    'Recursively resolves barrel re-exports across the project and rewrites imports to direct source files',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    includeExtension: true,
    ignoreSideEffects: false,
  },

  transform({ filePath, source, options = {}, api, project }) {
    if (!source.includes('import')) return source;

    const { parse, print, t, env } = api;
    const defaultExt = env?.flavor === 'typescript' ? false : true;
    const includeExtension = options.includeExtension ?? defaultExt;

    const ast = parse(source);
    const body = ast.program.body;
    let mutated = false;

    // Track existing non-barrel ImportDeclarations by resolved target path so we can merge cleanly
    const newBody = [];

    for (const stmt of body) {
      if (
        !t.isImportDeclaration(stmt) ||
        stmt.specifiers.length === 0 ||
        !isRelativeSpecifier(stmt.source.value)
      ) {
        newBody.push(stmt);
        continue;
      }

      // Namespace imports (`import * as UI from './ui'`) cannot be split without rewriting member accesses
      if (stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s))) {
        newBody.push(stmt);
        continue;
      }

      const resolvedImportedModule = resolveModulePath(filePath, stmt.source.value, project);
      if (!resolvedImportedModule) {
        newBody.push(stmt);
        continue;
      }

      // Group specifiers by their true origin file
      const groupedByTarget = new Map(); // absFilePath -> Array<{ localName, exportedName }>
      let anyRedirected = false;

      for (const spec of stmt.specifiers) {
        let importedName;
        const localName = spec.local.name;

        if (t.isImportDefaultSpecifier(spec)) {
          importedName = 'default';
        } else if (t.isImportSpecifier(spec)) {
          importedName = t.isIdentifier(spec.imported)
            ? spec.imported.name
            : spec.imported.value;
        } else {
          continue;
        }

        const origin = resolveSymbolOrigin(
          resolvedImportedModule,
          importedName,
          api,
          project,
          options
        );

        const finalTarget =
          origin && origin.filePath !== filePath ? origin.filePath : resolvedImportedModule;
        const finalExported =
          origin && origin.filePath !== filePath ? origin.exportedName : importedName;

        if (finalTarget !== resolvedImportedModule || finalExported !== importedName) {
          anyRedirected = true;
        }

        if (!groupedByTarget.has(finalTarget)) {
          groupedByTarget.set(finalTarget, []);
        }
        groupedByTarget.get(finalTarget).push({
          localName,
          exportedName: finalExported,
        });
      }

      if (!anyRedirected) {
        newBody.push(stmt);
        continue;
      }

      mutated = true;
      const replacements = [];
      for (const [targetAbsPath, entries] of groupedByTarget.entries()) {
        const importSpec =
          targetAbsPath === resolvedImportedModule
            ? stmt.source.value
            : toPosixImportPath(filePath, targetAbsPath, includeExtension);
        replacements.push(...buildImportDeclarations(importSpec, entries, t));
      }

      // Reuse original AST node for the first replacement so Recast preserves exact comments & spacing
      if (replacements.length > 0) {
        stmt.specifiers = replacements[0].specifiers;
        stmt.source = replacements[0].source;
        replacements[0] = stmt;
      }

      newBody.push(...replacements);
    }

    if (!mutated) return source;

    // Merge duplicate imports pointing to the exact same module source if created/pre-existing
    ast.program.body = mergeDuplicateImports(newBody, t);
    return print(ast, {}, source);
  },
};

/**
 * Merge top-level ImportDeclarations that share the exact same source string
 * (excluding side-effect-only or namespace imports) to keep refactored headers tidy.
 */
function mergeDuplicateImports(body, t) {
  const seenBySource = new Map(); // sourceValue -> ImportDeclaration
  const result = [];

  for (const stmt of body) {
    if (
      !t.isImportDeclaration(stmt) ||
      stmt.specifiers.length === 0 ||
      stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s))
    ) {
      result.push(stmt);
      continue;
    }

    const src = stmt.source.value;
    const existing = seenBySource.get(src);
    if (!existing) {
      seenBySource.set(src, stmt);
      result.push(stmt);
      continue;
    }

    const hasDefaultAlready = existing.specifiers.some((s) => t.isImportDefaultSpecifier(s));
    const incomingHasDefault = stmt.specifiers.some((s) => t.isImportDefaultSpecifier(s));

    // Only merge if there's no conflicting second default import binding
    if (hasDefaultAlready && incomingHasDefault) {
      const existingDef = existing.specifiers.find((s) => t.isImportDefaultSpecifier(s));
      const incomingDef = stmt.specifiers.find((s) => t.isImportDefaultSpecifier(s));
      if (existingDef.local.name !== incomingDef.local.name) {
        result.push(stmt);
        continue;
      }
    }

    for (const spec of stmt.specifiers) {
      if (t.isImportDefaultSpecifier(spec)) {
        if (!hasDefaultAlready) {
          existing.specifiers.unshift(spec);
        }
      } else if (t.isImportSpecifier(spec)) {
        const impName = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
        const alreadyPresent = existing.specifiers.some(
          (s) =>
            t.isImportSpecifier(s) &&
            s.local.name === spec.local.name &&
            (t.isIdentifier(s.imported) ? s.imported.name : s.imported.value) === impName
        );
        if (!alreadyPresent) {
          existing.specifiers.push(spec);
        }
      }
    }
  }

  return result;
}
