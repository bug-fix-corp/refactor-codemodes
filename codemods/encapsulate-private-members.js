const VALID_PRIVATE_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function scanAstForUnderscoreUsage(ast, traverse, t, state) {
  const { externalAccesses, extendedClassNames, classMembersByName, parentClassByName } = state;

  traverse(ast, {
    Class(p) {
      const cls = p.node;
      const className = cls.id && t.isIdentifier(cls.id) ? cls.id.name : null;

      let superName = null;
      if (cls.superClass) {
        if (t.isIdentifier(cls.superClass)) {
          superName = cls.superClass.name;
        } else if (
          t.isMemberExpression(cls.superClass) &&
          !cls.superClass.computed &&
          t.isIdentifier(cls.superClass.property)
        ) {
          superName = cls.superClass.property.name;
        }
      }

      if (superName) {
        extendedClassNames.add(superName);
        if (className) {
          parentClassByName.set(className, superName);
        }
      }

      if (className) {
        if (!classMembersByName.has(className)) {
          classMembersByName.set(className, new Set());
        }
        const memberSet = classMembersByName.get(className);
        for (const item of cls.body.body) {
          if (
            (t.isClassProperty(item) || t.isClassMethod(item)) &&
            !item.computed &&
            t.isIdentifier(item.key) &&
            item.key.name.startsWith('_')
          ) {
            memberSet.add(item.key.name);
          }
        }

        p.traverse({
          Class(inner) {
            inner.skip();
          },
          MemberExpression(mp) {
            if (
              t.isThisExpression(mp.node.object) &&
              !mp.node.computed &&
              t.isIdentifier(mp.node.property) &&
              mp.node.property.name.startsWith('_')
            ) {
              memberSet.add(mp.node.property.name);
            }
          },
        });
      }
    },

    MemberExpression(p) {
      const { object, property, computed } = p.node;
      if (!t.isThisExpression(object)) {
        if (!computed && t.isIdentifier(property) && property.name.startsWith('_')) {
          externalAccesses.add(property.name);
        } else if (computed && t.isStringLiteral(property) && property.value.startsWith('_')) {
          externalAccesses.add(property.value);
        }
      } else if (computed && t.isStringLiteral(property) && property.value.startsWith('_')) {
        externalAccesses.add(property.value);
      }
    },

    OptionalMemberExpression(p) {
      const { object, property, computed } = p.node;
      if (!t.isThisExpression(object)) {
        if (!computed && t.isIdentifier(property) && property.name.startsWith('_')) {
          externalAccesses.add(property.name);
        } else if (computed && t.isStringLiteral(property) && property.value.startsWith('_')) {
          externalAccesses.add(property.value);
        }
      } else if (computed && t.isStringLiteral(property) && property.value.startsWith('_')) {
        externalAccesses.add(property.value);
      }
    },

    ObjectPattern(p) {
      for (const prop of p.node.properties) {
        if (
          t.isObjectProperty(prop) &&
          !prop.computed &&
          t.isIdentifier(prop.key) &&
          prop.key.name.startsWith('_')
        ) {
          externalAccesses.add(prop.key.name);
        }
      }
    },

    BinaryExpression(p) {
      if (
        p.node.operator === 'in' &&
        t.isStringLiteral(p.node.left) &&
        p.node.left.value.startsWith('_')
      ) {
        externalAccesses.add(p.node.left.value);
      }
    },
  });
}

function buildProjectScan(api, project, fallbackAst = null) {
  const { parse, traverse, t } = api;
  const state = {
    externalAccesses: new Set(),
    extendedClassNames: new Set(),
    classMembersByName: new Map(),
    parentClassByName: new Map(),
  };

  if (project && Array.isArray(project.allFiles)) {
    for (const filePath of project.allFiles) {
      const content = project.readFile(filePath);
      if (!content || !content.includes('_') && !content.includes('extends')) continue;
      try {
        const ast = parse(content, { filePath });
        scanAstForUnderscoreUsage(ast, traverse, t, state);
      } catch {
        // Ignore unparseable files during cross-file scan
      }
    }
  } else if (fallbackAst) {
    scanAstForUnderscoreUsage(fallbackAst, traverse, t, state);
  }

  return state;
}

function collectAncestorMembers(superName, state) {
  const result = new Set();
  const visited = new Set();
  let curr = superName;
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const members = state.classMembersByName.get(curr);
    if (members) {
      for (const m of members) result.add(m);
    }
    curr = state.parentClassByName.get(curr) ?? null;
  }
  return result;
}

function getEnclosingClassMemberContext(memPath, classPath) {
  let curr = memPath.parentPath;
  let directClassElement = null;

  while (curr && curr !== classPath) {
    if (
      curr.isClassDeclaration() ||
      curr.isClassExpression() ||
      curr.isFunctionDeclaration() ||
      curr.isFunctionExpression() ||
      curr.isObjectMethod()
    ) {
      return { validThis: false, isStatic: false };
    }
    if (curr.parentPath && curr.parentPath.isClassBody() && curr.parentPath.parentPath === classPath) {
      directClassElement = curr;
    }
    curr = curr.parentPath;
  }

  if (!directClassElement) {
    return { validThis: false, isStatic: false };
  }

  const isStatic = directClassElement.isStaticBlock()
    ? true
    : Boolean(directClassElement.node.static);

  return { validThis: true, isStatic };
}

