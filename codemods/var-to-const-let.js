/**
 * Codemod: var-to-const-let
 *
 * Safely upgrades `var` declarations to `const` or `let` after verifying:
 *   1. Valid lexical declaration position (not single-statement `if (c) var x = 1;` or bare `case:`)
 *   2. Not redeclared in the same function/program scope (nor colliding with params/catch/functions)
 *   3. Not referenced before its declaration position (no hoisting or synchronous TDZ reliance)
 *   4. Not referenced or mutated outside the lexical block/for-statement owning the declaration
 *   5. Uses `const` when all declarators are initialized (or `for..in`/`for..of`) and never reassigned;
 *      otherwise uses `let`.
 */

function resolveLexicalContainer(path) {
  const parent = path.parentPath;
  if (!parent) return null;

  if (parent.isProgram() || parent.isBlockStatement()) {
    return parent;
  }
  if (parent.isExportNamedDeclaration() && parent.parentPath?.isProgram()) {
    return parent.parentPath;
  }
  if (parent.isForStatement() && path.key === 'init') {
    return parent;
  }
  if ((parent.isForInStatement() || parent.isForOfStatement()) && path.key === 'left') {
    return parent;
  }
  // Bare `if (c) var x = 1;`, `while (c) var x = 1;`, `switch case:` etc. are unsafe for let/const
  return null;
}

function isPathInside(innerPath, containerPath) {
  let curr = innerPath;
  while (curr) {
    if (curr === containerPath) return true;
    curr = curr.parentPath;
  }
  return false;
}

function isSafeDeferredSelfReference(refPath, declaratorPath) {
  // Walk upward from `refPath` up to `declaratorPath`.
  // A reference inside `declarator.init` is ONLY safe from TDZ if it sits inside a
  // nested function/method body that is NOT immediately invoked within `declarator.init`.
  let curr = refPath;
  let sawDeferredFunction = false;

  while (curr && curr !== declaratorPath) {
    if (
      curr.isFunctionExpression() ||
      curr.isArrowFunctionExpression() ||
      curr.isObjectMethod() ||
      curr.isClassMethod()
    ) {
      const parent = curr.parentPath;
      // Check IIFE: `var f = (() => f())()` or `var f = (function() { return f(); }).call(this)`
      const isImmediatelyInvoked =
        parent &&
        ((parent.isCallExpression() && parent.node.callee === curr.node) ||
          (parent.isMemberExpression() &&
            parent.node.object === curr.node &&
            (tIsCallOrBind(parent, curr))));
      if (!isImmediatelyInvoked) {
        sawDeferredFunction = true;
      }
    }
    curr = curr.parentPath;
  }

  return sawDeferredFunction;
}

function tIsCallOrBind(memberParent, fnPath) {
  const prop = memberParent.node.property;
  const callParent = memberParent.parentPath;
  if (!callParent || !callParent.isCallExpression({ callee: memberParent.node })) {
    return false;
  }
  const propName = prop?.name ?? prop?.value;
  // `.bind(...)` returns a function without invoking fnPath immediately; `.call`/`.apply` invoke immediately!
  return propName !== 'bind';
}

function collectScopeDangerInfo(programPath, t) {
  // Map varScope (Program or Function scope) -> { declCounts: Map<string, number>, hasDirectEval: Set<Scope> }
  const declCountsByScope = new Map();
  const scopesWithEval = new Set();

  function getVarScope(scope) {
    return scope.getFunctionParent() || scope.getProgramParent();
  }

  function increment(scope, name) {
    const varScope = getVarScope(scope);
    let map = declCountsByScope.get(varScope);
    if (!map) {
      map = new Map();
      declCountsByScope.set(varScope, map);
    }
    map.set(name, (map.get(name) ?? 0) + 1);
  }

  // Count top-level Program params/declarations & traverse
  programPath.traverse({
    VariableDeclarator(p) {
      const parentDecl = p.parentPath;
      if (!parentDecl.isVariableDeclaration()) return;
      const ids = Object.keys(p.getBindingIdentifiers());
      for (const name of ids) {
        increment(p.scope, name);
      }
    },
    FunctionDeclaration(p) {
      if (p.node.id) {
        increment(p.scope.parent || p.scope, p.node.id.name);
      }
    },
    Function(p) {
      for (const param of p.get('params')) {
        const ids = Object.keys(param.getBindingIdentifiers());
        for (const name of ids) {
          increment(p.scope, name);
        }
      }
    },
    ClassDeclaration(p) {
      if (p.node.id) {
        increment(p.scope, p.node.id.name);
      }
    },
    ImportSpecifier(p) {
      increment(p.scope, p.node.local.name);
    },
    ImportDefaultSpecifier(p) {
      increment(p.scope, p.node.local.name);
    },
    ImportNamespaceSpecifier(p) {
      increment(p.scope, p.node.local.name);
    },
    CallExpression(p) {
      if (t.isIdentifier(p.node.callee, { name: 'eval' })) {
        let curr = p.scope;
        while (curr) {
          scopesWithEval.add(curr);
          curr = curr.parent;
        }
      }
    },
    WithStatement(p) {
      let curr = p.scope;
      while (curr) {
        scopesWithEval.add(curr);
        curr = curr.parent;
      }
    },
  });

  return { declCountsByScope, scopesWithEval, getVarScope };
}

