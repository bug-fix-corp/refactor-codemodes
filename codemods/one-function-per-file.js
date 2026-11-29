import path from 'node:path';

const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const SKIP_STEM_PATTERNS = /\.(test|spec|config|shared)$/i;

function hasExplicitExtension(specifier) {
  return RESOLVABLE_EXTENSIONS.some((ext) => specifier.endsWith(ext));
}

function inferIncludeExtension(ast, t, options, project) {
  if (typeof options.includeExtension === 'boolean') {
    return options.includeExtension;
  }
  for (const stmt of ast.program.body) {
    if (
      t.isImportDeclaration(stmt) &&
      (stmt.source.value.startsWith('./') || stmt.source.value.startsWith('../'))
    ) {
      return hasExplicitExtension(stmt.source.value);
    }
  }
  return project.env?.flavor !== 'typescript';
}

function isPureExpression(node, t) {
  if (!node) return true;
  if (
    t.isStringLiteral(node) ||
    t.isNumericLiteral(node) ||
    t.isBooleanLiteral(node) ||
    t.isNullLiteral(node) ||
    t.isBigIntLiteral(node) ||
    t.isRegExpLiteral(node) ||
    t.isArrowFunctionExpression(node) ||
    t.isFunctionExpression(node) ||
    t.isIdentifier(node)
  ) {
    return true;
  }
  if (t.isUnaryExpression(node) && node.operator !== 'delete') {
    return isPureExpression(node.argument, t);
  }
  if (t.isBinaryExpression(node) || t.isLogicalExpression(node)) {
    return isPureExpression(node.left, t) && isPureExpression(node.right, t);
  }
  if (t.isConditionalExpression(node)) {
    return (
      isPureExpression(node.test, t) &&
      isPureExpression(node.consequent, t) &&
      isPureExpression(node.alternate, t)
    );
  }
  if (t.isTemplateLiteral(node)) {
    return node.expressions.every((e) => isPureExpression(e, t));
  }
  if (t.isArrayExpression(node)) {
    return node.elements.every((el) =>
      !el ? true : t.isSpreadElement(el) ? isPureExpression(el.argument, t) : isPureExpression(el, t)
    );
  }
  if (t.isObjectExpression(node)) {
    return node.properties.every((prop) => {
      if (t.isObjectProperty(prop)) {
        const keyOk = !prop.computed || isPureExpression(prop.key, t);
        return keyOk && isPureExpression(prop.value, t);
      }
      return false;
    });
  }
  if (t.isTSAsExpression(node) || t.isTSTypeAssertion(node) || t.isTSSatisfiesExpression(node)) {
    return isPureExpression(node.expression, t);
  }
  return false;
}

function getSpecImportedName(spec, t) {
  return t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
}

function getSpecLocalName(spec, t) {
  return t.isIdentifier(spec.local) ? spec.local.name : spec.local.value;
}

