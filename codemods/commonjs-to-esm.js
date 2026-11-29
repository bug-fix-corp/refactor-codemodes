/**
 * Codemod: commonjs-to-esm
 *
 * Safely converts top-level CommonJS `require(...)` calls and `module.exports` / `exports.*`
 * assignments into ES module `import` and `export` statements.
 * Bails out cleanly if a file uses `require`, `module`, or `exports` dynamically or conditionally.
 */

function getStaticRequireSource(node, t) {
  if (!t.isCallExpression(node)) return null;
  if (!t.isIdentifier(node.callee, { name: 'require' })) return null;
  if (node.arguments.length !== 1) return null;
  const arg = node.arguments[0];
  if (t.isStringLiteral(arg)) return arg.value;
  if (t.isTemplateLiteral(arg) && arg.expressions.length === 0) {
    return arg.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function isModuleExportsNode(node, t) {
  return (
    t.isMemberExpression(node) &&
    !node.computed &&
    t.isIdentifier(node.object, { name: 'module' }) &&
    t.isIdentifier(node.property, { name: 'exports' })
  );
}

function getNamedExportsAssignmentTarget(lhs, t) {
  if (!t.isMemberExpression(lhs) || lhs.computed || !t.isIdentifier(lhs.property)) {
    return null;
  }
  if (t.isIdentifier(lhs.object, { name: 'exports' })) {
    return lhs.property.name;
  }
  if (isModuleExportsNode(lhs.object, t)) {
    return lhs.property.name;
  }
  return null;
}

function containsThisExpression(node, t) {
  if (!node || typeof node !== 'object') return false;
  if (t.isThisExpression(node) || t.isSuper(node)) return true;
  if (
    t.isFunctionDeclaration(node) ||
    t.isFunctionExpression(node) ||
    t.isObjectMethod(node) ||
    t.isClassMethod(node) ||
    t.isClassPrivateMethod(node)
  ) {
    return false;
  }
  const keys = t.VISITOR_KEYS[node.type] ?? [];
  for (const key of keys) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (containsThisExpression(item, t)) return true;
      }
    } else if (child && containsThisExpression(child, t)) {
      return true;
    }
  }
  return false;
}

function transferComments(fromNode, toNode) {
  if (fromNode.comments && fromNode.comments.length > 0) {
    toNode.comments = [...fromNode.comments, ...(toNode.comments ?? [])];
  }
}

