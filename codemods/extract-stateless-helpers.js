const LIFECYCLE_AND_SPECIAL_METHODS = new Set([
  'constructor',
  'render',
  'connectedCallback',
  'disconnectedCallback',
  'adoptedCallback',
  'attributeChangedCallback',
  'formAssociatedCallback',
  'formDisabledCallback',
  'formResetCallback',
  'formStateRestoreCallback',
  'componentDidMount',
  'componentDidUpdate',
  'componentWillUnmount',
  'shouldComponentUpdate',
  'getSnapshotBeforeUpdate',
  'componentDidCatch',
  'componentWillMount',
  'componentWillReceiveProps',
  'componentWillUpdate',
  'UNSAFE_componentWillMount',
  'UNSAFE_componentWillReceiveProps',
  'UNSAFE_componentWillUpdate',
  'ngOnInit',
  'ngOnDestroy',
  'ngOnChanges',
  'ngDoCheck',
  'ngAfterContentInit',
  'ngAfterContentChecked',
  'ngAfterViewInit',
  'ngAfterViewChecked',
  'mounted',
  'unmounted',
  'beforeMount',
  'beforeUnmount',
  'created',
  'beforeCreate',
  'updated',
  'beforeUpdate',
  'activated',
  'deactivated',
  'setup',
  'handleEvent',
  'toString',
  'valueOf',
  'toJSON',
  'dispose',
]);

function isInsideNestedDynamicThis(innerPath, classPath) {
  let curr = innerPath.parentPath;
  while (curr && curr !== classPath) {
    if (
      curr.isClassDeclaration() ||
      curr.isClassExpression() ||
      curr.isFunctionDeclaration() ||
      curr.isFunctionExpression() ||
      curr.isObjectMethod()
    ) {
      return true;
    }
    curr = curr.parentPath;
  }
  return false;
}

function methodBodyIsStateless(methodPath) {
  let impure = false;
  methodPath.traverse({
    ThisExpression(p) {
      impure = true;
      p.stop();
    },
    Super(p) {
      impure = true;
      p.stop();
    },
    PrivateName(p) {
      impure = true;
      p.stop();
    },
  });
  return !impure;
}

function collectFileWideConstraints(ast, traverse, t) {
  const externalMemberNames = new Set();
  const usedNames = new Set();
  const classesByName = new Map(); // className -> Class node
  const subclassesByBase = new Map(); // baseName -> Class node[]

  traverse(ast, {
    Program(programPath) {
      for (const name of Object.keys(programPath.scope.bindings)) {
        usedNames.add(name);
      }
    },
    Identifier(p) {
      if (p.isReferencedIdentifier() && !p.scope.getBinding(p.node.name)) {
        usedNames.add(p.node.name);
      }
    },
    Class(p) {
      const cls = p.node;
      if (cls.id && t.isIdentifier(cls.id)) {
        classesByName.set(cls.id.name, cls);
        usedNames.add(cls.id.name);
      }
      if (cls.superClass && t.isIdentifier(cls.superClass)) {
        const baseName = cls.superClass.name;
        if (!subclassesByBase.has(baseName)) {
          subclassesByBase.set(baseName, []);
        }
        subclassesByBase.get(baseName).push(cls);
      }
    },
    MemberExpression(p) {
      const { object, property, computed } = p.node;
      if (!t.isThisExpression(object)) {
        if (!computed && t.isIdentifier(property)) {
          externalMemberNames.add(property.name);
        } else if (computed && t.isStringLiteral(property)) {
          externalMemberNames.add(property.value);
        }
      } else if (computed && t.isStringLiteral(property)) {
        externalMemberNames.add(property.value);
      }
    },
    OptionalMemberExpression(p) {
      const { object, property, computed } = p.node;
      if (!t.isThisExpression(object)) {
        if (!computed && t.isIdentifier(property)) {
          externalMemberNames.add(property.name);
        } else if (computed && t.isStringLiteral(property)) {
          externalMemberNames.add(property.value);
        }
      } else if (computed) {
        if (t.isStringLiteral(property)) externalMemberNames.add(property.value);
      }
    },
    ObjectPattern(p) {
      for (const prop of p.node.properties) {
        if (t.isObjectProperty(prop) && !prop.computed && t.isIdentifier(prop.key)) {
          externalMemberNames.add(prop.key.name);
        }
      }
    },
  });

  function classTouchesMember(clsNode, methodName) {
    for (const item of clsNode.body.body) {
      if (
        (t.isClassMethod(item) || t.isClassProperty(item)) &&
        !item.computed &&
        t.isIdentifier(item.key, { name: methodName })
      ) {
        return true;
      }
    }
    return false;
  }

  function hasHierarchyConflict(clsNode, methodName) {
    if (clsNode.id && t.isIdentifier(clsNode.id)) {
      const subs = subclassesByBase.get(clsNode.id.name) ?? [];
      for (const sub of subs) {
        if (classTouchesMember(sub, methodName)) return true;
        // Also avoid extracting if subclass exists in file and might call `this._helper()`
        let subCallsThisMethod = false;
        t.traverseFast(sub, (n) => {
          if (
            (t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) &&
            !n.computed &&
            t.isIdentifier(n.property, { name: methodName })
          ) {
            subCallsThisMethod = true;
          }
        });
        if (subCallsThisMethod) return true;
      }
    }

    if (clsNode.superClass && t.isIdentifier(clsNode.superClass)) {
      const base = classesByName.get(clsNode.superClass.name);
      if (base && classTouchesMember(base, methodName)) {
        return true;
      }
    }

    return false;
  }

  return { externalMemberNames, usedNames, hasHierarchyConflict };
}