function analyzeUtilityFile(ast, traverse, t) {
  const body = ast.program.body;
  const importStmts = [];
  const exportedFunctions = []; // { name, stmtIndex }
  const declByName = new Map(); // name -> { stmtIndex, kind: 'import' | 'exp-fn' | 'priv-fn' | 'exp-const' | 'priv-const' | 'type', isExported }

  for (let idx = 0; idx < body.length; idx++) {
    const stmt = body[idx];

    if (t.isEmptyStatement(stmt)) continue;

    if (t.isImportDeclaration(stmt)) {
      if (stmt.specifiers.length === 0) return null; // Side-effect import
      importStmts.push(stmt);
      for (const spec of stmt.specifiers) {
        declByName.set(spec.local.name, { stmtIndex: idx, kind: 'import', isExported: false });
      }
      continue;
    }

    if (t.isExportNamedDeclaration(stmt)) {
      if (stmt.source || !stmt.declaration) return null; // Re-export or export specifier list
      const decl = stmt.declaration;

      if (t.isFunctionDeclaration(decl) && decl.id) {
        exportedFunctions.push({ name: decl.id.name, stmtIndex: idx });
        declByName.set(decl.id.name, { stmtIndex: idx, kind: 'exp-fn', isExported: true });
        continue;
      }

      if (t.isVariableDeclaration(decl)) {
        if (decl.kind !== 'const') return null;
        for (const d of decl.declarations) {
          if (!t.isIdentifier(d.id) || !isPureExpression(d.init, t)) return null;
          declByName.set(d.id.name, { stmtIndex: idx, kind: 'exp-const', isExported: true });
        }
        continue;
      }

      if (
        (t.isTSInterfaceDeclaration(decl) || t.isTSTypeAliasDeclaration(decl)) &&
        decl.id
      ) {
        declByName.set(decl.id.name, { stmtIndex: idx, kind: 'type', isExported: true });
        continue;
      }

      return null; // Exported class or other unsupported construct
    }

    if (t.isFunctionDeclaration(stmt) && stmt.id) {
      declByName.set(stmt.id.name, { stmtIndex: idx, kind: 'priv-fn', isExported: false });
      continue;
    }

    if (t.isVariableDeclaration(stmt)) {
      if (stmt.kind !== 'const' || stmt.declarations.length !== 1) return null;
      const d = stmt.declarations[0];
      if (!t.isIdentifier(d.id) || !isPureExpression(d.init, t)) return null;
      declByName.set(d.id.name, { stmtIndex: idx, kind: 'priv-const', isExported: false });
      continue;
    }

    if (
      (t.isTSInterfaceDeclaration(stmt) || t.isTSTypeAliasDeclaration(stmt)) &&
      stmt.id
    ) {
      declByName.set(stmt.id.name, { stmtIndex: idx, kind: 'type', isExported: false });
      continue;
    }

    // Any class, default export, expression statement, loop, let/var, etc. -> not a pure utility file
    return null;
  }

  if (exportedFunctions.length < 2) return null;

  let hasMutableBinding = false;
  const refsByStmtIndex = new Map();
  const allBindings = new Set(declByName.keys());

  traverse(ast, {
    Program(programPath) {
      const programScope = programPath.scope;
      for (const [, binding] of Object.entries(programScope.bindings)) {
        if (!binding.constant && binding.kind !== 'module') {
          hasMutableBinding = true;
        }
      }

      programPath.get('body').forEach((stmtPath, idx) => {
        const refs = new Set();
        const stmtNode = stmtPath.node;
        const ownDecl = t.isExportNamedDeclaration(stmtNode)
          ? stmtNode.declaration
          : stmtNode;

        stmtPath.traverse({
          Identifier(idPath) {
            const name = idPath.node.name;
            if (!allBindings.has(name)) return;
            if (ownDecl && ownDecl.id === idPath.node) return;
            if (t.isImportDeclaration(stmtNode)) return;
            if (
              t.isVariableDeclarator(idPath.parentPath.node) &&
              idPath.parentPath.node.id === idPath.node
            ) {
              return;
            }

            if (idPath.isReferencedIdentifier()) {
              const b = idPath.scope.getBinding(name);
              if (!b || b.scope === programScope) {
                refs.add(name);
              }
            }
          },
          JSXIdentifier(jsxPath) {
            const name = jsxPath.node.name;
            if (!allBindings.has(name)) return;
            if (jsxPath.isReferencedIdentifier()) {
              const b = jsxPath.scope.getBinding(name);
              if (!b || b.scope === programScope) {
                refs.add(name);
              }
            }
          },
        });

        refsByStmtIndex.set(idx, refs);
      });
    },
  });

  if (hasMutableBinding) return null;

  return { importStmts, exportedFunctions, declByName, refsByStmtIndex };
}