export default {
  name: 'var-to-const-let',
  description: 'Upgrades var declarations to const or let when block-scoping and TDZ checks are safe',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ source, api }) {
    if (!/\bvar\b/.test(source)) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);
    let mutated = false;
    let dangerInfo = null;

    traverse(ast, {
      Program(programPath) {
        dangerInfo = collectScopeDangerInfo(programPath, t);
      },

      VariableDeclaration(path) {
        if (path.node.kind !== 'var') return;
        if (!dangerInfo) return;

        const lexicalContainer = resolveLexicalContainer(path);
        if (!lexicalContainer) return;

        const varScope = dangerInfo.getVarScope(path.scope);
        if (dangerInfo.scopesWithEval.has(varScope)) return;

        const scopeDeclCounts = dangerInfo.declCountsByScope.get(varScope);
        const isForInOrOf =
          (path.parentPath.isForInStatement() || path.parentPath.isForOfStatement()) &&
          path.key === 'left';

        // If inside `catch (err) { var err = ... }`, block collision with catch param
        const catchParamNames = new Set();
        if (lexicalContainer.isBlockStatement() && lexicalContainer.parentPath?.isCatchClause()) {
          const paramPath = lexicalContainer.parentPath.get('param');
          if (paramPath && paramPath.node) {
            for (const n of Object.keys(paramPath.getBindingIdentifiers())) {
              catchParamNames.add(n);
            }
          }
        }

        const declaratorPaths = path.get('declarations');
        if (declaratorPaths.length === 0) return;

        let allConstant = true;
        let allInitialized = true;

        for (const declPath of declaratorPaths) {
          const declNode = declPath.node;
          if (!declNode.init && !isForInOrOf) {
            allInitialized = false;
          }

          const bindingIds = Object.keys(declPath.getBindingIdentifiers());
          if (bindingIds.length === 0) return;

          for (const name of bindingIds) {
            if (catchParamNames.has(name)) return;

            // 1. Redeclaration check across the entire function/program scope
            if ((scopeDeclCounts?.get(name) ?? 0) > 1) return;

            // Also ensure no inner block already has a lexical shadowing binding in the exact same block scope
            const blockOwn = lexicalContainer.scope.getOwnBinding(name);
            if (blockOwn && blockOwn.kind !== 'var') return;

            const binding = varScope.getOwnBinding(name);
            if (!binding || binding.kind !== 'var') return;

            const realViolations = binding.constantViolations.filter(
              (v) =>
                v !== declPath &&
                v !== path &&
                !(isForInOrOf && v === path.parentPath)
            );
            if (realViolations.length > 0) {
              allConstant = false;
            }

            // Collect all reference and mutation paths for this binding
            const usagePaths = [...binding.referencePaths, ...realViolations];

            for (const usagePath of usagePaths) {
              // Ignore the declarator itself if Babel recorded it
              if (usagePath === declPath || usagePath.node === declNode.id) continue;

              // 2. Lexical block containment check
              if (!isPathInside(usagePath, lexicalContainer)) {
                return;
              }

              // For `for (var x of expr)`, `x` cannot be referenced inside `expr` (`right`) due to TDZ
              if (isForInOrOf) {
                const rightPath = path.parentPath.get('right');
                if (rightPath && isPathInside(usagePath, rightPath)) {
                  return;
                }
              }

              // 3. Hoisting / use-before-declaration / TDZ check
              const usageStart = usagePath.node?.start;
              const declStart = declNode.start;
              const declEnd = declNode.end;

              if (typeof usageStart === 'number' && typeof declStart === 'number') {
                if (usageStart < declStart) {
                  return;
                }
                if (
                  typeof declEnd === 'number' &&
                  usageStart >= declStart &&
                  usageStart <= declEnd &&
                  isPathInside(usagePath, declPath)
                ) {
                  if (!isSafeDeferredSelfReference(usagePath, declPath)) {
                    return;
                  }
                }
              } else if (isPathInside(usagePath, declPath)) {
                if (!isSafeDeferredSelfReference(usagePath, declPath)) {
                  return;
                }
              }
            }
          }
        }

        path.node.kind = allConstant && allInitialized ? 'const' : 'let';
        mutated = true;
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
