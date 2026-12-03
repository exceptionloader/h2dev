import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** Form eines Schlüssels der Sprachdateien (dieselbe Regel prüft packages/content). */
const KEY_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
/** Funktionen, deren erstes Argument ein Schlüssel ist. */
const KEY_CALLS: ReadonlySet<string> = new Set(['t', 'msg', 'UserError']);
/** Eigenschaften, über die Text auf den Bildschirm kommt. */
const TEXT_SINKS: ReadonlySet<string> = new Set([
  'textContent',
  'innerText',
  'innerHTML',
  'placeholder',
  'title',
  'alt',
  'ariaLabel',
]);
const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set(['aria-label', 'placeholder', 'title', 'alt']);

export interface SourceFile {
  name: string;
  text: string;
}

export interface ScanResult {
  /** Schlüssel, die der Code benutzt: Argumente von t()/msg() und alle Literale in Schlüsselform. */
  keys: Map<string, string>;
  /** Stellen, an denen ein fester Text für den Spieler im Code steht. */
  literals: string[];
}

function calleeName(node: ts.CallExpression | ts.NewExpression): string | null {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

/** Fester Textanteil eines Literals. Bei Vorlagen stehen die Einschübe als Leerzeichen da. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ');
  }
  return null;
}

/**
 * Sieht ein Literal nach einem Satz oder einer Beschriftung aus? Grobe Prüfung: Umlaute, ein
 * großgeschriebenes Wort mit weiterem Text dahinter, oder ein Satzende. Technische Namen wie
 * "ShiftLeft", CSS-Klassen und SVG-Pfade fallen nicht darunter.
 */
export function looksLikeText(value: string): boolean {
  if (/[äöüÄÖÜß]/.test(value)) return true;
  if (/^\p{Lu}\p{Ll}+[ ,:!?]+[\p{L}.]/u.test(value)) return true;
  return /\s/.test(value) && /\p{Ll}{2,}[.!?]$/u.test(value);
}

function isInside(node: ts.Node, test: (ancestor: ts.Node) => boolean): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (test(current)) return true;
  }
  return false;
}

/** Durchsucht Quelltext nach benutzten Schlüsseln und nach festen Texten für den Spieler. */
export function scanSource(file: SourceFile, result: ScanResult): void {
  const source = ts.createSourceFile(file.name, file.text, ts.ScriptTarget.ES2022, true);
  const where = (node: ts.Node): string => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    return `${file.name}:${line + 1}`;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = calleeName(node);
      const first = node.arguments?.[0];
      if (name !== null && KEY_CALLS.has(name) && first) {
        const key = literalText(first);
        // Kein Literal (Tabelle, Bedingung): Die Literale darin findet die Prüfung weiter unten.
        if (key !== null) result.keys.set(key, where(first));
      }
      if (name === 'setAttribute' && node.arguments?.length === 2) {
        const attribute = literalText(node.arguments[0]!);
        const value = literalText(node.arguments[1]!);
        if (attribute !== null && TEXT_ATTRIBUTES.has(attribute) && value !== null) {
          result.literals.push(`${where(node)}: ${attribute}="${value}"`);
        }
      }
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      TEXT_SINKS.has(node.left.name.text)
    ) {
      const value = literalText(node.right);
      if (value !== null && /\p{L}/u.test(value)) {
        result.literals.push(`${where(node)}: ${node.left.name.text} = "${value}"`);
      }
    }

    const text = literalText(node);
    if (text !== null) {
      if (KEY_PATTERN.test(text)) result.keys.set(text, where(node));
      // Meldungen in "new Error(...)" sind für Entwickler und erscheinen nie auf dem Bildschirm.
      const developerError = isInside(
        node,
        (ancestor) => ts.isNewExpression(ancestor) && calleeName(ancestor) === 'Error',
      );
      if (!developerError && !KEY_PATTERN.test(text) && looksLikeText(text)) {
        result.literals.push(`${where(node)}: "${text}"`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

export function scanSources(files: readonly SourceFile[]): ScanResult {
  const result: ScanResult = { keys: new Map(), literals: [] };
  for (const file of files) scanSource(file, result);
  return result;
}

/** Schlüssel, die in mindestens einer Sprachdatei fehlen, mit Fundstelle und Sprache. */
export function missingKeys(
  keys: ReadonlyMap<string, string>,
  tables: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): string[] {
  const missing: string[] = [];
  for (const [key, where] of keys) {
    for (const [locale, table] of Object.entries(tables)) {
      if (!Object.hasOwn(table, key)) missing.push(`${where}: "${key}" fehlt in ${locale}.json`);
    }
  }
  return missing;
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (/\.ts$/.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path);
  }
  return files;
}

/** Alle TypeScript-Dateien des Clients. */
export function clientSources(): SourceFile[] {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  return walk(root)
    .sort()
    .map((path) => ({ name: path.slice(root.length), text: readFileSync(path, 'utf8') }));
}

export function readTable(locale: string): Record<string, unknown> {
  const url = new URL(`../../../packages/content/i18n/${locale}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
}

/** Text in index.html außerhalb von Tags, Kommentaren und dem Titel (der Name des Spiels). */
export function htmlTexts(html: string): string[] {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|title|h1)\b[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]*>/g, '\n');
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
