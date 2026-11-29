import path from 'node:path';

/**
 * Codemod: lit-barrel-tag-imports
 *
 * Replaces side-effect barrel imports (`import '../components/index.js'`) with direct
 * side-effect imports (`import '../components/my-button.js'`) for only the custom elements
 * actually rendered inside `html\`...\`` templates in each file. Also ensures mixed barrels
 * (`import { sharedStyles } from '../components/index.js'`) retain explicit component
 * registration imports when `<my-button>` is rendered.
 */

const SUPPORTED_EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];
const CUSTOM_ELEMENT_TAG_RE = /<([a-z][a-z0-9]*-[a-z0-9-]*)(?=[\s/>]|$)/gi;

function isRelativeSpecifier(specifier) {
  return typeof specifier === 'string' && (specifier.startsWith('./') || specifier.startsWith('../'));
}

function resolveModulePath(fromFile, specifier, project) {
  if (!isRelativeSpecifier(specifier) || !project) return null;

  const baseAbs = path.resolve(path.dirname(fromFile), specifier);

  // 1. Exact path match
  if (project.fileExists(baseAbs)) return baseAbs;

  // 2. TypeScript NodeNext `.js` -> `.ts` / `.tsx` / `.mts` resolution
  if (specifier.endsWith('.js')) {
    const stem = baseAbs.slice(0, -3);
    for (const tsExt of ['.ts', '.tsx', '.mts']) {
      if (project.fileExists(stem + tsExt)) return stem + tsExt;
    }
  } else if (specifier.endsWith('.mjs')) {
    const stem = baseAbs.slice(0, -4);
    if (project.fileExists(stem + '.mts')) return stem + '.mts';
  }

  // 3. Append supported extensions
  for (const ext of SUPPORTED_EXTENSIONS) {
    if (project.fileExists(baseAbs + ext)) return baseAbs + ext;
  }

  // 4. Directory index resolution
  for (const ext of SUPPORTED_EXTENSIONS) {
    const idx = path.join(baseAbs, `index${ext}`);
    if (project.fileExists(idx)) return idx;
  }

  return null;
}

function formatImportPath(fromFile, toFile, originalSpecifier, options, env) {
  let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join('/');

  const defaultExt = env?.flavor === 'typescript' ? false : true;
  const includeExtension =
    typeof options.includeExtension === 'boolean' ? options.includeExtension : defaultExt;

  if (!includeExtension) {
    if (originalSpecifier?.endsWith('.js') && (rel.endsWith('.ts') || rel.endsWith('.tsx'))) {
      rel = rel.replace(/\.tsx?$/, '.js');
    } else {
      for (const ext of SUPPORTED_EXTENSIONS) {
        if (rel.endsWith(ext)) {
          rel = rel.slice(0, -ext.length);
          break;
        }
      }
    }
  } else if (originalSpecifier?.endsWith('.js') && (rel.endsWith('.ts') || rel.endsWith('.tsx'))) {
    rel = rel.replace(/\.tsx?$/, '.js');
  }

  if (!rel.startsWith('./') && !rel.startsWith('../')) {
    rel = `./${rel}`;
  }
  return rel;
}

function extractStaticString(node, t) {
  if (!node) return null;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function isCustomElementsDefineCall(node, t) {
  if (!t.isCallExpression(node) || node.arguments.length < 1) return false;
  const callee = node.callee;
  if (!t.isMemberExpression(callee) || callee.computed) return false;
  if (!t.isIdentifier(callee.property, { name: 'define' })) return false;

  const obj = callee.object;
  if (t.isIdentifier(obj, { name: 'customElements' })) return true;
  if (
    t.isMemberExpression(obj) &&
    !obj.computed &&
    t.isIdentifier(obj.property, { name: 'customElements' }) &&
    t.isIdentifier(obj.object) &&
    (obj.object.name === 'window' || obj.object.name === 'globalThis' || obj.object.name === 'self')
  ) {
    return true;
  }
  return false;
}

function extractDecoratorTagNames(decorators, t, outSet) {
  if (!Array.isArray(decorators)) return;
  for (const dec of decorators) {
    const expr = dec.expression;
    if (!t.isCallExpression(expr) || expr.arguments.length < 1) continue;
    const callee = expr.callee;
    const isCustomElementDec =
      t.isIdentifier(callee, { name: 'customElement' }) ||
      (t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'customElement' }));
    if (!isCustomElementDec) continue;

    const tag = extractStaticString(expr.arguments[0], t);
    if (tag && tag.includes('-')) {
      outSet.add(tag.toLowerCase());
    }
  }
}

function isHtmlTag(tag, t) {
  if (t.isIdentifier(tag)) return tag.name === 'html';
  if (t.isMemberExpression(tag) && !tag.computed && t.isIdentifier(tag.property)) {
    return tag.property.name === 'html';
  }
  return false;
}

