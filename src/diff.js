const COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
};

/**
 * Compute line-level edit operations using Myers/LCS dynamic programming.
 * @param {string[]} oldLines
 * @param {string[]} newLines
 */
function computeLineOps(oldLines, newLines) {
  const m = oldLines.length;
  const n = newLines.length;

  let start = 0;
  while (start < m && start < n && oldLines[start] === newLines[start]) {
    start++;
  }

  let endOld = m - 1;
  let endNew = n - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }

  const ops = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: 'equal', line: oldLines[i], oldNo: i + 1, newNo: i + 1 });
  }

  const midOld = oldLines.slice(start, endOld + 1);
  const midNew = newLines.slice(start, endNew + 1);
  const mm = midOld.length;
  const nn = midNew.length;

  const dp = Array.from({ length: mm + 1 }, () => new Uint32Array(nn + 1));
  for (let i = mm - 1; i >= 0; i--) {
    for (let j = nn - 1; j >= 0; j--) {
      if (midOld[i] === midNew[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < mm && j < nn) {
    if (midOld[i] === midNew[j]) {
      ops.push({
        type: 'equal',
        line: midOld[i],
        oldNo: start + i + 1,
        newNo: start + j + 1,
      });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'delete', line: midOld[i], oldNo: start + i + 1 });
      i++;
    } else {
      ops.push({ type: 'insert', line: midNew[j], newNo: start + j + 1 });
      j++;
    }
  }
  while (i < mm) {
    ops.push({ type: 'delete', line: midOld[i], oldNo: start + i + 1 });
    i++;
  }
  while (j < nn) {
    ops.push({ type: 'insert', line: midNew[j], newNo: start + j + 1 });
    j++;
  }

  const suffixCount = m - 1 - endOld;
  for (let k = 0; k < suffixCount; k++) {
    ops.push({
      type: 'equal',
      line: oldLines[endOld + 1 + k],
      oldNo: endOld + 2 + k,
      newNo: endNew + 2 + k,
    });
  }

  return ops;
}

/**
 * Format a unified diff between `before` (or `null` if created) and `after` (or `null` if deleted).
 * @param {string} filePath
 * @param {string | null} before
 * @param {string | null} after
 * @param {{ context?: number, color?: boolean, appliedRules?: string[] }} [options]
 * @returns {string}
 */
export function formatUnifiedDiff(filePath, before, after, options = {}) {
  if (before === after) return '';

  const context = options.context ?? 3;
  const color = options.color ?? Boolean(process.stdout.isTTY);
  const c = (code, text) => (color ? `${code}${text}${COLORS.reset}` : text);

  const ruleTag =
    options.appliedRules && options.appliedRules.length > 0
      ? ` ${c(COLORS.yellow, `[${options.appliedRules.join(' -> ')}]`)}`
      : '';

  if (before === null && after !== null) {
    const newLines = after.split(/\r?\n/);
    const out = [
      `${c(COLORS.bold, '--- /dev/null')}${ruleTag}`,
      `${c(COLORS.bold, `+++ b/${filePath}`)}`,
      c(COLORS.cyan, `@@ -0,0 +1,${newLines.length} @@`),
      ...newLines.map((line) => c(COLORS.green, `+${line}`)),
    ];
    return out.join('\n');
  }

  if (before !== null && after === null) {
    const oldLines = before.split(/\r?\n/);
    const out = [
      `${c(COLORS.bold, `--- a/${filePath}`)}${ruleTag}`,
      `${c(COLORS.bold, '+++ /dev/null')}`,
      c(COLORS.cyan, `@@ -1,${oldLines.length} +0,0 @@`),
      ...oldLines.map((line) => c(COLORS.red, `-${line}`)),
    ];
    return out.join('\n');
  }

  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  const ops = computeLineOps(oldLines, newLines);

  const changedIndices = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changedIndices.push(idx);
  });
  if (changedIndices.length === 0) return '';

  const hunks = [];
  let current = {
    start: Math.max(0, changedIndices[0] - context),
    end: Math.min(ops.length - 1, changedIndices[0] + context),
  };

  for (let k = 1; k < changedIndices.length; k++) {
    const idx = changedIndices[k];
    const nextStart = Math.max(0, idx - context);
    const nextEnd = Math.min(ops.length - 1, idx + context);
    if (nextStart <= current.end + 1) {
      current.end = Math.max(current.end, nextEnd);
    } else {
      hunks.push(current);
      current = { start: nextStart, end: nextEnd };
    }
  }
  hunks.push(current);

  const out = [
    `${c(COLORS.bold, `--- a/${filePath}`)}${ruleTag}`,
    `${c(COLORS.bold, `+++ b/${filePath}`)}`,
  ];

  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const firstOld = slice.find((o) => o.oldNo !== undefined)?.oldNo ?? 1;
    const firstNew = slice.find((o) => o.newNo !== undefined)?.newNo ?? 1;
    const oldCount = slice.filter((o) => o.type !== 'insert').length;
    const newCount = slice.filter((o) => o.type !== 'delete').length;

    out.push(c(COLORS.cyan, `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`));
    for (const op of slice) {
      if (op.type === 'equal') {
        out.push(c(COLORS.dim, ` ${op.line}`));
      } else if (op.type === 'delete') {
        out.push(c(COLORS.red, `-${op.line}`));
      } else {
        out.push(c(COLORS.green, `+${op.line}`));
      }
    }
  }

  return out.join('\n');
}