export default {
  name: 'encapsulate-private-members',
  description:
    'Converts underscore-prefixed class properties and methods (_name) into private fields and methods (#name) when never accessed externally',
  crossFile: true,
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  setup({ api, project }) {
    const scan = buildProjectScan(api, project);
    project.cache.set('encapsulate-private-members:scan', scan);
  },

  transform({ source, api, project }) {
    if (!source.includes('class') || !source.includes('_')) return source;

    const { parse, print, traverse, t } = api;
    const ast = parse(source);

    let scan = project?.cache?.get('encapsulate-private-members:scan');
    if (!scan) {
      scan = buildProjectScan(api, project, ast);
      project?.cache?.set('encapsulate-private-members:scan', scan);
    }

    let mutated = false;

    traverse(ast, {
      Class(classPath) {
        const cls = classPath.node;
        const className = cls.id && t.isIdentifier(cls.id) ? cls.id.name : null;

        // Do not convert underscore members on a class that has subclasses in the project
        if (className && scan.extendedClassNames.has(className)) {
          return;
        }

        let superName = null;
        if (cls.superClass) {
          if (t.isIdentifier(cls.superClass)) {
            superName = cls.superClass.name;
          } else if (
            t.isMemberExpression(cls.superClass) &&
            !cls.superClass.computed &&
            t.isIdentifier(cls.superClass.property)
          ) {
            superName = cls.superClass.property.name;
          }
        }
        const ancestorMembers = superName ? collectAncestorMembers(superName, scan) : new Set();

        const existingPrivateNames = new Set();
        const candidateMap = new Map(); // rawName -> { stripped, isStatic }
        const disqualified = new Set();

        for (const item of cls.body.body) {
          if (
            (t.isClassPrivateProperty(item) || t.isClassPrivateMethod(item)) &&
            t.isPrivateName(item.key)
          ) {
            existingPrivateNames.add(item.key.id.name);
            continue;
          }

          if (!item.computed && t.isIdentifier(item.key)) {
            const rawName = item.key.name;
            if (!rawName.startsWith('_')) continue;

            if (rawName === '_' || rawName.startsWith('__')) {
              disqualified.add(rawName);
              continue;
            }

            const stripped = rawName.slice(1);
            if (!VALID_PRIVATE_IDENTIFIER_RE.test(stripped)) {
              disqualified.add(rawName);
              continue;
            }

            if (
              scan.externalAccesses.has(rawName) ||
              ancestorMembers.has(rawName) ||
              (!t.isClassProperty(item) && !t.isClassMethod(item)) ||
              item.kind === 'constructor' ||
              item.accessibility === 'public' ||
              item.accessibility === 'protected' ||
              item.abstract ||
              item.declare ||
              (item.decorators && item.decorators.length > 0) ||
              (t.isClassMethod(item) && !t.isBlockStatement(item.body))
            ) {
              disqualified.add(rawName);
              continue;
            }

            const isStatic = Boolean(item.static);
            if (candidateMap.has(rawName)) {
              if (candidateMap.get(rawName).isStatic !== isStatic) {
                disqualified.add(rawName);
              }
            } else {
              candidateMap.set(rawName, { stripped, isStatic });
            }
          }
        }

        for (const [rawName, info] of candidateMap.entries()) {
          if (existingPrivateNames.has(info.stripped) || disqualified.has(rawName)) {
            candidateMap.delete(rawName);
          }
        }

        if (candidateMap.size === 0) return;

        // Verify all `this._name` accesses inside this class are valid for `#name`
        const memberAccessPaths = [];
        const checkMemberPath = (memPath) => {
          if (
            !t.isThisExpression(memPath.node.object) ||
            memPath.node.computed ||
            !t.isIdentifier(memPath.node.property)
          ) {
            return;
          }
          const rawName = memPath.node.property.name;
          const info = candidateMap.get(rawName);
          if (!info) return;

          if (memPath.parentPath?.isUnaryExpression({ operator: 'delete' })) {
            candidateMap.delete(rawName);
            return;
          }

          const ctx = getEnclosingClassMemberContext(memPath, classPath);
          if (!ctx.validThis || ctx.isStatic !== info.isStatic) {
            candidateMap.delete(rawName);
            return;
          }

          memberAccessPaths.push(memPath);
        };

        classPath.traverse({
          Class(innerClassPath) {
            innerClassPath.skip();
          },
          MemberExpression: checkMemberPath,
          OptionalMemberExpression: checkMemberPath,
        });

        if (candidateMap.size === 0) return;

        // Rewrite `this._name` -> `this.#name`
        for (const memPath of memberAccessPaths) {
          const rawName = memPath.node.property.name;
          const info = candidateMap.get(rawName);
          if (!info) continue;
          memPath.node.property = t.privateName(t.identifier(info.stripped));
          mutated = true;
        }

        // Convert declarations `_name` -> `#name`
        for (const bodyItemPath of classPath.get('body.body')) {
          const item = bodyItemPath.node;
          if (item.computed || !t.isIdentifier(item.key)) continue;
          const info = candidateMap.get(item.key.name);
          if (!info) continue;

          if (bodyItemPath.isClassProperty()) {
            const next = t.classPrivateProperty(
              t.privateName(t.identifier(info.stripped)),
              item.value,
              item.typeAnnotation,
              item.decorators,
              Boolean(item.static)
            );
            if (item.comments) next.comments = item.comments;
            bodyItemPath.replaceWith(next);
            mutated = true;
          } else if (bodyItemPath.isClassMethod()) {
            const next = t.classPrivateMethod(
              item.kind,
              t.privateName(t.identifier(info.stripped)),
              item.params,
              item.body,
              Boolean(item.static)
            );
            next.async = Boolean(item.async);
            next.generator = Boolean(item.generator);
            if (item.returnType) next.returnType = item.returnType;
            if (item.typeParameters) next.typeParameters = item.typeParameters;
            if (item.comments) next.comments = item.comments;
            bodyItemPath.replaceWith(next);
            mutated = true;
          }
        }
      },
    });

    return mutated ? print(ast, {}, source) : source;
  },
};