function expressionIsPureValue(expr, t) {
  if (!expr) return true;
  if (
    t.isStringLiteral(expr) ||
    t.isNumericLiteral(expr) ||
    t.isBooleanLiteral(expr) ||
    t.isNullLiteral(expr) ||
    t.isBigIntLiteral(expr) ||
    t.isRegExpLiteral(expr) ||
    t.isIdentifier(expr) ||
    t.isArrowFunctionExpression(expr) ||
    t.isFunctionExpression(expr) ||
    t.isTemplateLiteral(expr)
  ) {
    return true;
  }
  // Allow Lit `css\`...\`` / `html\`...\`` / `unsafeCSS(...)` pure style/template expressions in mixed barrels
  if (t.isTaggedTemplateExpression(expr)) {
    if (
      t.isIdentifier(expr.tag) &&
      (expr.tag.name === 'css' || expr.tag.name === 'html' || expr.tag.name === 'svg')
    ) {
      return true;
    }
  }
  if (t.isArrayExpression(expr)) {
    return expr.elements.every((el) => !el || (!t.isSpreadElement(el) && expressionIsPureValue(el, t)));
  }
  if (t.isObjectExpression(expr)) {
    return expr.properties.every((prop) => {
      if (t.isObjectMethod(prop)) return true;
      if (t.isObjectProperty(prop) && !prop.computed) {
        return expressionIsPureValue(prop.value, t);
      }
      return false;
    });
  }
  return false;
}

function topLevelStatementHasUnknownSideEffects(stmt, t) {
  if (
    t.isEmptyStatement(stmt) ||
    t.isFunctionDeclaration(stmt) ||
    t.isTSInterfaceDeclaration?.(stmt) ||
    t.isTSTypeAliasDeclaration?.(stmt) ||
    t.isTSDeclareFunction?.(stmt) ||
    t.isTSModuleDeclaration?.(stmt)
  ) {
    return false;
  }

  if (t.isClassDeclaration(stmt)) {
    // Decorators other than `@customElement` could have unknown side effects; simple classes do not
    if (stmt.decorators && stmt.decorators.length > 0) {
      const tempSet = new Set();
      extractDecoratorTagNames(stmt.decorators, t, tempSet);
      return tempSet.size === 0;
    }
    return false;
  }

  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.some((d) => !expressionIsPureValue(d.init, t));
  }

  if (t.isExportAllDeclaration(stmt)) {
    return false;
  }

  if (t.isExportNamedDeclaration(stmt)) {
    if (!stmt.declaration) return false;
    return topLevelStatementHasUnknownSideEffects(stmt.declaration, t);
  }

  if (t.isExportDefaultDeclaration(stmt)) {
    const decl = stmt.declaration;
    if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) {
      return topLevelStatementHasUnknownSideEffects(decl, t);
    }
    return !expressionIsPureValue(decl, t);
  }

  if (t.isExpressionStatement(stmt) && isCustomElementsDefineCall(stmt.expression, t)) {
    return false;
  }

  return true;
}

function getCaches(project) {
  let tagMap = project.cache.get('lit:tagMap');
  if (!tagMap) {
    tagMap = new Map();
    project.cache.set('lit:tagMap', tagMap);
  }

  let fileInfoMap = project.cache.get('lit:fileInfo');
  if (!fileInfoMap) {
    fileInfoMap = new Map();
    project.cache.set('lit:fileInfo', fileInfoMap);
  }

  return { tagMap, fileInfoMap };
}

