/**
 * Codemod: dedupe-imports
 *
 * Merges duplicate `ImportDeclaration` statements from the same module specifier
 * while respecting ESM syntax constraints (`* as ns` cannot combine with `{ named }`),
 * import attributes, TypeScript `import type` semantics, and standalone side-effect imports.
 */

function getSpecifierImportedName(spec, t) {
  if (t.isIdentifier(spec.imported)) return spec.imported.name;
  if (t.isStringLiteral(spec.imported)) return spec.imported.value;
  return '';
}

function serializeAttributes(node, t) {
  const attrs = node.attributes ?? node.assertions ?? [];
  if (!attrs.length) return '';
  return attrs
    .map((a) => {
      const k = t.isIdentifier(a.key) ? a.key.name : a.key.value;
      const v = t.isStringLiteral(a.value) ? a.value.value : '';
      return `${k}:${v}`;
    })
    .sort()
    .join('|');
}

function hasRuntimeSpecifier(stmt) {
  if (stmt.importKind === 'type' || stmt.importKind === 'typeof') return false;
  return stmt.specifiers.some((s) => s.importKind !== 'type' && s.importKind !== 'typeof');
}

function sameSpecifierList(prevSpecs, nextSpecs) {
  if (prevSpecs.length !== nextSpecs.length) return false;
  for (let i = 0; i < prevSpecs.length; i++) {
    if (prevSpecs[i] !== nextSpecs[i]) return false;
  }
  return true;
}