function buildFilteredImports(importStmts, neededBindings, t) {
  const out = [];
  for (const stmt of importStmts) {
    const specs = stmt.specifiers.filter((s) => neededBindings.has(s.local.name));
    if (specs.length === 0) continue;
    const cloned = t.cloneNode(stmt, true);
    cloned.specifiers = specs.map((s) => t.cloneNode(s, true));
    delete cloned.comments;
    out.push(cloned);
  }
  return out;
}

function rewriteImportersAndCountRemaining(
  originalFile,
  movedMap,
  createdSet,
  api,
  project,
  fallbackIncludeExt
) {
  const { parse, print, traverse, t } = api;
  let remainingImporterCount = 0;

  for (const importerPath of project.allFiles) {
    if (importerPath === originalFile || createdSet.has(importerPath)) continue;
    const source = project.readFile(importerPath);
    if (!source) continue;
    if (!source.includes('import') && !source.includes('export')) continue;

    let ast;
    try {
      ast = parse(source, { filePath: importerPath });
    } catch {
      continue;
    }

    let mutated = false;
    let stillReferencesOriginal = false;
    const nextBody = [];

    for (const stmt of ast.program.body) {
      if (t.isImportDeclaration(stmt)) {
        const resolved = project.resolveImport(importerPath, stmt.source.value);
        if (resolved !== originalFile) {
          nextBody.push(stmt);
          continue;
        }

        if (
          stmt.specifiers.length === 0 ||
          stmt.specifiers.some(
            (s) => t.isImportNamespaceSpecifier(s) || t.isImportDefaultSpecifier(s)
          )
        ) {
          stillReferencesOriginal = true;
          nextBody.push(stmt);
          continue;
        }

        const includeExt = hasExplicitExtension(stmt.source.value)
          ? true
          : stmt.source.value.startsWith('.')
            ? false
            : fallbackIncludeExt;

        const staySpecs = [];
        const movedByFile = new Map();

        for (const spec of stmt.specifiers) {
          if (t.isImportSpecifier(spec)) {
            const impName = getSpecImportedName(spec, t);
            const destFile = movedMap.get(impName);
            if (destFile && destFile !== importerPath) {
              if (!movedByFile.has(destFile)) movedByFile.set(destFile, []);
              movedByFile.get(destFile).push(t.cloneNode(spec, true));
              continue;
            }
          }
          staySpecs.push(spec);
        }

        if (movedByFile.size === 0) {
          stillReferencesOriginal = true;
          nextBody.push(stmt);
          continue;
        }

        mutated = true;
        const replacements = [];
        if (staySpecs.length > 0) {
          stillReferencesOriginal = true;
          stmt.specifiers = staySpecs;
          replacements.push(stmt);
        }

        for (const [destFile, specs] of movedByFile.entries()) {
          const specStr = project.toImportPath(importerPath, destFile, includeExt);
          const impDecl = t.importDeclaration(specs, t.stringLiteral(specStr));
          if (stmt.importKind && stmt.importKind !== 'value') {
            impDecl.importKind = stmt.importKind;
          }
          if (replacements.length === 0 && stmt.comments) {
            impDecl.comments = stmt.comments;
          }
          replacements.push(impDecl);
        }

        nextBody.push(...replacements);
        continue;
      }

      if (t.isExportNamedDeclaration(stmt) && stmt.source && stmt.specifiers.length > 0) {
        const resolved = project.resolveImport(importerPath, stmt.source.value);
        if (resolved !== originalFile) {
          nextBody.push(stmt);
          continue;
        }

        const includeExt = hasExplicitExtension(stmt.source.value);
        const staySpecs = [];
        const movedByFile = new Map();

        for (const spec of stmt.specifiers) {
          if (t.isExportSpecifier(spec)) {
            const localName = getSpecLocalName(spec, t);
            const destFile = movedMap.get(localName);
            if (destFile && destFile !== importerPath) {
              if (!movedByFile.has(destFile)) movedByFile.set(destFile, []);
              movedByFile.get(destFile).push(t.cloneNode(spec, true));
              continue;
            }
          }
          staySpecs.push(spec);
        }

        if (movedByFile.size === 0) {
          stillReferencesOriginal = true;
          nextBody.push(stmt);
          continue;
        }

        mutated = true;
        if (staySpecs.length > 0) {
          stillReferencesOriginal = true;
          stmt.specifiers = staySpecs;
          nextBody.push(stmt);
        }
        for (const [destFile, specs] of movedByFile.entries()) {
          const specStr = project.toImportPath(importerPath, destFile, includeExt);
          nextBody.push(t.exportNamedDeclaration(null, specs, t.stringLiteral(specStr)));
        }
        continue;
      }

      if (t.isExportAllDeclaration(stmt)) {
        const resolved = project.resolveImport(importerPath, stmt.source.value);
        if (resolved === originalFile) {
          const includeExt = hasExplicitExtension(stmt.source.value);
          for (const destFile of movedMap.values()) {
            const specStr = project.toImportPath(importerPath, destFile, includeExt);
            nextBody.push(t.exportAllDeclaration(t.stringLiteral(specStr)));
          }
          mutated = true;
          // If originalFile keeps exports, keep original export *; checked by caller if needed,
          // so only delete original export * if all exports moved out:
          // Here we check whether staySpecs exist via movedMap size later; keep safe by checking if original still has exports:
          continue;
        }
      }

      nextBody.push(stmt);
    }

    // Check dynamic `import('./utils.js')`
    if (source.includes('import(')) {
      traverse(ast, {
        ImportExpression(p) {
          if (t.isStringLiteral(p.node.source)) {
            const resolved = project.resolveImport(importerPath, p.node.source.value);
            if (resolved === originalFile) {
              stillReferencesOriginal = true;
            }
          }
        },
        CallExpression(p) {
          if (t.isImport(p.node.callee) && t.isStringLiteral(p.node.arguments[0])) {
            const resolved = project.resolveImport(importerPath, p.node.arguments[0].value);
            if (resolved === originalFile) {
              stillReferencesOriginal = true;
            }
          }
        },
      });
    }

    if (mutated) {
      ast.program.body = nextBody;
      project.writeFile(importerPath, print(ast, {}, source));
    }

    if (stillReferencesOriginal) {
      remainingImporterCount++;
    }
  }

  return remainingImporterCount;
}