function analyzeLitFile(absPath, api, project) {
  const { tagMap, fileInfoMap } = getCaches(project);
  if (fileInfoMap.has(absPath)) {
    return fileInfoMap.get(absPath);
  }

  const source = project.readFile(absPath);
  if (source == null) {
    fileInfoMap.set(absPath, null);
    return null;
  }

  const { parse, traverse, t } = api;
  let ast;
  try {
    ast = parse(source, { filePath: absPath });
  } catch {
    fileInfoMap.set(absPath, null);
    return null;
  }

  const definedTags = new Set();
  const childModules = new Set();
  let hasUnknownSideEffects = false;

  // Inspect custom element registrations anywhere in the module
  traverse(ast, {
    CallExpression(p) {
      if (isCustomElementsDefineCall(p.node, t)) {
        const tag = extractStaticString(p.node.arguments[0], t);
        if (tag && tag.includes('-')) {
          definedTags.add(tag.toLowerCase());
        }
      }
    },
    ClassDeclaration(p) {
      extractDecoratorTagNames(p.node.decorators, t, definedTags);
    },
    ClassExpression(p) {
      extractDecoratorTagNames(p.node.decorators, t, definedTags);
    },
    ExportNamedDeclaration(p) {
      extractDecoratorTagNames(p.node.decorators, t, definedTags);
    },
    ExportDefaultDeclaration(p) {
      extractDecoratorTagNames(p.node.decorators, t, definedTags);
    },
  });

  for (const tag of definedTags) {
    if (!tagMap.has(tag)) {
      tagMap.set(tag, absPath);
    }
  }

  for (const stmt of ast.program.body) {
    if (t.isImportDeclaration(stmt)) {
      if (stmt.importKind === 'type') continue;
      const specValue = stmt.source.value;
      if (isRelativeSpecifier(specValue)) {
        const target = resolveModulePath(absPath, specValue, project);
        if (target) {
          childModules.add(target);
        } else if (stmt.specifiers.length === 0) {
          // Unresolved relative side-effect import: treat conservatively
          hasUnknownSideEffects = true;
        }
      } else if (stmt.specifiers.length === 0) {
        // Bare side-effect import (e.g. `import '@ungap/custom-elements'` or CSS/polyfill)
        hasUnknownSideEffects = true;
      }
      continue;
    }

    if (t.isExportAllDeclaration(stmt)) {
      if (stmt.exportKind === 'type') continue;
      const specValue = stmt.source.value;
      if (isRelativeSpecifier(specValue)) {
        const target = resolveModulePath(absPath, specValue, project);
        if (target) childModules.add(target);
      }
      continue;
    }

    if (t.isExportNamedDeclaration(stmt) && stmt.source) {
      if (stmt.exportKind === 'type') continue;
      const specValue = stmt.source.value;
      if (isRelativeSpecifier(specValue)) {
        const target = resolveModulePath(absPath, specValue, project);
        if (target) childModules.add(target);
      }
      continue;
    }

    if (topLevelStatementHasUnknownSideEffects(stmt, t)) {
      hasUnknownSideEffects = true;
    }
  }

  const info = {
    filePath: absPath,
    definedTags,
    childModules,
    hasUnknownSideEffects,
  };
  fileInfoMap.set(absPath, info);
  return info;
}

function indexProjectLitElements({ api, project }) {
  if (!project) return;
  getCaches(project);
  const files = project.allFiles ?? [];
  for (const filePath of files) {
    analyzeLitFile(filePath, api, project);
  }
}

/**
 * Collect all `tagName -> definingFilePath` registrations reachable from `entryPath`.
 */
function getTransitiveTagDefinitions(entryPath, api, project, visited = new Set()) {
  const result = new Map();
  if (visited.has(entryPath)) return result;
  visited.add(entryPath);

  const info = analyzeLitFile(entryPath, api, project);
  if (!info) return result;

  const { tagMap } = getCaches(project);
  for (const tag of info.definedTags) {
    result.set(tag, tagMap.get(tag) ?? entryPath);
  }

  for (const childPath of info.childModules) {
    const childTags = getTransitiveTagDefinitions(childPath, api, project, visited);
    for (const [tag, defPath] of childTags.entries()) {
      if (!result.has(tag)) {
        result.set(tag, defPath);
      }
    }
  }

  return result;
}

/**
 * Check whether a non-component module (and any intermediate non-component modules it loads)
 * executes unknown non-component side effects.
 */
function barrelTreeHasUnknownSideEffects(modulePath, api, project, visited = new Set()) {
  if (visited.has(modulePath)) return false;
  visited.add(modulePath);

  const info = analyzeLitFile(modulePath, api, project);
  if (!info) return true;

  // Once we reach an actual custom element definition file, its runtime registration is accounted for
  if (info.definedTags.size > 0) return false;

  if (info.hasUnknownSideEffects) return true;

  for (const childPath of info.childModules) {
    if (barrelTreeHasUnknownSideEffects(childPath, api, project, visited)) {
      return true;
    }
  }

  return false;
}

function extractRenderedCustomElements(ast, traverse, t) {
  const usedTags = [];
  const seen = new Set();

  traverse(ast, {
    TaggedTemplateExpression(p) {
      if (!isHtmlTag(p.node.tag, t)) return;
      const joinedRaw = p.node.quasi.quasis.map((q) => q.value.raw).join(' ');
      const withoutComments = joinedRaw.replace(/<!--[\s\S]*?-->/g, ' ');

      CUSTOM_ELEMENT_TAG_RE.lastIndex = 0;
      let match;
      while ((match = CUSTOM_ELEMENT_TAG_RE.exec(withoutComments)) !== null) {
        const tag = match[1].toLowerCase();
        if (!seen.has(tag)) {
          seen.add(tag);
          usedTags.push(tag);
        }
      }
    },
  });

  return usedTags;
}