export default {
  name: 'dedupe-imports',
  description: 'Merge duplicate import declarations from the same module specifier',
  flavors: ['vanilla', 'esm', 'typescript'],
  frameworks: ['*'],
  defaultOptions: {},

  transform({ filePath, source, api }) {
    if (!source.includes('import')) return source;

    const { parse, print, t } = api;
    const ast = parse(source, { filePath, errorRecovery: true });
    const body = ast.program.body;

    // Group top-level ImportDeclarations by (source, importKind, attributes)
    const groups = new Map();
    for (let idx = 0; idx < body.length; idx++) {
      const stmt = body[idx];
      if (!t.isImportDeclaration(stmt)) continue;

      const kind =
        stmt.importKind === 'type' || stmt.importKind === 'typeof' ? stmt.importKind : 'value';
      const attrKey = serializeAttributes(stmt, t);
      const key = `${kind}\0${stmt.source.value}\0${attrKey}`;

      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ stmt, idx });
    }

    const indicesToRemove = new Set();
    let mutated = false;

    for (const entries of groups.values()) {
      if (entries.length < 2) continue;

      const anyRuntimeSpec = entries.some(({ stmt }) => hasRuntimeSpecifier(stmt));
      const anySideEffectOnly = entries.some(({ stmt }) => stmt.specifiers.length === 0);
      const anyInlineTypeOnly = entries.some(
        ({ stmt }) =>
          stmt.specifiers.length > 0 &&
          stmt.importKind !== 'type' &&
          stmt.importKind !== 'typeof' &&
          !hasRuntimeSpecifier(stmt)
      );

      // Collect deduplicated specifiers across the group
      const defaultSpecs = [];
      const defaultSeen = new Set();

      const nsEntries = []; // { spec, entry }
      const nsSeen = new Set();

      const namedSpecs = [];
      const namedSeen = new Map(); // `${imported}\0${local}` -> spec

      for (const entry of entries) {
        const { stmt } = entry;
        for (const spec of stmt.specifiers) {
          if (t.isImportDefaultSpecifier(spec)) {
            if (!defaultSeen.has(spec.local.name)) {
              defaultSeen.add(spec.local.name);
              defaultSpecs.push(spec);
            }
          } else if (t.isImportNamespaceSpecifier(spec)) {
            if (!nsSeen.has(spec.local.name)) {
              nsSeen.add(spec.local.name);
              nsEntries.push({ spec, entry });
            } else {
              // Duplicate `* as ns` with same local name -> will be removed
            }
          } else if (t.isImportSpecifier(spec)) {
            const importedName = getSpecifierImportedName(spec, t);
            const mapKey = `${importedName}\0${spec.local.name}`;
            const existing = namedSeen.get(mapKey);
            if (!existing) {
              namedSeen.set(mapKey, spec);
              namedSpecs.push(spec);
            } else if (
              (existing.importKind === 'type' || existing.importKind === 'typeof') &&
              spec.importKind !== 'type' &&
              spec.importKind !== 'typeof'
            ) {
              // Upgrade inline `type` specifier to runtime value specifier
              existing.importKind = null;
              mutated = true;
            }
          }
        }
      }

      // Extra distinct default local names become `{ default as otherLocal }`
      if (defaultSpecs.length > 1) {
        for (let i = 1; i < defaultSpecs.length; i++) {
          const extra = defaultSpecs[i];
          const mapKey = `default\0${extra.local.name}`;
          if (!namedSeen.has(mapKey)) {
            const asNamed = t.importSpecifier(t.identifier(extra.local.name), t.identifier('default'));
            namedSeen.set(mapKey, asNamed);
            namedSpecs.push(asNamed);
          }
        }
      }
      const primaryDefault = defaultSpecs[0] ?? null;

      // Case 1: Only side-effect imports (`import './x'; import './x';`)
      if (!primaryDefault && nsEntries.length === 0 && namedSpecs.length === 0) {
        for (let i = 1; i < entries.length; i++) {
          indicesToRemove.add(entries[i].idx);
        }
        mutated = true;
        continue;
      }

      // Edge case: `import './x'` + `import { type Foo } from './x'` with zero runtime specifiers.
      // Keep one standalone side-effect `import './x'` so runtime module execution is preserved.
      let preservedSideEffectEntry = null;
      if (anySideEffectOnly && anyInlineTypeOnly && !anyRuntimeSpec) {
        preservedSideEffectEntry = entries.find(({ stmt }) => stmt.specifiers.length === 0) ?? null;
      }

      const keptEntries = new Set();
      if (preservedSideEffectEntry) {
        keptEntries.add(preservedSideEffectEntry);
      }

      const candidatePool = entries.filter((e) => e !== preservedSideEffectEntry);

      // Case 2: Namespace imports exist, no named imports
      if (nsEntries.length > 0 && namedSpecs.length === 0) {
        // First namespace import can also host `primaryDefault` (`import Def, * as ns from './x'`)
        const firstTarget = candidatePool[0];
        keptEntries.add(firstTarget);
        const firstNextSpecs = primaryDefault
          ? [primaryDefault, nsEntries[0].spec]
          : [nsEntries[0].spec];
        if (!sameSpecifierList(firstTarget.stmt.specifiers, firstNextSpecs)) {
          firstTarget.stmt.specifiers = firstNextSpecs;
          mutated = true;
        }

        for (let i = 1; i < nsEntries.length; i++) {
          const target =
            keptEntries.has(nsEntries[i].entry)
              ? candidatePool.find((e) => !keptEntries.has(e))
              : nsEntries[i].entry;
          keptEntries.add(target);
          const nextSpecs = [nsEntries[i].spec];
          if (!sameSpecifierList(target.stmt.specifiers, nextSpecs)) {
            target.stmt.specifiers = nextSpecs;
            mutated = true;
          }
        }
      } else if (nsEntries.length === 0) {
        // Case 3: Default and/or named imports only -> merge all into first AST node
        const target = candidatePool[0];
        keptEntries.add(target);
        const nextSpecs = primaryDefault ? [primaryDefault, ...namedSpecs] : [...namedSpecs];
        if (!sameSpecifierList(target.stmt.specifiers, nextSpecs)) {
          target.stmt.specifiers = nextSpecs;
          mutated = true;
        }
      } else {
        // Case 4: Both `* as ns` and `{ named }` exist -> ESM requires separate declarations!
        // Keep each distinct `* as ns` in its own declaration, and merge `primaryDefault + namedSpecs` into another.
        const nsSet = new Set();
        for (const { spec, entry } of nsEntries) {
          const target = !keptEntries.has(entry)
            ? entry
            : candidatePool.find((e) => !keptEntries.has(e));
          keptEntries.add(target);
          nsSet.add(target);
          const nextSpecs = [spec];
          if (!sameSpecifierList(target.stmt.specifiers, nextSpecs)) {
            target.stmt.specifiers = nextSpecs;
            mutated = true;
          }
        }

        const namedTarget = candidatePool.find((e) => !nsSet.has(e) && !keptEntries.has(e));
        if (namedTarget) {
          keptEntries.add(namedTarget);
          const nextSpecs = primaryDefault ? [primaryDefault, ...namedSpecs] : [...namedSpecs];
          if (!sameSpecifierList(namedTarget.stmt.specifiers, nextSpecs)) {
            namedTarget.stmt.specifiers = nextSpecs;
            mutated = true;
          }
        }
      }

      for (const entry of entries) {
        if (!keptEntries.has(entry)) {
          indicesToRemove.add(entry.idx);
          mutated = true;
        }
      }
    }

    if (!mutated) return source;

    // Remove absorbed ImportDeclarations in reverse order while preserving leading header comments
    const sortedRemove = Array.from(indicesToRemove).sort((a, b) => b - a);
    for (const removeIdx of sortedRemove) {
      const removedStmt = body[removeIdx];
      const leadingComments = (removedStmt.comments ?? []).filter((c) => c.leading);
      body.splice(removeIdx, 1);
      if (leadingComments.length > 0 && body[removeIdx]) {
        body[removeIdx].comments = [...leadingComments, ...(body[removeIdx].comments ?? [])];
      }
    }

    return print(ast, {}, source);
  },
};