export default {
  name: 'commonjs-to-esm',
  description: 'Convert safe top-level CommonJS require() and module.exports/exports to ES modules',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    unrollExportsObject: true,
  },

  transform({ filePath, source, options = {}, api }) {
    if (!source.includes('require') && !source.includes('exports')) {
      return source;
    }

    const unrollExportsObject = options.unrollExportsObject !== false;
    const { parse, print, traverse, t } = api;

    let ast;
    try {
      ast = parse(source, { filePath });
    } catch {
      return source;
    }

    let programScope = null;
    let hasExistingDefaultExport = false;
    traverse(ast, {
      Program(p) {
        programScope = p.scope;
      },
      ExportDefaultDeclaration() {
        hasExistingDefaultExport = true;
      },
    });
    if (!programScope) return source;

    const body = ast.program.body;
    const allowedRequireCalls = new Set();
    const allowedModuleIdentifiers = new Set();
    const allowedExportsIdentifiers = new Set();

    let moduleExportsWholeCount = 0;
    const namedExportsAssigned = new Set();

    // Pass 1: Identify convertible top-level statements and mark their AST nodes as allowed
    for (const stmt of body) {
      // 1a. Standalone `require('./side-effect');`
      if (t.isExpressionStatement(stmt)) {
        const expr = stmt.expression;
        if (getStaticRequireSource(expr, t) !== null && !programScope.hasBinding('require')) {
          allowedRequireCalls.add(expr);
          continue;
        }

        // 1b. Top-level `module.exports = expr` or `exports.foo = val` / `module.exports.foo = val`
        if (t.isAssignmentExpression(expr) && expr.operator === '=') {
          const lhs = expr.left;
          if (isModuleExportsNode(lhs, t) && !programScope.hasBinding('module')) {
            moduleExportsWholeCount++;
            allowedModuleIdentifiers.add(lhs.object);
            continue;
          }

          const propName = getNamedExportsAssignmentTarget(lhs, t);
          if (propName && t.isValidIdentifier(propName) && propName !== 'default') {
            if (t.isIdentifier(lhs.object, { name: 'exports' }) && !programScope.hasBinding('exports')) {
              if (namedExportsAssigned.has(propName)) return source; // Mutated multiple times
              namedExportsAssigned.add(propName);
              allowedExportsIdentifiers.add(lhs.object);
              continue;
            }
            if (isModuleExportsNode(lhs.object, t) && !programScope.hasBinding('module')) {
              if (namedExportsAssigned.has(propName)) return source;
              namedExportsAssigned.add(propName);
              allowedModuleIdentifiers.add(lhs.object.object);
              continue;
            }
          }
        }
      }

      // 1c. Top-level `const/let/var ... = require('...')` (or `require('...').prop`)
      if (t.isVariableDeclaration(stmt) && !programScope.hasBinding('require')) {
        for (const decl of stmt.declarations) {
          if (!decl.init) continue;

          let reqCall = null;
          if (getStaticRequireSource(decl.init, t) !== null) {
            reqCall = decl.init;
          } else if (
            t.isMemberExpression(decl.init) &&
            !decl.init.computed &&
            t.isIdentifier(decl.init.property) &&
            getStaticRequireSource(decl.init.object, t) !== null &&
            t.isIdentifier(decl.id)
          ) {
            reqCall = decl.init.object;
          }

          if (!reqCall) continue;

          if (t.isIdentifier(decl.id)) {
            const binding = programScope.getBinding(decl.id.name);
            if (binding && binding.constantViolations.length > 0) {
              return source; // Reassigned require binding cannot become immutable `import`
            }
            allowedRequireCalls.add(reqCall);
          } else if (t.isObjectPattern(decl.id) && decl.init === reqCall) {
            let validPattern = decl.id.properties.length > 0;
            for (const prop of decl.id.properties) {
              if (!t.isObjectProperty(prop) || prop.computed) {
                validPattern = false;
                break;
              }
              const keyValid = t.isIdentifier(prop.key) || t.isStringLiteral(prop.key);
              if (!keyValid || !t.isIdentifier(prop.value)) {
                validPattern = false;
                break;
              }
              const binding = programScope.getBinding(prop.value.name);
              if (binding && binding.constantViolations.length > 0) {
                validPattern = false;
                break;
              }
            }
            if (!validPattern) return source;
            allowedRequireCalls.add(reqCall);
          }
        }
      }
    }

    // Multiple `module.exports = ...` or mixing `module.exports = ...` with `exports.foo = ...`
    // has CJS overwrite semantics that are unsafe to naively flatten; bail out cleanly.
    if (moduleExportsWholeCount > 1) return source;
    if (moduleExportsWholeCount > 0 && namedExportsAssigned.size > 0) return source;
    if (moduleExportsWholeCount > 0 && hasExistingDefaultExport) return source;

    // Pass 2: Verify NO dynamic/conditional/nested uses of `require`, `module`, or `exports` exist
    let unsafeCjsUsage = false;
    traverse(ast, {
      ReferencedIdentifier(p) {
        const name = p.node.name;
        if (name !== 'require' && name !== 'module' && name !== 'exports') return;

        // Ignore locally declared variables shadowing CJS globals
        if (p.scope.hasBinding(name)) return;

        if (name === 'require') {
          const parent = p.parent;
          if (t.isCallExpression(parent) && parent.callee === p.node && allowedRequireCalls.has(parent)) {
            return;
          }
          unsafeCjsUsage = true;
          p.stop();
          return;
        }

        if (name === 'module') {
          if (allowedModuleIdentifiers.has(p.node)) return;
          unsafeCjsUsage = true;
          p.stop();
          return;
        }

        if (name === 'exports') {
          if (allowedExportsIdentifiers.has(p.node)) return;
          unsafeCjsUsage = true;
          p.stop();
        }
      },
      AssignmentExpression(p) {
        // Catch direct `exports = ...` or `module = ...` where identifier is LHS (not ReferencedIdentifier)
        if (t.isIdentifier(p.node.left)) {
          const name = p.node.left.name;
          if ((name === 'exports' || name === 'module' || name === 'require') && !p.scope.hasBinding(name)) {
            unsafeCjsUsage = true;
            p.stop();
          }
        }
      },
    });

    if (unsafeCjsUsage) return source;

    if (
      allowedRequireCalls.size === 0 &&
      allowedModuleIdentifiers.size === 0 &&
      allowedExportsIdentifiers.size === 0
    ) {
      return source;
    }

    // Collect top-level binding names (including newly converted imports) to check export collisions
    const topLevelBindings = new Set(Object.keys(programScope.bindings));

    // Pass 3: Rewrite top-level statements
    const nextBody = [];
    let mutated = false;

    for (const stmt of body) {
      // 3a. Standalone `require('./side-effect')` -> `import './side-effect'`
      if (t.isExpressionStatement(stmt) && allowedRequireCalls.has(stmt.expression)) {
        const spec = getStaticRequireSource(stmt.expression, t);
        const imp = t.importDeclaration([], t.stringLiteral(spec));
        transferComments(stmt, imp);
        nextBody.push(imp);
        mutated = true;
        continue;
      }

      // 3b. `const ... = require(...)` -> `import ... from '...'`
      if (t.isVariableDeclaration(stmt)) {
        const hasAnyConverted = stmt.declarations.some((d) => {
          if (!d.init) return false;
          if (allowedRequireCalls.has(d.init)) return true;
          return t.isMemberExpression(d.init) && allowedRequireCalls.has(d.init.object);
        });

        if (hasAnyConverted) {
          const replacementStmts = [];
          let pendingDeclarators = [];

          const flushDeclarators = () => {
            if (pendingDeclarators.length > 0) {
              replacementStmts.push(t.variableDeclaration(stmt.kind, pendingDeclarators));
              pendingDeclarators = [];
            }
          };

          for (const decl of stmt.declarations) {
            if (decl.init && allowedRequireCalls.has(decl.init)) {
              flushDeclarators();
              const spec = getStaticRequireSource(decl.init, t);
              if (t.isIdentifier(decl.id)) {
                replacementStmts.push(
                  t.importDeclaration(
                    [t.importDefaultSpecifier(t.identifier(decl.id.name))],
                    t.stringLiteral(spec)
                  )
                );
              } else if (t.isObjectPattern(decl.id)) {
                const importSpecs = decl.id.properties.map((prop) => {
                  const importedName = t.isIdentifier(prop.key) ? prop.key.name : prop.key.value;
                  const localName = prop.value.name;
                  const importedNode = t.isValidIdentifier(importedName)
                    ? t.identifier(importedName)
                    : t.stringLiteral(importedName);
                  return t.importSpecifier(t.identifier(localName), importedNode);
                });
                replacementStmts.push(t.importDeclaration(importSpecs, t.stringLiteral(spec)));
              }
            } else if (
              decl.init &&
              t.isMemberExpression(decl.init) &&
              allowedRequireCalls.has(decl.init.object) &&
              t.isIdentifier(decl.id)
            ) {
              flushDeclarators();
              const spec = getStaticRequireSource(decl.init.object, t);
              const propName = decl.init.property.name;
              const localName = decl.id.name;
              replacementStmts.push(
                t.importDeclaration(
                  [t.importSpecifier(t.identifier(localName), t.identifier(propName))],
                  t.stringLiteral(spec)
                )
              );
            } else {
              pendingDeclarators.push(decl);
            }
          }
          flushDeclarators();

          if (replacementStmts.length > 0) {
            transferComments(stmt, replacementStmts[0]);
            nextBody.push(...replacementStmts);
            mutated = true;
            continue;
          }
        }
      }

      // 3c. `module.exports = expr` or `exports.foo = val`
      if (
        t.isExpressionStatement(stmt) &&
        t.isAssignmentExpression(stmt.expression) &&
        stmt.expression.operator === '='
      ) {
        const { left, right } = stmt.expression;

        // `module.exports = expr`
        if (isModuleExportsNode(left, t) && allowedModuleIdentifiers.has(left.object)) {
          let emittedStmts = null;

          if (unrollExportsObject && t.isObjectExpression(right) && right.properties.length > 0) {
            const canUnroll = (() => {
              const seenKeys = new Set();
              for (const prop of right.properties) {
                if (t.isSpreadElement(prop)) return false;
                if (prop.computed || !t.isIdentifier(prop.key)) return false;
                const keyName = prop.key.name;
                if (!t.isValidIdentifier(keyName) || keyName === 'default') return false;
                if (seenKeys.has(keyName)) return false;
                seenKeys.add(keyName);

                if (t.isObjectMethod(prop)) {
                  if (prop.kind !== 'method') return false;
                  if (topLevelBindings.has(keyName)) return false;
                  if (containsThisExpression(prop.body, t)) return false;
                } else if (t.isObjectProperty(prop)) {
                  if (t.isIdentifier(prop.value) && topLevelBindings.has(prop.value.name)) {
                    // `a` or `b: fn` -> becomes `export { a }` or `export { fn as b }`, never collides!
                    continue;
                  }
                  if (topLevelBindings.has(keyName)) return false;
                } else {
                  return false;
                }
              }
              return true;
            })();

            if (canUnroll) {
              emittedStmts = [];
              let pendingExportSpecs = [];
              const flushExportSpecs = () => {
                if (pendingExportSpecs.length > 0) {
                  emittedStmts.push(t.exportNamedDeclaration(null, pendingExportSpecs));
                  pendingExportSpecs = [];
                }
              };

              for (const prop of right.properties) {
                const keyName = prop.key.name;
                if (
                  t.isObjectProperty(prop) &&
                  t.isIdentifier(prop.value) &&
                  topLevelBindings.has(prop.value.name)
                ) {
                  pendingExportSpecs.push(
                    t.exportSpecifier(t.identifier(prop.value.name), t.identifier(keyName))
                  );
                } else if (t.isObjectProperty(prop)) {
                  flushExportSpecs();
                  topLevelBindings.add(keyName);
                  emittedStmts.push(
                    t.exportNamedDeclaration(
                      t.variableDeclaration('const', [
                        t.variableDeclarator(t.identifier(keyName), prop.value),
                      ]),
                      []
                    )
                  );
                } else if (t.isObjectMethod(prop)) {
                  flushExportSpecs();
                  topLevelBindings.add(keyName);
                  emittedStmts.push(
                    t.exportNamedDeclaration(
                      t.functionDeclaration(
                        t.identifier(keyName),
                        prop.params,
                        prop.body,
                        prop.generator,
                        prop.async
                      ),
                      []
                    )
                  );
                }
              }
              flushExportSpecs();
            }
          }

          if (!emittedStmts) {
            let defaultDecl = right;
            if (t.isClassExpression(right)) {
              defaultDecl = t.classDeclaration(
                right.id ?? null,
                right.superClass ?? null,
                right.body,
                right.decorators ?? []
              );
            } else if (t.isFunctionExpression(right)) {
              defaultDecl = t.functionDeclaration(
                right.id ?? null,
                right.params,
                right.body,
                right.generator,
                right.async
              );
            }
            emittedStmts = [t.exportDefaultDeclaration(defaultDecl)];
          }

          transferComments(stmt, emittedStmts[0]);
          nextBody.push(...emittedStmts);
          mutated = true;
          continue;
        }

        // `exports.foo = val` or `module.exports.foo = val`
        const propName = getNamedExportsAssignmentTarget(left, t);
        const isAllowedNamedExport =
          propName &&
          ((t.isIdentifier(left.object, { name: 'exports' }) &&
            allowedExportsIdentifiers.has(left.object)) ||
            (isModuleExportsNode(left.object, t) &&
              allowedModuleIdentifiers.has(left.object.object)));

        if (isAllowedNamedExport) {
          let emitted = null;
          if (t.isIdentifier(right) && topLevelBindings.has(right.name)) {
            emitted = t.exportNamedDeclaration(null, [
              t.exportSpecifier(t.identifier(right.name), t.identifier(propName)),
            ]);
          } else if (!topLevelBindings.has(propName)) {
            topLevelBindings.add(propName);
            emitted = t.exportNamedDeclaration(
              t.variableDeclaration('const', [
                t.variableDeclarator(t.identifier(propName), right),
              ]),
              []
            );
          } else {
            // Name collision with existing top-level binding assigned a different expression -> bail out safely
            return source;
          }

          transferComments(stmt, emitted);
          nextBody.push(emitted);
          mutated = true;
          continue;
        }
      }

      nextBody.push(stmt);
    }

    if (!mutated) return source;

    // Strip redundant `'use strict'` directive since ES modules are always strict
    if (ast.program.directives && ast.program.directives.length > 0) {
      ast.program.directives = ast.program.directives.filter(
        (d) => d.value?.value !== 'use strict'
      );
    }

    ast.program.body = nextBody;
    return print(ast, {}, source);
  },
};