function chooseHelperFunctionName(methodName, usedNames, callPaths, t) {
  const stripped = methodName.replace(/^_+/, '');
  const base = stripped || 'helper';
  const candidates = [];
  if (stripped && stripped !== methodName) {
    candidates.push(stripped);
  }
  candidates.push(methodName);
  candidates.push(`${base}Helper`);
  for (let i = 2; i <= 20; i++) {
    candidates.push(`${base}Helper${i}`);
  }

  for (const cand of candidates) {
    if (!t.isValidIdentifier(cand)) continue;
    if (usedNames.has(cand)) continue;
    const shadowedAtCallSite = callPaths.some((cp) => cp.scope.hasBinding(cand));
    if (shadowedAtCallSite) continue;
    return cand;
  }

  return null;
}

export default {
  name: 'extract-stateless-helpers',
  description:
    'Hoists stateless instance helper methods with no `this` or `super` usage into pure module-level functions',
  flavors: ['*'],
  frameworks: ['*'],
  defaultOptions: {
    onlyUnderscoreMethods: true,
  },

  transform({ source, options = {}, api }) {
    if (!source.includes('class')) return source;

    const { parse, print, traverse, t } = api;
    const onlyUnderscoreMethods = options.onlyUnderscoreMethods !== false;
    const ast = parse(source);
    let mutated = false;

    const { externalMemberNames, usedNames, hasHierarchyConflict } = collectFileWideConstraints(
      ast,
      traverse,
      t
    );

    traverse(ast, {
      Class(classPath) {
        const topStmtPath = classPath.findParent((p) => p.parentPath?.isProgram());
        const effectiveTopStmt = classPath.parentPath?.isProgram() ? classPath : topStmtPath;
        if (!effectiveTopStmt) return;

        // Fixed-point pass so chained stateless helpers (`_a` calling `this._b`) both hoist cleanly
        let extractedInPass = true;
        while (extractedInPass) {
          extractedInPass = false;

          const bodyPaths = classPath.get('body.body');
          for (const memberPath of bodyPaths) {
            if (!memberPath.isClassMethod()) continue;
            const member = memberPath.node;

            if (member.kind !== 'method' || member.static || member.computed) continue;
            if (!t.isIdentifier(member.key)) continue;
            if (member.decorators && member.decorators.length > 0) continue;
            if (member.abstract || member.declare || !t.isBlockStatement(member.body)) continue;
            if (member.accessibility === 'public' || member.accessibility === 'protected') {
              continue;
            }

            const methodName = member.key.name;
            if (LIFECYCLE_AND_SPECIAL_METHODS.has(methodName)) continue;
            if (methodName === '_' || methodName.startsWith('__')) continue;

            if (onlyUnderscoreMethods && !methodName.startsWith('_')) {
              continue;
            }

            if (externalMemberNames.has(methodName)) continue;
            if (hasHierarchyConflict(classPath.node, methodName)) continue;
            if (!methodBodyIsStateless(memberPath)) continue;

            // Verify every `this.<methodName>` reference in this class is a direct call `this.<methodName>(...)`
            const callPaths = [];
            let unsafeReference = false;

            classPath.traverse({
              Class(innerClassPath) {
                // Do not descend into nested class bodies
                innerClassPath.skip();
              },
              OptionalMemberExpression(optPath) {
                if (
                  t.isThisExpression(optPath.node.object) &&
                  !optPath.node.computed &&
                  t.isIdentifier(optPath.node.property, { name: methodName })
                ) {
                  unsafeReference = true;
                  optPath.stop();
                }
              },
              MemberExpression(memPath) {
                if (
                  !t.isThisExpression(memPath.node.object) ||
                  memPath.node.computed ||
                  !t.isIdentifier(memPath.node.property, { name: methodName })
                ) {
                  return;
                }

                if (isInsideNestedDynamicThis(memPath, classPath)) {
                  unsafeReference = true;
                  memPath.stop();
                  return;
                }

                const parentPath = memPath.parentPath;
                if (
                  parentPath.isCallExpression() &&
                  parentPath.node.callee === memPath.node
                ) {
                  callPaths.push(parentPath);
                } else {
                  unsafeReference = true;
                  memPath.stop();
                }
              },
            });

            if (unsafeReference) continue;
            if (!onlyUnderscoreMethods && callPaths.length === 0) continue;

            const cleanName = chooseHelperFunctionName(methodName, usedNames, callPaths, t);
            if (!cleanName) continue;

            usedNames.add(cleanName);

            for (const callPath of callPaths) {
              callPath.node.callee = t.identifier(cleanName);
            }

            const fnDecl = t.functionDeclaration(
              t.identifier(cleanName),
              member.params,
              member.body,
              Boolean(member.generator),
              Boolean(member.async)
            );
            if (member.returnType) fnDecl.returnType = member.returnType;
            if (member.typeParameters) fnDecl.typeParameters = member.typeParameters;
            if (member.comments) fnDecl.comments = member.comments;

            effectiveTopStmt.insertBefore(fnDecl);
            memberPath.remove();

            mutated = true;
            extractedInPass = true;
            break;
          }
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
