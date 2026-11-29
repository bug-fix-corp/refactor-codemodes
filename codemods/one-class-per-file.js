import path from 'node:path';

const RESOLVABLE_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];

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

function isPureConstInitializer(node, t) {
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
    return isPureConstInitializer(node.argument, t);
  }
  if (t.isBinaryExpression(node) || t.isLogicalExpression(node)) {
    return isPureConstInitializer(node.left, t) && isPureConstInitializer(node.right, t);
  }
  if (t.isTemplateLiteral(node)) {
    return node.expressions.every((e) => isPureConstInitializer(e, t));
  }
  if (t.isArrayExpression(node)) {
    return node.elements.every((el) =>
      !el ? true : t.isSpreadElement(el) ? isPureConstInitializer(el.argument, t) : isPureConstInitializer(el, t)
    );
  }
  if (t.isObjectExpression(node)) {
    return node.properties.every((prop) => {
      if (t.isObjectProperty(prop)) {
        const keyOk = !prop.computed || isPureConstInitializer(prop.key, t);
        return keyOk && isPureConstInitializer(prop.value, t);
      }
      return false;
    });
  }
  if (t.isTSAsExpression(node) || t.isTSTypeAssertion(node) || t.isTSSatisfiesExpression(node)) {
    return isPureConstInitializer(node.expression, t);
  }
  return false;
}

function getSpecImportedName(spec, t) {
  return t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
}

function getSpecExportedName(spec, t) {
  return t.isIdentifier(spec.exported) ? spec.exported.name : spec.exported.value;
}

function getSpecLocalName(spec, t) {
  return t.isIdentifier(spec.local) ? spec.local.name : spec.local.value;
}

