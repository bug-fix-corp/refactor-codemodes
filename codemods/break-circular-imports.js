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

function getSpecImportedName(spec, t) {
  return t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
}

function getSpecLocalName(spec, t) {
  return t.isIdentifier(spec.local) ? spec.local.name : spec.local.value;
}

function getRelativeImportTargets(filePath, ast, t, project) {
  const targets = new Set();
  for (const stmt of ast.program.body) {
    if (t.isImportDeclaration(stmt) || (t.isExportNamedDeclaration(stmt) && stmt.source) || t.isExportAllDeclaration(stmt)) {
      const resolved = project.resolveImport(filePath, stmt.source.value);
      if (resolved && resolved !== filePath) {
        targets.add(resolved);
      }
    }
  }
  return targets;
}

function analyzeDonorModule(filePath, ast, traverse, t, project) {
  const body = ast.program.body;
  const importInfoByLocal = new Map(); // localName -> { stmtIndex, stmt, resolvedTarget }
  const leafDecls = new Map(); // exportedName -> { stmtIndex, stmt }
  const allProgramBindings = new Set();
  const nonConstantBindings = new Set();

  body.forEach((stmt, idx) => {
    if (t.isImportDeclaration(stmt)) {
      const resolvedTarget = project.resolveImport(filePath, stmt.source.value);
      for (const spec of stmt.specifiers) {
        allProgramBindings.add(spec.local.name);
        importInfoByLocal.set(spec.local.name, {
          stmtIndex: idx,
          stmt,
          resolvedTarget,
        });
      }
      return;
    }

    const decl =
      t.isExportNamedDeclaration(stmt) || t.isExportDefaultDeclaration(stmt)
        ? stmt.declaration
        : stmt;

    if (decl) {
      if (
        (t.isFunctionDeclaration(decl) ||
          t.isClassDeclaration(decl) ||
          t.isTSInterfaceDeclaration(decl) ||
          t.isTSTypeAliasDeclaration(decl) ||
          t.isTSEnumDeclaration(decl)) &&
        decl.id
      ) {
        allProgramBindings.add(decl.id.name);
      } else if (t.isVariableDeclaration(decl)) {
        for (const idName of Object.keys(t.getBindingIdentifiers(decl))) {
          allProgramBindings.add(idName);
          if (decl.kind !== 'const') nonConstantBindings.add(idName);
        }
      }
    }

    // Standalone exported `function` or `const` candidate
    if (t.isExportNamedDeclaration(stmt) && !stmt.source && stmt.declaration) {
      const d = stmt.declaration;
      if (t.isFunctionDeclaration(d) && d.id) {
        leafDecls.set(d.id.name, { stmtIndex: idx, stmt });
      } else if (
        t.isVariableDeclaration(d) &&
        d.kind === 'const' &&
        d.declarations.length === 1 &&
        t.isIdentifier(d.declarations[0].id)
      ) {
        leafDecls.set(d.declarations[0].id.name, { stmtIndex: idx, stmt });
      }
    }
  });

  const refsByStmtIndex = new Map();

  traverse(ast, {
    Program(programPath) {
      const programScope = programPath.scope;
      for (const [name, binding] of Object.entries(programScope.bindings)) {
        allProgramBindings.add(name);
        if (!binding.constant && binding.kind !== 'module') {
          nonConstantBindings.add(name);
        }
      }

      programPath.get('body').forEach((stmtPath, idx) => {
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

  // Remove any leaf candidate whose binding was mutated
  for (const name of nonConstantBindings) {
    leafDecls.delete(name);
  }

  return { importInfoByLocal, leafDecls, refsByStmtIndex };
}

function tryPlanExtraction(fileA, fileB, parsedA, parsedB, importGraph, api, project) {
  const { traverse, t } = api;
  const astB = parsedB.ast;

  // 1. Inspect how `fileB` imports from `fileA`
  const requestedSymbols = new Set();

  for (const stmt of astB.program.body) {
    if (t.isImportDeclaration(stmt)) {
      const resolved = project.resolveImport(fileB, stmt.source.value);
      if (resolved !== fileA) continue;
      if (stmt.specifiers.length === 0) return null; // Side-effect import

      for (const spec of stmt.specifiers) {
        if (!t.isImportSpecifier(spec)) return null; // Default or namespace import
        const impName = getSpecImportedName(spec, t);
        if (impName === 'default') return null;
        requestedSymbols.add(impName);
      }
    } else if (t.isExportNamedDeclaration(stmt) && stmt.source) {
      const resolved = project.resolveImport(fileB, stmt.source.value);
      if (resolved !== fileA) continue;
      for (const spec of stmt.specifiers) {
        if (!t.isExportSpecifier(spec)) return null;
        const localName = getSpecLocalName(spec, t);
        if (localName === 'default') return null;
        requestedSymbols.add(localName);
      }
    } else if (t.isExportAllDeclaration(stmt)) {
      const resolved = project.resolveImport(fileB, stmt.source.value);
      if (resolved === fileA) return null;
    }
  }

  if (requestedSymbols.size === 0) return null;

  // Reject if `fileB` dynamically imports `fileA`
  if (parsedB.source.includes('import(')) {
    let hasDynamicImportToA = false;
    traverse(astB, {
      ImportExpression(p) {
        if (t.isStringLiteral(p.node.source)) {
          if (project.resolveImport(fileB, p.node.source.value) === fileA) {
            hasDynamicImportToA = true;
            p.stop();
          }
        }
      },
      CallExpression(p) {
        if (t.isImport(p.node.callee) && t.isStringLiteral(p.node.arguments[0])) {
          if (project.resolveImport(fileB, p.node.arguments[0].value) === fileA) {
            hasDynamicImportToA = true;
            p.stop();
          }
        }
      },
    });
    if (hasDynamicImportToA) return null;
  }

  // 2. Verify all requested symbols in `fileA` are pure standalone leaf `function`/`const` exports
  const donor = analyzeDonorModule(fileA, parsedA.ast, traverse, t, project);
  const extractedSymbols = new Set();
  const neededImportsFromA = new Set();
  const queue = [...requestedSymbols];

  while (queue.length > 0) {
    const sym = queue.shift();
    if (extractedSymbols.has(sym)) continue;

    const declEntry = donor.leafDecls.get(sym);
    if (!declEntry) return null; // Not a standalone exported function or const in `fileA`

    extractedSymbols.add(sym);
    const refs = donor.refsByStmtIndex.get(declEntry.stmtIndex) ?? new Set();

    for (const ref of refs) {
      if (ref === sym) continue;

      if (donor.importInfoByLocal.has(ref)) {
        const impInfo = donor.importInfoByLocal.get(ref);
        if (impInfo.resolvedTarget === fileB) {
          return null; // References `fileB` -> not a cycle-breaking leaf!
        }
        // Guard against creating a new cycle via a third module that imports `fileA` or `fileB`
        if (impInfo.resolvedTarget) {
          const thirdTargets = importGraph.get(impInfo.resolvedTarget);
          if (thirdTargets && (thirdTargets.has(fileA) || thirdTargets.has(fileB))) {
            return null;
          }
        }
        neededImportsFromA.add(ref);
        continue;
      }

      if (donor.leafDecls.has(ref)) {
        if (!extractedSymbols.has(ref)) queue.push(ref);
        continue;
      }

      // References unexported state or non-leaf declaration in `fileA`!
      return null;
    }
  }

  return {
    fileA,
    fileB,
    extractedSymbols,
    neededImportsFromA,
    donor,
  };
}

function chooseSharedFilePath(fileA, fileB, project) {
  const dir = path.dirname(fileA);
  const ext = path.extname(fileA);
  const aStem = path.basename(fileA, ext);
  const bStem = path.basename(fileB, ext);

  const primary = path.join(dir, `${aStem}-${bStem}.shared${ext}`);
  if (!project.fileExists(primary)) return primary;

  for (let i = 2; i <= 20; i++) {
    const candidate = path.join(dir, `${aStem}-${bStem}-${i}.shared${ext}`);
    if (!project.fileExists(candidate)) return candidate;
  }
  return null;
}

export default {
  name: 'break-circular-imports',
  description:
    'Detects 2-file circular imports and extracts shared leaf functions and constants into a .shared module',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {
    reExportFromOriginal: false,
  },

  setup({ options = {}, api, project }) {
    const { parse, print, t } = api;

    function parseFile(fp) {
      const source = project.readFile(fp);
      if (!source) return null;
      try {
        return { source, ast: parse(source, { filePath: fp }) };
      } catch {
        return null;
      }
    }

    // Build initial relative import graph across all files
    const initialFiles = [...project.allFiles];
    const importGraph = new Map();
    for (const fp of initialFiles) {
      const parsed = parseFile(fp);
      if (!parsed) continue;
      importGraph.set(fp, getRelativeImportTargets(fp, parsed.ast, t, project));
    }

    // Collect unordered 2-file cycles `(p1, p2)` where `p1 < p2`
    const cyclePairs = [];
    for (let i = 0; i < initialFiles.length; i++) {
      const p1 = initialFiles[i];
      const edges1 = importGraph.get(p1);
      if (!edges1) continue;
      for (let j = i + 1; j < initialFiles.length; j++) {
        const p2 = initialFiles[j];
        if (!edges1.has(p2)) continue;
        const edges2 = importGraph.get(p2);
        if (edges2 && edges2.has(p1)) {
          cyclePairs.push([p1, p2]);
        }
      }
    }

    if (cyclePairs.length === 0) return;

    for (const [p1, p2] of cyclePairs) {
      const parsed1 = parseFile(p1);
      const parsed2 = parseFile(p2);
      if (!parsed1 || !parsed2) continue;

      const liveEdges1 = getRelativeImportTargets(p1, parsed1.ast, t, project);
      const liveEdges2 = getRelativeImportTargets(p2, parsed2.ast, t, project);
      if (!liveEdges1.has(p2) || !liveEdges2.has(p1)) continue;

      importGraph.set(p1, liveEdges1);
      importGraph.set(p2, liveEdges2);

      const plan =
        tryPlanExtraction(p1, p2, parsed1, parsed2, importGraph, api, project) ??
        tryPlanExtraction(p2, p1, parsed2, parsed1, importGraph, api, project);

      if (!plan) continue;

      const { fileA, fileB, extractedSymbols, neededImportsFromA, donor } = plan;
      const parsedA = fileA === p1 ? parsed1 : parsed2;
      const parsedB = fileB === p1 ? parsed1 : parsed2;

      const sharedPath = chooseSharedFilePath(fileA, fileB, project);
      if (!sharedPath) continue;

      const includeExtA = inferIncludeExtension(parsedA.ast, t, options, project);
      const includeExtB = inferIncludeExtension(parsedB.ast, t, options, project);

      // 1. Construct `<aStem>-<bStem>.shared<ext>`
      const sharedBody = [];
      const bodyA = parsedA.ast.program.body;
      const extractedIndices = new Set();

      // Copy needed imports from `fileA`
      for (const stmt of bodyA) {
        if (!t.isImportDeclaration(stmt) || stmt.specifiers.length === 0) continue;
        const specs = stmt.specifiers.filter((s) => neededImportsFromA.has(s.local.name));
        if (specs.length === 0) continue;

        const clonedImp = t.cloneNode(stmt, true);
        clonedImp.specifiers = specs.map((s) => t.cloneNode(s, true));
        delete clonedImp.comments;

        if (stmt.source.value.startsWith('./') || stmt.source.value.startsWith('../')) {
          const resolvedImp = project.resolveImport(fileA, stmt.source.value);
          if (resolvedImp) {
            const useExt = hasExplicitExtension(stmt.source.value);
            clonedImp.source = t.stringLiteral(
              project.toImportPath(sharedPath, resolvedImp, useExt)
            );
          }
        }
        sharedBody.push(clonedImp);
      }

      // Copy extracted `export function` / `export const` declarations in lexical order
      const orderedSymbols = [];
      bodyA.forEach((stmt, idx) => {
        for (const [sym, entry] of donor.leafDecls.entries()) {
          if (entry.stmtIndex === idx && extractedSymbols.has(sym)) {
            extractedIndices.add(idx);
            orderedSymbols.push(sym);
            sharedBody.push(t.cloneNode(stmt, true));
          }
        }
      });

      const sharedAst = t.file(t.program(sharedBody));
      const sharedContent = print(sharedAst, {}, parsedA.source).trimEnd() + '\n';
      project.createFile(sharedPath, sharedContent);

      // 2. Rewrite `fileB` so its imports from `fileA` now point to `sharedPath` (breaking `fileB -> fileA`!)
      for (const stmt of parsedB.ast.program.body) {
        if (t.isImportDeclaration(stmt) || (t.isExportNamedDeclaration(stmt) && stmt.source)) {
          const resolved = project.resolveImport(fileB, stmt.source.value);
          if (resolved === fileA) {
            const useExt = hasExplicitExtension(stmt.source.value)
              ? true
              : stmt.source.value.startsWith('.')
                ? false
                : includeExtB;
            stmt.source = t.stringLiteral(project.toImportPath(fileB, sharedPath, useExt));
          }
        }
      }
      project.writeFile(fileB, print(parsedB.ast, {}, parsedB.source));

      // 3. Check external importers across `project.allFiles` & detect if any namespace import targets `fileA`
      let hasNamespaceConsumerOfA = false;
      for (const otherPath of project.allFiles) {
        if (otherPath === fileA || otherPath === fileB || otherPath === sharedPath) continue;
        const otherSource = project.readFile(otherPath);
        if (!otherSource || (!otherSource.includes('import') && !otherSource.includes('export'))) {
          continue;
        }
        const otherParsed = parseFile(otherPath);
        if (!otherParsed) continue;

        let otherMutated = false;
        const nextOtherBody = [];

        for (const stmt of otherParsed.ast.program.body) {
          if (t.isImportDeclaration(stmt)) {
            const resolved = project.resolveImport(otherPath, stmt.source.value);
            if (resolved !== fileA) {
              nextOtherBody.push(stmt);
              continue;
            }
            if (stmt.specifiers.some((s) => t.isImportNamespaceSpecifier(s))) {
              hasNamespaceConsumerOfA = true;
              nextOtherBody.push(stmt);
              continue;
            }

            const useExt = hasExplicitExtension(stmt.source.value)
              ? true
              : stmt.source.value.startsWith('.')
                ? false
                : includeExtA;

            const staySpecs = [];
            const sharedSpecs = [];
            for (const spec of stmt.specifiers) {
              if (t.isImportSpecifier(spec) && extractedSymbols.has(getSpecImportedName(spec, t))) {
                sharedSpecs.push(t.cloneNode(spec, true));
              } else {
                staySpecs.push(spec);
              }
            }

            if (sharedSpecs.length === 0) {
              nextOtherBody.push(stmt);
              continue;
            }

            otherMutated = true;
            const sharedSpecStr = project.toImportPath(otherPath, sharedPath, useExt);

            if (staySpecs.length === 0) {
              stmt.specifiers = sharedSpecs;
              stmt.source = t.stringLiteral(sharedSpecStr);
              nextOtherBody.push(stmt);
            } else {
              stmt.specifiers = staySpecs;
              nextOtherBody.push(stmt);
              const extraImp = t.importDeclaration(sharedSpecs, t.stringLiteral(sharedSpecStr));
              if (stmt.importKind && stmt.importKind !== 'value') {
                extraImp.importKind = stmt.importKind;
              }
              nextOtherBody.push(extraImp);
            }
            continue;
          }

          if (t.isExportNamedDeclaration(stmt) && stmt.source && stmt.specifiers.length > 0) {
            const resolved = project.resolveImport(otherPath, stmt.source.value);
            if (resolved !== fileA) {
              nextOtherBody.push(stmt);
              continue;
            }

            const useExt = hasExplicitExtension(stmt.source.value);
            const staySpecs = [];
            const sharedSpecs = [];

            for (const spec of stmt.specifiers) {
              if (t.isExportSpecifier(spec) && extractedSymbols.has(getSpecLocalName(spec, t))) {
                sharedSpecs.push(t.cloneNode(spec, true));
              } else {
                staySpecs.push(spec);
              }
            }

            if (sharedSpecs.length === 0) {
              nextOtherBody.push(stmt);
              continue;
            }

            otherMutated = true;
            const sharedSpecStr = project.toImportPath(otherPath, sharedPath, useExt);
            if (staySpecs.length > 0) {
              stmt.specifiers = staySpecs;
              nextOtherBody.push(stmt);
            }
            nextOtherBody.push(
              t.exportNamedDeclaration(null, sharedSpecs, t.stringLiteral(sharedSpecStr))
            );
            continue;
          }

          if (t.isExportAllDeclaration(stmt)) {
            const resolved = project.resolveImport(otherPath, stmt.source.value);
            if (resolved === fileA) {
              nextOtherBody.push(stmt);
              const useExt = hasExplicitExtension(stmt.source.value);
              const sharedSpecStr = project.toImportPath(otherPath, sharedPath, useExt);
              nextOtherBody.push(t.exportAllDeclaration(t.stringLiteral(sharedSpecStr)));
              otherMutated = true;
              continue;
            }
          }

          nextOtherBody.push(stmt);
        }

        if (otherMutated) {
          otherParsed.ast.program.body = nextOtherBody;
          project.writeFile(otherPath, print(otherParsed.ast, {}, otherParsed.source));
        }
      }

      // 4. Update `fileA`: remove extracted leaf symbols, prune orphaned imports, and import from `sharedPath` if still used locally
      const remainingRefsInA = new Set();
      bodyA.forEach((stmt, idx) => {
        if (extractedIndices.has(idx) || t.isImportDeclaration(stmt)) return;
        for (const r of donor.refsByStmtIndex.get(idx) ?? []) {
          remainingRefsInA.add(r);
        }
      });

      const updatedBodyA = [];
      let lastImportPosA = 0;

      bodyA.forEach((stmt, idx) => {
        if (extractedIndices.has(idx)) return;

        if (t.isImportDeclaration(stmt) && stmt.specifiers.length > 0) {
          const nextSpecs = stmt.specifiers.filter((spec) => {
            const localName = spec.local.name;
            if (neededImportsFromA.has(localName) && !remainingRefsInA.has(localName)) {
              return false;
            }
            return true;
          });
          if (nextSpecs.length === 0) return;
          stmt.specifiers = nextSpecs;
          updatedBodyA.push(stmt);
          lastImportPosA = updatedBodyA.length;
          return;
        }

        updatedBodyA.push(stmt);
      });

      const locallyUsedShared = orderedSymbols.filter((sym) => remainingRefsInA.has(sym));
      const sharedFromASpec = project.toImportPath(fileA, sharedPath, includeExtA);

      if (locallyUsedShared.length > 0) {
        const impSpecs = locallyUsedShared.map((sym) =>
          t.importSpecifier(t.identifier(sym), t.identifier(sym))
        );
        updatedBodyA.splice(
          lastImportPosA,
          0,
          t.importDeclaration(impSpecs, t.stringLiteral(sharedFromASpec))
        );
      }

      if (options.reExportFromOriginal || hasNamespaceConsumerOfA) {
        const expSpecs = orderedSymbols.map((sym) =>
          t.exportSpecifier(t.identifier(sym), t.identifier(sym))
        );
        updatedBodyA.push(
          t.exportNamedDeclaration(null, expSpecs, t.stringLiteral(sharedFromASpec))
        );
      }

      parsedA.ast.program.body = updatedBodyA;
      project.writeFile(fileA, print(parsedA.ast, {}, parsedA.source));

      // Refresh importGraph for modified files
      importGraph.set(sharedPath, getRelativeImportTargets(sharedPath, sharedAst, t, project));
      importGraph.set(fileA, getRelativeImportTargets(fileA, parsedA.ast, t, project));
      importGraph.set(fileB, getRelativeImportTargets(fileB, parsedB.ast, t, project));
    }
  },

  transform({ source }) {
    return source;
  },
};
