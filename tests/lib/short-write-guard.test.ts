import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * writeSync makes one write and returns how many bytes went in. On a full disk that is fewer than asked, without an
 * error. Code that drops the number goes on with a cut file. Use writeFileSync(fd, ...), which writes everything or
 * throws, replaceFileSync from src/lib/atomic-write.ts, or a loop over the returned number.
 */
const ALLOWED: Record<string, string> = {
  "src/lib/flock.ts": "a note about the holder of the lock; the kernel's lock counts, and the note is written again at every start",
};

const KEEPS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
/** Lines that call writeSync without keeping or comparing its number, or that give it another name. */
function dropped(text: string): number[] {
  const source = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true), lines: number[] = [];
  const kept = (name: ts.Node): boolean => {
    if (ts.isImportSpecifier(name.parent)) return !name.parent.propertyName;
    const callee = ts.isPropertyAccessExpression(name.parent) ? name.parent : name;
    if (!ts.isCallExpression(callee.parent) || callee.parent.expression !== callee) return false;
    const user = callee.parent.parent;
    return ts.isVariableDeclaration(user) || (ts.isBinaryExpression(user) && KEEPS.has(user.operatorToken.kind));
  };
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === "writeSync" && !kept(node))
      lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

test("no code in src or scripts drops the number that writeSync returns", () => {
  const root = join(import.meta.dir, "../..");
  const found = ["src", "scripts"].flatMap(folder => readdirSync(join(root, folder), { recursive: true, encoding: "utf8" }).map(name => `${folder}/${name}`))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file)).sort()
    .flatMap(file => dropped(readFileSync(join(root, file), "utf8")).map(line => ({ file, line })));
  expect(found.filter(({ file }) => !(file in ALLOWED))).toEqual([]);
  expect(found.map(({ file }) => file)).toEqual(Object.keys(ALLOWED)); // One call each, and no exception without its call.
});

test("the check sees each way to drop the number and lets a kept one pass", () => {
  for (const bad of ["writeSync(fd, data);", "fs.writeSync(fd, data);", "try { writeSync(fd, data); fsyncSync(fd); } finally {}", "void writeSync(fd, data);",
    "ok && writeSync(fd, data);", "const put = () => writeSync(fd, data);", "const put = fs.writeSync;", 'import { writeSync as put } from "node:fs";',
    "const { writeSync: put } = fs;", 'fs["writeSync"](fd, data);']) expect([bad, dropped(bad)]).toEqual([bad, [1]]);
  for (const good of ['import { writeSync } from "node:fs";', "const n = writeSync(fd, data, at, left);", "at += fs.writeSync(fd, data, at, left);", "n = writeSync(fd, data);",
    "if (writeSync(fd, data) !== data.length) throw Error();", "// writeSync(fd, data);", "writeFileSync(fd, data);"]) expect([good, dropped(good)]).toEqual([good, []]);
});