function collectProgramRefsByStmt(ast, traverse, t) {
  let programScope = null;
  const allProgramBindings = new Set();
  const mutableBindings = new Set();
  const refsByStmtIndex = new Map();

  for (const stmt of ast.program.body) {
    if (t.isImportDeclaration(stmt)) {
      for (const s of stmt.specifiers) {
        allProgramBindings.add(s.local.name);
      }
    }
    const decl =
      t.isExportNamedDeclaration(stmt) || t.isExportDefaultDeclaration(stmt)
        ? stmt.declaration
        : stmt;
    if (!decl) continue;
    if (
      (t.isClassDeclaration(decl) ||
        t.isFunctionDeclaration(decl) ||
        t.isTSInterfaceDeclaration(decl) ||
        t.isTSTypeAliasDeclaration(decl) ||
        t.isTSEnumDeclaration(decl)) &&
      decl.id
    ) {
      allProgramBindings.add(decl.id.name);
    } else if (t.isVariableDeclaration(decl)) {
      const ids = t.getBindingIdentifiers(decl);
      for (const name of Object.keys(ids)) {
        allProgramBindings.add(name);
        if (decl.kind !== 'const') {
          mutableBindings.add(name);
        }
      }
    }
  }

  traverse(ast, {
    Program(programPath) {
      programScope = programPath.scope;
      for (const [name, binding] of Object.entries(programScope.bindings)) {
        allProgramBindings.add(name);
        if (!binding.constant && binding.kind !== 'module') {
          mutableBindings.add(name);
        }
      }

      const bodyPaths = programPath.get('body');
      bodyPaths.forEach((stmtPath, idx) => {
        const refs = new Set();
        const stmtNode = stmtPath.node;

        if (t.isExportNamedDeclaration(stmtNode) && !stmtNode.source && !stmtNode.declaration) {
          for (const spec of stmtNode.specifiers) {
            if (t.isExportSpecifier(spec) && t.isIdentifier(spec.local)) {
              refs.add(spec.local.name);
            }
          }
        } else if (t.isExportDefaultDeclaration(stmtNode) && t.isIdentifier(stmtNode.declaration)) {
          refs.add(stmtNode.declaration.name);
        }

        const ownDecl =
          t.isExportNamedDeclaration(stmtNode) || t.isExportDefaultDeclaration(stmtNode)
            ? stmtNode.declaration
            : stmtNode;

        stmtPath.traverse({
          Identifier(idPath) {
            const name = idPath.node.name;
            if (!allProgramBindings.has(name)) return;
            if (ownDecl && ownDecl.id === idPath.node) return;
            if (t.isImportDeclaration(stmtNode)) return;

            if (idPath.isReferencedIdentifier()) {
              const b = idPath.scope.getBinding(name);
              if (!b || b.scope === programScope) {
                refs.add(name);
              }
            }
          },
          JSXIdentifier(jsxPath) {
            const name = jsxPath.node.name;
            if (!allProgramBindings.has(name)) return;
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

  return { allProgramBindings, mutableBindings, refsByStmtIndex };
}

function buildFilteredImportsForNeededBindings(importStmts, neededBindings, t) {
  const out = [];
  for (const stmt of importStmts) {
    if (stmt.specifiers.length === 0) continue;
    const keptSpecs = stmt.specifiers.filter((s) => neededBindings.has(s.local.name));
    if (keptSpecs.length === 0) continue;
    const cloned = t.cloneNode(stmt, true);
    cloned.specifiers = keptSpecs.map((s) => t.cloneNode(s, true));
    delete cloned.comments;
    out.push(cloned);
  }
  return out;
}

function rewriteImportersForMovedSymbols(
  originalFile,
  movedMap, // symbolName -> newAbsPath
  api,
  project,
  fallbackIncludeExt
) {
  const { parse, print, t } = api;
  const createdValues = new Set(movedMap.values());

  for (const importerPath of project.allFiles) {
    if (importerPath === originalFile || createdValues.has(importerPath)) continue;
    const source = project.readFile(importerPath);
    if (!source || (!source.includes('import') && !source.includes('export'))) continue;

    let ast;
    try {
      ast = parse(source, { filePath: importerPath });
    } catch {
      continue;
    }

    let mutated = false;
    const nextBody = [];

    for (const stmt of ast.program.body) {
      if (
        t.isImportDeclaration(stmt) &&
        stmt.specifiers.length > 0 &&
        !stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s))
      ) {
        const resolved = project.resolveImport(importerPath, stmt.source.value);
        if (resolved !== originalFile) {
          nextBody.push(stmt);
          continue;
        }

        const includeExt = hasExplicitExtension(stmt.source.value)
          ? true
          : stmt.source.value.startsWith('.')
            ? false
            : fallbackIncludeExt;

        const staySpecs = [];
        const movedByFile = new Map(); // newAbsPath -> ImportSpecifier[]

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
          nextBody.push(stmt);
          continue;
        }

        mutated = true;
        const replacements = [];
        if (staySpecs.length > 0) {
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
          nextBody.push(stmt);
          continue;
        }

        mutated = true;
        if (staySpecs.length > 0) {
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
          nextBody.push(stmt);
          const includeExt = hasExplicitExtension(stmt.source.value);
          const uniqueFiles = Array.from(new Set(movedMap.values()));
          for (const destFile of uniqueFiles) {
            const specStr = project.toImportPath(importerPath, destFile, includeExt);
            nextBody.push(t.exportAllDeclaration(t.stringLiteral(specStr)));
          }
          mutated = true;
          continue;
        }
      }

      nextBody.push(stmt);
    }

    if (mutated) {
      ast.program.body = nextBody;
      project.writeFile(importerPath, print(ast, {}, source));
    }
  }
}

export default {
  name: 'one-class-per-file',
  description:
    'Splits modules exporting multiple classes into dedicated single-class files and rewrites project imports',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  setup({ options = {}, api, project }) {
    const { parse, print, traverse, t } = api;
    const candidateFiles = [...project.allFiles];

    // Check if any file is namespace-imported (`import * as ns from './models.js'`), in which case skip splitting
    const namespaceImportedFiles = new Set();
    for (const fp of candidateFiles) {
      const content = project.readFile(fp);
      if (!content || !content.includes('*')) continue;
      try {
        const ast = parse(content, { filePath: fp });
        for (const stmt of ast.program.body) {
          if (
            t.isImportDeclaration(stmt) &&
            stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s))
          ) {
            const resolved = project.resolveImport(fp, stmt.source.value);
            if (resolved) namespaceImportedFiles.add(resolved);
          }
        }
      } catch {
        // ignore
      }
    }

    for (const filePath of candidateFiles) {
      if (namespaceImportedFiles.has(filePath)) continue;
      const source = project.readFile(filePath);
      if (!source || (source.match(/\bclass\b/g) || []).length < 2) continue;

      let ast;
      try {
        ast = parse(source, { filePath });
      } catch {
        continue;
      }

      const body = ast.program.body;
      const exportedClasses = [];
      const importStmts = [];
      const declByName = new Map(); // name -> { stmtIndex, kind, isExported, isDefault }
      const specExportedNames = new Set();

      for (const stmt of body) {
        if (t.isExportNamedDeclaration(stmt) && !stmt.source && !stmt.declaration) {
          for (const spec of stmt.specifiers) {
            if (t.isExportSpecifier(spec)) {
              specExportedNames.add(getSpecLocalName(spec, t));
            }
          }
        }
      }

      body.forEach((stmt, idx) => {
        if (t.isImportDeclaration(stmt)) {
          importStmts.push(stmt);
          for (const spec of stmt.specifiers) {
            declByName.set(spec.local.name, {
              stmtIndex: idx,
              kind: 'import',
              isExported: false,
              isDefault: false,
            });
          }
          return;
        }

        if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
          const decl = stmt.declaration;
          if (t.isClassDeclaration(decl) && decl.id) {
            exportedClasses.push({ name: decl.id.name, stmtIndex: idx, isDefault: false });
            declByName.set(decl.id.name, {
              stmtIndex: idx,
              kind: 'class',
              isExported: true,
              isDefault: false,
            });
          } else if (t.isFunctionDeclaration(decl) && decl.id) {
            declByName.set(decl.id.name, {
              stmtIndex: idx,
              kind: 'fn',
              isExported: true,
              isDefault: false,
            });
          } else if (t.isVariableDeclaration(decl)) {
            const pure =
              decl.kind === 'const' &&
              decl.declarations.every((d) => isPureConstInitializer(d.init, t));
            for (const name of Object.keys(t.getBindingIdentifiers(decl))) {
              declByName.set(name, {
                stmtIndex: idx,
                kind: pure ? 'pure-const' : 'impure-var',
                isExported: true,
                isDefault: false,
              });
            }
          }
          return;
        }

        if (t.isExportDefaultDeclaration(stmt)) {
          const decl = stmt.declaration;
          if (t.isClassDeclaration(decl) && decl.id) {
            exportedClasses.push({ name: decl.id.name, stmtIndex: idx, isDefault: true });
            declByName.set(decl.id.name, {
              stmtIndex: idx,
              kind: 'class',
              isExported: true,
              isDefault: true,
            });
          }
          return;
        }

        if (t.isClassDeclaration(stmt) && stmt.id) {
          const exportedViaSpec = specExportedNames.has(stmt.id.name);
          declByName.set(stmt.id.name, {
            stmtIndex: idx,
            kind: 'private-class',
            isExported: exportedViaSpec,
            isDefault: false,
          });
          return;
        }

        if (t.isFunctionDeclaration(stmt) && stmt.id) {
          const exportedViaSpec = specExportedNames.has(stmt.id.name);
          declByName.set(stmt.id.name, {
            stmtIndex: idx,
            kind: 'fn',
            isExported: exportedViaSpec,
            isDefault: false,
          });
          return;
        }

        if (t.isVariableDeclaration(stmt)) {
          const pure =
            stmt.kind === 'const' &&
            stmt.declarations.every((d) => isPureConstInitializer(d.init, t)) &&
            stmt.declarations.length === 1 &&
            t.isIdentifier(stmt.declarations[0].id);
          for (const name of Object.keys(t.getBindingIdentifiers(stmt))) {
            declByName.set(name, {
              stmtIndex: idx,
              kind: pure ? 'pure-const' : 'impure-var',
              isExported: specExportedNames.has(name),
              isDefault: false,
            });
          }
        }
      });

      if (exportedClasses.length < 2) continue;

      const ext = path.extname(filePath);
      const dir = path.dirname(filePath);
      const stem = path.basename(filePath, ext);
      const includeExt = inferIncludeExtension(ast, t, options, project);

      let primary =
        exportedClasses.find((c) => c.name === stem) ??
        exportedClasses.find((c) => c.name.toLowerCase() === stem.toLowerCase()) ??
        exportedClasses.find((c) => c.isDefault) ??
        exportedClasses[0];

      const secondaryCandidates = exportedClasses.filter(
        (c) => c !== primary && !c.isDefault
      );
      if (secondaryCandidates.length === 0) continue;

      const { mutableBindings, refsByStmtIndex } = collectProgramRefsByStmt(ast, traverse, t);

      // Compute transitive closure of local declarations needed by a given statement index
      function analyzeCandidate(clsInfo) {
        const destPath = path.join(dir, `${clsInfo.name}${ext}`);
        if (project.fileExists(destPath)) return null;

        const visited = new Set([clsInfo.name]);
        const queue = [...(refsByStmtIndex.get(clsInfo.stmtIndex) ?? [])];
        const neededImports = new Set();
        const neededLocalDecls = new Set();

        while (queue.length > 0) {
          const dep = queue.shift();
          if (visited.has(dep)) continue;
          visited.add(dep);

          if (mutableBindings.has(dep)) return null;
          const info = declByName.get(dep);
          if (!info) continue;

          if (info.kind === 'import') {
            neededImports.add(dep);
            continue;
          }

          if (info.kind === 'impure-var' || info.kind === 'private-class') {
            if (!info.isExported) return null;
          }

          neededLocalDecls.add(dep);
          for (const nextDep of refsByStmtIndex.get(info.stmtIndex) ?? []) {
            if (!visited.has(nextDep)) queue.push(nextDep);
          }
        }

        return {
          ...clsInfo,
          destPath,
          neededImports,
          neededLocalDecls,
        };
      }

      const validSplits = [];
      for (const cand of secondaryCandidates) {
        const plan = analyzeCandidate(cand);
        if (plan) validSplits.push(plan);
      }
      if (validSplits.length === 0) continue;

      // Ensure splitting does not create circular imports with the remaining file or between split classes
      const splitNames = new Set(validSplits.map((s) => s.name));
      const removedClassStmtIndices = new Set(validSplits.map((s) => s.stmtIndex));

      // Check which unexported pure functions are referenced ONLY by a single split class
      const exclusiveHelpersByClass = new Map(validSplits.map((s) => [s.name, []]));
      const exclusiveHelperStmtIndices = new Set();
      const sharedHelpersToExport = new Set();

      for (const [declName, info] of declByName.entries()) {
        if (info.isExported || info.kind !== 'fn') continue;

        const referencingSplits = validSplits.filter((s) => s.neededLocalDecls.has(declName));
        if (referencingSplits.length === 0) continue;

        // Is this helper referenced by any statement remaining in original file?
        let usedByRemaining = false;
        body.forEach((_, idx) => {
          if (removedClassStmtIndices.has(idx) || idx === info.stmtIndex) return;
          const refs = refsByStmtIndex.get(idx);
          if (refs && refs.has(declName)) {
            // Check if idx itself is an unexported helper only used by that split class
            usedByRemaining = true;
          }
        });

        if (!usedByRemaining && referencingSplits.length === 1) {
          exclusiveHelpersByClass.get(referencingSplits[0].name).push({
            name: declName,
            stmtIndex: info.stmtIndex,
          });
          exclusiveHelperStmtIndices.add(info.stmtIndex);
        } else {
          sharedHelpersToExport.add(declName);
        }
      }

      // Check remaining file references to split classes -> avoid creating `orig <-> split` cycles
      const allRemovedIndices = new Set([
        ...removedClassStmtIndices,
        ...exclusiveHelperStmtIndices,
      ]);
      const remainingRefs = new Set();
      body.forEach((_, idx) => {
        if (allRemovedIndices.has(idx)) return;
        for (const r of refsByStmtIndex.get(idx) ?? []) {
          remainingRefs.add(r);
        }
      });

      const cycleSafeSplits = validSplits.filter((split) => {
        const exclusiveSet = new Set(
          (exclusiveHelpersByClass.get(split.name) ?? []).map((h) => h.name)
        );
        const dependsOnOriginal = Array.from(split.neededLocalDecls).some(
          (d) => !splitNames.has(d) && !exclusiveSet.has(d)
        );
        if (dependsOnOriginal && remainingRefs.has(split.name)) {
          return false;
        }
        // Also avoid mutual cycles between two split classes
        for (const other of validSplits) {
          if (
            other !== split &&
            split.neededLocalDecls.has(other.name) &&
            other.neededLocalDecls.has(split.name)
          ) {
            return false;
          }
        }
        return true;
      });

      if (cycleSafeSplits.length === 0) continue;

      const finalSplitByName = new Map(cycleSafeSplits.map((s) => [s.name, s]));
      const finalRemovedIndices = new Set();
      const finalSharedExports = new Set();

      for (const split of cycleSafeSplits) {
        finalRemovedIndices.add(split.stmtIndex);
        for (const h of exclusiveHelpersByClass.get(split.name) ?? []) {
          finalRemovedIndices.add(h.stmtIndex);
        }
      }

      for (const split of cycleSafeSplits) {
        const exclusiveSet = new Set(
          (exclusiveHelpersByClass.get(split.name) ?? []).map((h) => h.name)
        );
        for (const dep of split.neededLocalDecls) {
          if (finalSplitByName.has(dep) || exclusiveSet.has(dep)) continue;
          const info = declByName.get(dep);
          if (info && !info.isExported) {
            if (info.kind === 'fn' || info.kind === 'pure-const') {
              finalSharedExports.add(dep);
            }
          }
        }
      }

      // Recompute references remaining in original file after final removals
      const finalRemainingRefs = new Set();
      body.forEach((stmt, idx) => {
        if (finalRemovedIndices.has(idx) || t.isImportDeclaration(stmt)) return;
        for (const r of refsByStmtIndex.get(idx) ?? []) {
          finalRemainingRefs.add(r);
        }
      });

      const movedSymbolMap = new Map();

      // Create each new class file
      for (const split of cycleSafeSplits) {
        movedSymbolMap.set(split.name, split.destPath);
        const exclusiveHelpers = (exclusiveHelpersByClass.get(split.name) ?? []).sort(
          (a, b) => a.stmtIndex - b.stmtIndex
        );
        const exclusiveSet = new Set(exclusiveHelpers.map((h) => h.name));

        // Direct references of `split` + its moved exclusive helpers
        const directExternalImports = new Set();
        const directSiblingSplitImports = new Set();
        const directOrigNamedImports = new Set();
        let needsOrigDefaultName = null;

        const stmtsInNewFile = [
          ...exclusiveHelpers.map((h) => h.stmtIndex),
          split.stmtIndex,
        ];
        for (const sIdx of stmtsInNewFile) {
          for (const ref of refsByStmtIndex.get(sIdx) ?? []) {
            if (ref === split.name || exclusiveSet.has(ref)) continue;
            const info = declByName.get(ref);
            if (!info) continue;
            if (info.kind === 'import') {
              directExternalImports.add(ref);
            } else if (finalSplitByName.has(ref)) {
              directSiblingSplitImports.add(ref);
            } else if (info.isDefault) {
              needsOrigDefaultName = ref;
            } else {
              directOrigNamedImports.add(ref);
            }
          }
        }

        const newProgramBody = [];

        // 1. Filtered original imports
        newProgramBody.push(
          ...buildFilteredImportsForNeededBindings(importStmts, directExternalImports, t)
        );

        // 2. Imports from original file if needed
        if (needsOrigDefaultName || directOrigNamedImports.size > 0) {
          const origSpecs = [];
          if (needsOrigDefaultName) {
            origSpecs.push(t.importDefaultSpecifier(t.identifier(needsOrigDefaultName)));
          }
          for (const sym of directOrigNamedImports) {
            origSpecs.push(t.importSpecifier(t.identifier(sym), t.identifier(sym)));
          }
          const origImportSpec = project.toImportPath(split.destPath, filePath, includeExt);
          newProgramBody.push(t.importDeclaration(origSpecs, t.stringLiteral(origImportSpec)));
        }

        // 3. Imports from sibling split classes if needed
        for (const sibName of directSiblingSplitImports) {
          const sibSplit = finalSplitByName.get(sibName);
          const sibSpec = project.toImportPath(split.destPath, sibSplit.destPath, includeExt);
          newProgramBody.push(
            t.importDeclaration(
              [t.importSpecifier(t.identifier(sibName), t.identifier(sibName))],
              t.stringLiteral(sibSpec)
            )
          );
        }

        // 4. Exclusive private helpers
        for (const h of exclusiveHelpers) {
          newProgramBody.push(t.cloneNode(body[h.stmtIndex], true));
        }

        // 5. Exported class declaration
        newProgramBody.push(t.cloneNode(body[split.stmtIndex], true));

        const newFileAst = t.file(t.program(newProgramBody));
        const printed = print(newFileAst, {}, source).trimEnd() + '\n';
        project.createFile(split.destPath, printed);
      }

      // Update original file: remove moved items, prune orphaned imports, export shared helpers, import split class if referenced
      const movedUsedImports = new Set();
      for (const sIdx of finalRemovedIndices) {
        for (const r of refsByStmtIndex.get(sIdx) ?? []) {
          if (declByName.get(r)?.kind === 'import') {
            movedUsedImports.add(r);
          }
        }
      }

      const updatedOrigBody = [];
      let lastImportInsertPos = 0;

      body.forEach((stmt, idx) => {
        if (finalRemovedIndices.has(idx)) return;

        if (t.isImportDeclaration(stmt) && stmt.specifiers.length > 0) {
          const nextSpecs = stmt.specifiers.filter((spec) => {
            const localName = spec.local.name;
            if (movedUsedImports.has(localName) && !finalRemainingRefs.has(localName)) {
              return false;
            }
            return true;
          });
          if (nextSpecs.length === 0) return;
          stmt.specifiers = nextSpecs;
          updatedOrigBody.push(stmt);
          lastImportInsertPos = updatedOrigBody.length;
          return;
        }

        if (
          (t.isFunctionDeclaration(stmt) && stmt.id && finalSharedExports.has(stmt.id.name)) ||
          (t.isVariableDeclaration(stmt) &&
            stmt.declarations.length === 1 &&
            t.isIdentifier(stmt.declarations[0].id) &&
            finalSharedExports.has(stmt.declarations[0].id.name))
        ) {
          const exported = t.exportNamedDeclaration(stmt, []);
          if (stmt.comments) {
            exported.comments = stmt.comments;
            delete stmt.comments;
          }
          updatedOrigBody.push(exported);
          return;
        }

        updatedOrigBody.push(stmt);
      });

      // If remaining original file references a split class, import it cleanly
      const extraOrigImports = [];
      for (const split of cycleSafeSplits) {
        if (finalRemainingRefs.has(split.name)) {
          const specStr = project.toImportPath(filePath, split.destPath, includeExt);
          extraOrigImports.push(
            t.importDeclaration(
              [t.importSpecifier(t.identifier(split.name), t.identifier(split.name))],
              t.stringLiteral(specStr)
            )
          );
        }
      }
      if (extraOrigImports.length > 0) {
        updatedOrigBody.splice(lastImportInsertPos, 0, ...extraOrigImports);
      }

      ast.program.body = updatedOrigBody;
      project.writeFile(filePath, print(ast, {}, source));

      // Update all external importers across project.allFiles
      rewriteImportersForMovedSymbols(filePath, movedSymbolMap, api, project, includeExt);
    }
  },

  transform({ source }) {
    return source;
  },
};
