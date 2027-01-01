import ts from 'typescript';
import entries from './session-date-exemptions.json';
import { dateViolations, sourceFiles, type DateSource, type DateExemption } from './session-date-audit';

// Keep dashboard exceptions tied to the actual reads. Consume each at most once.
const dashboard = [
  { path: 'src/dashboard/server.ts', read: 'statSync(path)', reason: 'A transition to unknown invalidates the short-lived overview cache.' },
  { path: 'src/dashboard/server.ts', read: 'readFileSync(outsidePath, "utf8")', reason: 'Display-only history must not prevent startup.' },
  { path: 'src/dashboard/server.ts', read: 'readdirSync(root)', reason: 'No transcript path is returned without a match.' },
  { path: 'src/dashboard/hand-reading.ts', read: 'fd.stat()', reason: 'Ignore a manual reading unless its file permissions are verified.' },
  { path: 'src/dashboard/vendor-sources.ts', read: 'file.stat()', reason: 'Do not assert identity matches without a private file.' },
  { path: 'src/dashboard/vendor-sources.ts', read: "file.readFile('utf8')", reason: 'An unread pair proves no identity match.' },
];

function name(node: ts.Expression) {
  return ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : '';
}

function fileRead(call: ts.CallExpression) {
  const method = call.expression;
  if (/^(?:readFile|readdir|l?stat)(?:Sync)?$/.test(name(method))) return true;
  return ts.isPropertyAccessExpression(method) && /^(text|json|arrayBuffer|bytes)$/.test(method.name.text)
    && ts.isCallExpression(method.expression) && method.expression.expression.getText() === 'Bun.file';
}

function handlesError(node: ts.Node): boolean {
  if (ts.isThrowStatement(node)) return true;
  if (ts.isStringLiteralLike(node) && node.text === 'ENOENT' &&
      (ts.isBinaryExpression(node.parent) || ts.isCaseClause(node.parent))) return true;
  return !ts.isFunctionLike(node) && !!ts.forEachChild(node, handlesError);
}

// Walk only the nodes spanning this line. Strings containing a directive are not comments.
function hasReason(tree: ts.SourceFile, line: number, rule: string) {
  const start = tree.getLineStarts()[line];
  const end = tree.getLineEndOfPosition(start);
  const directive = new RegExp('^//\\s*' + rule + ':\\s*\\S');
  function matches(node: ts.Node): boolean {
    if (node.end < start || node.pos > end) return false;
    if (node.end <= end && ts.getTrailingCommentRanges(tree.text, node.end)?.some(
      c => directive.test(tree.text.slice(c.pos, c.end)))) return true;
    return node.getChildren(tree).some(matches);
  }
  return matches(tree);
}

function launchesBun(call: ts.CallExpression) {
  const method = name(call.expression);
  if (!/^(spawn|execFile|exec)(Sync)?$/.test(method)) return false;
  let arg = call.arguments[0];
  if (!arg) return false;
  if (ts.isObjectLiteralExpression(arg)) {
    const cmd = arg.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText() === 'cmd');
    if (!cmd || !ts.isPropertyAssignment(cmd)) return false;
    arg = cmd.initializer;
  }
  if (ts.isArrayLiteralExpression(arg)) arg = arg.elements[0];
  return arg && ts.isStringLiteralLike(arg) && (/^exec(Sync)?$/.test(method) ? /^bun(?:\s|$)/.test(arg.text) : arg.text === 'bun');
}

export function checkFast(files: DateSource[], exemptions: DateExemption[], accepted = dashboard) {
  const errors = dateViolations(files, exemptions).map(error => error.replace(': cannot exempt', ':1: cannot exempt'));
  const remaining = new Set(accepted);
  for (const { path, text } of files) {
    if (!/^(src|tests|ratchet|scripts)\/.*\.[cm]?[jt]sx?$/.test(path)) continue;
    const src = path.startsWith('src/');
    if (!/\b(spawn|execFile|exec)(Sync)?\b/.test(text) && !(src && /\bcatch\b/.test(text))) continue;
    const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const reported = new Set<ts.Node>();
    function report(node: ts.Node, rule: string, advice: string) {
      if (reported.has(node)) return;
      reported.add(node);
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart());
      if (!hasReason(tree, line, rule)) {
        errors.push(path + ':' + (line + 1) + ': ' + advice + ' or explain with // ' + rule + ': <why>');
      }
    }
    function swallowed(read: ts.CallExpression, handler: ts.Node, at: ts.Node) {
      if (handlesError(handler)) return;
      for (const entry of remaining) {
        if (entry.path === path && entry.read === read.getText() && entry.reason.trim()) {
          remaining.delete(entry);
          return;
        }
      }
      report(at, 'read-failure', 'check ENOENT before falling back');
    }
    function visit(node: ts.Node, catcher?: ts.CatchClause) {
      if (ts.isTryStatement(node)) {
        visit(node.tryBlock, node.catchClause ?? catcher);
        if (node.catchClause) visit(node.catchClause, catcher);
        if (node.finallyBlock) visit(node.finallyBlock, catcher);
        return;
      }
      if (ts.isFunctionLike(node)) catcher = undefined;
      if (ts.isCallExpression(node)) {
        if (launchesBun(node)) report(node, 'bun-by-name', 'use process.execPath');
        if (src && fileRead(node)) {
          const access = node.parent;
          if (ts.isPropertyAccessExpression(access) && access.name.text === 'catch' && ts.isCallExpression(access.parent)) {
            const handler = access.parent.arguments[0];
            if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)))
              swallowed(node, handler.body, access.name);
          } else if (catcher) swallowed(node, catcher.block, catcher);
        }
      }
      ts.forEachChild(node, child => visit(child, catcher));
    }
    visit(tree);
  }
  for (const entry of remaining) errors.push(entry.path + ':1: remove stale dashboard exception for ' + entry.read);
  return errors;
}

if (import.meta.main) {
  const errors = checkFast(sourceFiles(process.cwd(), entries.map(e => e.path)), entries);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