export default {
  name: 'one-function-per-file',
  description:
    'Splits pure multi-function utility modules into dedicated single-function files, updating imports and removing emptied buckets',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    keepBarrel: false,
  },

  setup({ options = {}, api, project }) {
    const { parse, print, traverse, t } = api;
    const keepBarrel = Boolean(options.keepBarrel);
    const candidateFiles = [...project.allFiles];

    for (const filePath of candidateFiles) {
      const ext = path.extname(filePath);
      const dir = path.dirname(filePath);
      const stem = path.basename(filePath, ext);
      if (SKIP_STEM_PATTERNS.test(stem)) continue;

      const source = project.readFile(filePath);
      if (!source || (source.match(/\bfunction\b/g) || []).length < 2) continue;

      let ast;
      try {
        ast = parse(source, { filePath });
      } catch {
        continue;
      }

      const analysis = analyzeUtilityFile(ast, traverse, t);
      if (!analysis) continue;

      const { importStmts, exportedFunctions, declByName, refsByStmtIndex } = analysis;
      const includeExt = inferIncludeExtension(ast, t, options, project);
      const body = ast.program.body;

      // Compute transitive local dependencies of each local declaration
      function getTransitiveLocalDeps(startName) {
        const info = declByName.get(startName);
        if (!info || info.kind === 'import') return new Set();
        const visited = new Set();
        const queue = [...(refsByStmtIndex.get(info.stmtIndex) ?? [])];
        while (queue.length > 0) {
          const dep = queue.shift();
          if (dep === startName || visited.has(dep)) continue;
          const dInfo = declByName.get(dep);
          if (!dInfo || dInfo.kind === 'import') continue;
          visited.add(dep);
          for (const next of refsByStmtIndex.get(dInfo.stmtIndex) ?? []) {
            if (!visited.has(next)) queue.push(next);
          }
        }
        return visited;
      }

      const transitiveDeps = new Map();
      for (const name of declByName.keys()) {
        transitiveDeps.set(name, getTransitiveLocalDeps(name));
      }

      // Identify functions eligible to move to `<dir>/<fnName><ext>`
      const candidateMoves = [];
      for (const fn of exportedFunctions) {
        if (fn.name === stem) continue;
        const destPath = path.join(dir, `${fn.name}${ext}`);
        if (project.fileExists(destPath)) continue;

        // Skip if mutually recursive with any other local declaration
        const myDeps = transitiveDeps.get(fn.name) ?? new Set();
        let inMutualCycle = false;
        for (const dep of myDeps) {
          if (transitiveDeps.get(dep)?.has(fn.name)) {
            inMutualCycle = true;
            break;
          }
        }
        if (inMutualCycle) continue;

        candidateMoves.push({ ...fn, destPath });
      }

      if (candidateMoves.length === 0) continue;

      const moveByName = new Map(candidateMoves.map((m) => [m.name, m]));
      const movedFnIndices = new Set(candidateMoves.map((m) => m.stmtIndex));

      // Partition unexported private declarations (`priv-fn`, `priv-const`, unexported `type`):
      // If referenced by only 1 moved function (and nothing remaining), move exclusively with it;
      // if referenced by 2+ moved functions (or remaining + moved), export from original file (unless circular).
      const exclusiveByMovedFn = new Map(candidateMoves.map((m) => [m.name, []]));
      const exclusiveStmtIndices = new Set();

      for (const [declName, info] of declByName.entries()) {
        if (info.isExported || info.kind === 'import') continue;

        const usersInMoved = candidateMoves.filter((m) =>
          transitiveDeps.get(m.name)?.has(declName)
        );
        if (usersInMoved.length === 0) continue;

        let usedByStayingExport = false;
        for (const [otherName, otherInfo] of declByName.entries()) {
          if (!otherInfo.isExported || moveByName.has(otherName)) continue;
          if (transitiveDeps.get(otherName)?.has(declName)) {
            usedByStayingExport = true;
            break;
          }
        }

        if (!usedByStayingExport && usersInMoved.length === 1) {
          exclusiveByMovedFn.get(usersInMoved[0].name).push({
            name: declName,
            stmtIndex: info.stmtIndex,
          });
          exclusiveStmtIndices.add(info.stmtIndex);
        }
      }

      // Check cycle safety if any moved function depends on something remaining in original file
      // while something remaining in original file ALSO depends on a moved function
      const tempRemoved = new Set([...movedFnIndices, ...exclusiveStmtIndices]);
      const stayingRefs = new Set();
      body.forEach((stmt, idx) => {
        if (tempRemoved.has(idx) || t.isImportDeclaration(stmt)) return;
        for (const r of refsByStmtIndex.get(idx) ?? []) {
          stayingRefs.add(r);
        }
      });

      const finalMoves = candidateMoves.filter((m) => {
        const excSet = new Set((exclusiveByMovedFn.get(m.name) ?? []).map((h) => h.name));
        const dependsOnOriginal = Array.from(transitiveDeps.get(m.name) ?? []).some(
          (d) => !moveByName.has(d) && !excSet.has(d)
        );
        if (dependsOnOriginal && stayingRefs.has(m.name)) {
          return false;
        }
        if (dependsOnOriginal && keepBarrel) {
          // If keepBarrel is true, `utils.js` will re-export `m.name` from `./m.js`, so `m.js` importing `./utils.js` would create a cycle!
          return false;
        }
        return true;
      });

      if (finalMoves.length === 0) continue;

      const finalMoveByName = new Map(finalMoves.map((m) => [m.name, m]));
      const finalRemovedIndices = new Set();
      const sharedToExport = new Set();

      for (const m of finalMoves) {
        finalRemovedIndices.add(m.stmtIndex);
        for (const h of exclusiveByMovedFn.get(m.name) ?? []) {
          finalRemovedIndices.add(h.stmtIndex);
        }
      }

      for (const m of finalMoves) {
        const excSet = new Set((exclusiveByMovedFn.get(m.name) ?? []).map((h) => h.name));
        for (const dep of transitiveDeps.get(m.name) ?? []) {
          if (finalMoveByName.has(dep) || excSet.has(dep)) continue;
          const info = declByName.get(dep);
          if (info && !info.isExported && info.kind !== 'import') {
            sharedToExport.add(dep);
          }
        }
      }

      const movedSymbolMap = new Map();
      const createdSet = new Set();

      // Create each single-function module
      for (const m of finalMoves) {
        movedSymbolMap.set(m.name, m.destPath);
        createdSet.add(m.destPath);

        const exclusiveHelpers = (exclusiveByMovedFn.get(m.name) ?? []).sort(
          (a, b) => a.stmtIndex - b.stmtIndex
        );
        const excSet = new Set(exclusiveHelpers.map((h) => h.name));

        const directExtImports = new Set();
        const directSiblingMoves = new Set();
        const directOrigImports = new Set();

        const stmtsInNewFile = [...exclusiveHelpers.map((h) => h.stmtIndex), m.stmtIndex];
        for (const sIdx of stmtsInNewFile) {
          for (const ref of refsByStmtIndex.get(sIdx) ?? []) {
            if (ref === m.name || excSet.has(ref)) continue;
            const info = declByName.get(ref);
            if (!info) continue;
            if (info.kind === 'import') {
              directExtImports.add(ref);
            } else if (finalMoveByName.has(ref)) {
              directSiblingMoves.add(ref);
            } else {
              directOrigImports.add(ref);
            }
          }
        }

        const newBody = [];
        newBody.push(...buildFilteredImports(importStmts, directExtImports, t));

        if (directOrigImports.size > 0) {
          const origSpec = project.toImportPath(m.destPath, filePath, includeExt);
          const specs = Array.from(directOrigImports).map((sym) =>
            t.importSpecifier(t.identifier(sym), t.identifier(sym))
          );
          newBody.push(t.importDeclaration(specs, t.stringLiteral(origSpec)));
        }

        for (const sibName of directSiblingMoves) {
          const sibMove = finalMoveByName.get(sibName);
          const sibSpec = project.toImportPath(m.destPath, sibMove.destPath, includeExt);
          newBody.push(
            t.importDeclaration(
              [t.importSpecifier(t.identifier(sibName), t.identifier(sibName))],
              t.stringLiteral(sibSpec)
            )
          );
        }

        for (const h of exclusiveHelpers) {
          newBody.push(t.cloneNode(body[h.stmtIndex], true));
        }
        newBody.push(t.cloneNode(body[m.stmtIndex], true));

        const newAst = t.file(t.program(newBody));
        const printed = print(newAst, {}, source).trimEnd() + '\n';
        project.createFile(m.destPath, printed);
      }

      // Rewrite importers across project.allFiles
      const remainingImporterCount = rewriteImportersAndCountRemaining(
        filePath,
        movedSymbolMap,
        createdSet,
        api,
        project,
        includeExt
      );

      // Determine what remains in the original file
      const remainingNonImportIndices = [];
      const finalRemainingRefs = new Set();

      body.forEach((stmt, idx) => {
        if (finalRemovedIndices.has(idx) || t.isImportDeclaration(stmt) || t.isEmptyStatement(stmt)) {
          return;
        }
        // Unexported helper that is no longer referenced by anything remaining and not sharedToExport -> drop too!
        let declName = null;
        if (t.isFunctionDeclaration(stmt) && stmt.id) declName = stmt.id.name;
        else if (t.isVariableDeclaration(stmt) && t.isIdentifier(stmt.declarations[0]?.id)) {
          declName = stmt.declarations[0].id.name;
        } else if (
          (t.isTSInterfaceDeclaration(stmt) || t.isTSTypeAliasDeclaration(stmt)) &&
          stmt.id
        ) {
          declName = stmt.id.name;
        }

        if (declName && !sharedToExport.has(declName)) {
          // Check if any remaining exported declaration transitively needs `declName`
          let neededByStaying = false;
          for (const [expName, expInfo] of declByName.entries()) {
            if (!expInfo.isExported || finalMoveByName.has(expName)) continue;
            if (transitiveDeps.get(expName)?.has(declName)) {
              neededByStaying = true;
              break;
            }
          }
          if (!neededByStaying) return;
        }

        remainingNonImportIndices.push(idx);
        for (const r of refsByStmtIndex.get(idx) ?? []) {
          finalRemainingRefs.add(r);
        }
      });

      const nothingRemainsInOriginal = remainingNonImportIndices.length === 0;

      if (nothingRemainsInOriginal && !keepBarrel && remainingImporterCount === 0) {
        project.deleteFile(filePath);
        continue;
      }

      // Otherwise update original file (either keeping remaining items, or turning into barrel re-exports)
      const updatedBody = [];

      if (!nothingRemainsInOriginal) {
        const keepIdxSet = new Set(remainingNonImportIndices);
        let lastImportIdx = 0;

        body.forEach((stmt, idx) => {
          if (t.isImportDeclaration(stmt)) {
            const specs = stmt.specifiers.filter((s) => finalRemainingRefs.has(s.local.name));
            if (specs.length === 0) return;
            stmt.specifiers = specs;
            updatedBody.push(stmt);
            lastImportIdx = updatedBody.length;
            return;
          }

          if (!keepIdxSet.has(idx)) return;

          let declName = null;
          if (t.isFunctionDeclaration(stmt) && stmt.id) declName = stmt.id.name;
          else if (t.isVariableDeclaration(stmt) && t.isIdentifier(stmt.declarations[0]?.id)) {
            declName = stmt.declarations[0].id.name;
          } else if (
            (t.isTSInterfaceDeclaration(stmt) || t.isTSTypeAliasDeclaration(stmt)) &&
            stmt.id
          ) {
            declName = stmt.id.name;
          }

          if (declName && sharedToExport.has(declName)) {
            const exported = t.exportNamedDeclaration(stmt, []);
            if (stmt.comments) {
              exported.comments = stmt.comments;
              delete stmt.comments;
            }
            updatedBody.push(exported);
            return;
          }

          updatedBody.push(stmt);
        });

        const neededSiblingImports = [];
        for (const m of finalMoves) {
          if (finalRemainingRefs.has(m.name)) {
            const specStr = project.toImportPath(filePath, m.destPath, includeExt);
            neededSiblingImports.push(
              t.importDeclaration(
                [t.importSpecifier(t.identifier(m.name), t.identifier(m.name))],
                t.stringLiteral(specStr)
              )
            );
          }
        }
        if (neededSiblingImports.length > 0) {
          updatedBody.splice(lastImportIdx, 0, ...neededSiblingImports);
        }
      }

      if (keepBarrel || (nothingRemainsInOriginal && remainingImporterCount > 0)) {
        for (const m of finalMoves) {
          const specStr = project.toImportPath(filePath, m.destPath, includeExt);
          updatedBody.push(
            t.exportNamedDeclaration(
              null,
              [t.exportSpecifier(t.identifier(m.name), t.identifier(m.name))],
              t.stringLiteral(specStr)
            )
          );
        }
      }

      ast.program.body = updatedBody;
      project.writeFile(filePath, print(ast, {}, source));
    }
  },

  transform({ source }) {
    return source;
  },
};