export default {
  name: 'lit-barrel-tag-imports',
  description:
    'Replaces component barrel imports with direct side-effect imports for custom elements rendered in Lit html templates',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['lit'],
  defaultOptions: {
    removeUnusedComponentBarrels: true,
  },

  setup({ api, project }) {
    indexProjectLitElements({ api, project });
  },

  transform({ filePath, source, options = {}, api, project }) {
    if (!source.includes('import') || !project) return source;

    if (!project.cache.has('lit:tagMap')) {
      indexProjectLitElements({ api, project });
    }

    const { parse, print, traverse, t, env } = api;
    const ast = parse(source);
    const body = ast.program.body;

    // Collect all relative files already directly imported at runtime in this file
    const directlyImportedFiles = new Set();
    let hasRelativeImport = false;

    for (const stmt of body) {
      if (!t.isImportDeclaration(stmt) || stmt.importKind === 'type') continue;
      if (!isRelativeSpecifier(stmt.source.value)) continue;
      hasRelativeImport = true;
      const resolved = resolveModulePath(filePath, stmt.source.value, project);
      if (resolved) {
        directlyImportedFiles.add(resolved);
      }
    }

    if (!hasRelativeImport) return source;

    const usedTags = extractRenderedCustomElements(ast, traverse, t);
    const removeUnused = options.removeUnusedComponentBarrels !== false;

    const newBody = [];
    let mutated = false;
    let pendingLeadingComments = null;

    for (const stmt of body) {
      if (pendingLeadingComments && pendingLeadingComments.length > 0) {
        stmt.comments = [...pendingLeadingComments, ...(stmt.comments ?? [])];
        pendingLeadingComments = null;
      }

      if (
        !t.isImportDeclaration(stmt) ||
        stmt.importKind === 'type' ||
        !isRelativeSpecifier(stmt.source.value)
      ) {
        newBody.push(stmt);
        continue;
      }

      const origSpec = stmt.source.value;
      const resolvedTarget = resolveModulePath(filePath, origSpec, project);
      if (!resolvedTarget || resolvedTarget === filePath) {
        newBody.push(stmt);
        continue;
      }

      const targetInfo = analyzeLitFile(resolvedTarget, api, project);
      if (!targetInfo || targetInfo.definedTags.size > 0) {
        // Direct import of a component module (not a barrel)
        newBody.push(stmt);
        continue;
      }

      const barrelTags = getTransitiveTagDefinitions(resolvedTarget, api, project);

      // Case 1: Pure side-effect import `import '../components/index.js';`
      if (stmt.specifiers.length === 0) {
        if (
          barrelTags.size === 0 ||
          barrelTreeHasUnknownSideEffects(resolvedTarget, api, project)
        ) {
          newBody.push(stmt);
          continue;
        }

        const neededPaths = [];
        for (const tag of usedTags) {
          if (!barrelTags.has(tag)) continue;
          const definingFile = barrelTags.get(tag);
          if (
            definingFile &&
            definingFile !== filePath &&
            !directlyImportedFiles.has(definingFile)
          ) {
            directlyImportedFiles.add(definingFile);
            neededPaths.push(definingFile);
          }
        }

        if (neededPaths.length > 0) {
          mutated = true;
          const decls = neededPaths.map((defPath) =>
            t.importDeclaration(
              [],
              t.stringLiteral(formatImportPath(filePath, defPath, origSpec, options, env))
            )
          );
          if (decls.length === 1) {
            stmt.source = decls[0].source;
            decls[0] = stmt;
          } else if (stmt.comments && stmt.comments.length > 0) {
            decls[0].comments = stmt.comments;
          }
          newBody.push(...decls);
        } else if (removeUnused) {
          mutated = true;
          if (stmt.comments && stmt.comments.length > 0) {
            pendingLeadingComments = stmt.comments;
          }
        } else {
          newBody.push(stmt);
        }
        continue;
      }

      // Case 2: Mixed barrel value import `import { sharedStyles } from '../components/index.js';`
      newBody.push(stmt);
      if (barrelTags.size > 0 && usedTags.length > 0) {
        const neededPaths = [];
        for (const tag of usedTags) {
          if (!barrelTags.has(tag)) continue;
          const definingFile = barrelTags.get(tag);
          if (
            definingFile &&
            definingFile !== resolvedTarget &&
            definingFile !== filePath &&
            !directlyImportedFiles.has(definingFile)
          ) {
            directlyImportedFiles.add(definingFile);
            neededPaths.push(definingFile);
          }
        }

        if (neededPaths.length > 0) {
          mutated = true;
          for (const defPath of neededPaths) {
            newBody.push(
              t.importDeclaration(
                [],
                t.stringLiteral(formatImportPath(filePath, defPath, origSpec, options, env))
              )
            );
          }
        }
      }
    }

    if (!mutated) return source;

    ast.program.body = newBody;
    return print(ast, {}, source);
  },
};
