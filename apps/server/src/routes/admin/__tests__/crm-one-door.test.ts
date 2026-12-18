/**
 * One door for CRM writes, checked on the syntax tree (no regex).
 *
 * - The route module uses the audit object once: audit.log inside commitAudited.
 *   Any alias, destructuring, bracket access or other audit method fails, and
 *   so does any other import of an audit or security module (or of a name
 *   containing audit), a dynamic import and require.
 * - The route module never reaches insert, update, delete or execute, the raw
 *   driver ($client, session, client, query, run, raw) or reflection
 *   (Reflect, eval, Function, globalThis, property descriptors), by dot,
 *   bracket, destructuring or computed access. The only allowed raw is
 *   c.req.raw, the incoming Request.
 * - crm_activities has one writer, insertCrmActivity, across all non-test
 *   source in apps and packages (aliases, raw SQL and other writers fail).
 *   Every non-test file in packages/db/src/queries is also scanned for the raw
 *   driver ($client), sql.raw with a non-literal argument, and string
 *   concatenation that spells crm_activities.
 *
 * - The route module's relative imports are an allowlist: lib/access,
 *   lib/api-roles and lib/crm-enabled, nothing else.
 * - The four CRM tables and the CRM write functions are referenced only from
 *   apps/server/src/routes/admin/crm.ts (functions) and
 *   packages/db/src/queries/crm.ts (functions and tables), across all non-test
 *   source in apps and packages. Allowances, each by shape and not by file:
 *   the schema directory (the definitions), derived schemas
 *   (createSelectSchema, createInsertSchema, getTableColumns, getTableName,
 *   which is how the generated contracts use the tables) and type-only uses
 *   (typeof table.$inferSelect, as in packages/db/src/types/database.ts).
 *   Test files are not scanned; they build their own fixtures and are not
 *   shipped. A new reader or writer must be added here on purpose.
 *
 * A database trigger or REVOKE on crm_activities is the durable follow-up;
 * this check guards the source until then.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const ROUTE_FILE = join(here, '..', 'crm.ts');
const REPO_ROOT = join(here, '..', '..', '..', '..', '..', '..');
const SCHEMA_DIR = join('packages', 'db', 'src', 'schema');
const ACTIVITIES_WRITER = join('packages', 'db', 'src', 'queries', 'crm.ts');
const QUERIES_DIR = join('packages', 'db', 'src', 'queries');
const WRITE_MEMBERS = new Set(['insert', 'update', 'delete', 'execute']);
/** Members that reach the raw driver or read a property by a runtime name. */
const ESCAPE_MEMBERS = new Set([
  '$client',
  'session',
  'client',
  'query',
  'run',
  'raw',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'getOwnPropertyNames',
  'getPrototypeOf',
  'defineProperty',
]);
/** Globals that call or read members by a runtime name. */
const ESCAPE_GLOBALS = new Set(['Reflect', 'eval', 'Function', 'globalThis', 'require']);
const ROUTE_REL = join('apps', 'server', 'src', 'routes', 'admin', 'crm.ts');
const ALLOWED_RELATIVE_IMPORTS = [
  '../../lib/access.js',
  '../../lib/api-roles.js',
  '../../lib/crm-enabled.js',
];
const CRM_TABLES = ['crmOrganizations', 'crmContacts', 'crmDeals', 'crmActivities'];
const CRM_SQL_TABLES = ['crm_organizations', 'crm_contacts', 'crm_deals', 'crm_activities'];
const CRM_WRITERS = new Set([
  'createCrmOrganization',
  'updateCrmOrganization',
  'createCrmContact',
  'updateCrmContact',
  'createCrmDeal',
  'updateCrmDeal',
  'setCrmArchived',
  'insertCrmActivity',
  'moveCrmDealStage',
]);
/** Text that makes a source file worth parsing for the CRM checks. */
const CRM_MENTIONS = [...CRM_TABLES, ...CRM_SQL_TABLES, ...CRM_WRITERS, 'queries/crm'];
/** Callees that only derive a schema or metadata from a table; they write nothing. */
const DERIVE_CALLEES = new Set([
  'createSelectSchema',
  'createInsertSchema',
  'getTableColumns',
  'getTableName',
]);
const AUDIT_MODULE = '@revealui/core/security';
const AUDIT_MODULE_NAMES = new Set(['audit', 'getClientIp']);

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function enclosingFunctionName(node: ts.Node): string | undefined {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
  }
  return undefined;
}

function isImportName(node: ts.Node): boolean {
  return (
    ts.isImportSpecifier(node.parent) ||
    ts.isImportClause(node.parent) ||
    ts.isNamespaceImport(node.parent)
  );
}

/** Identifier uses of a name, excluding import bindings and property names (x.name, { name: 1 }). */
function identifierUses(source: ts.SourceFile, name: string): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name && !isImportName(node)) {
      const parent = node.parent;
      const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isKey = ts.isPropertyAssignment(parent) && parent.name === node;
      if (!(isMemberName || isKey)) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Every way a member can be reached: .name, ['name'], { name } = x, or a computed key. */
function memberReferences(source: ts.SourceFile): { name: string; computed: boolean }[] {
  const refs: { name: string; computed: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) refs.push({ name: node.name.text, computed: false });
    if (ts.isElementAccessExpression(node)) {
      const arg = node.argumentExpression;
      if (ts.isStringLiteralLike(arg)) refs.push({ name: arg.text, computed: false });
      else if (!ts.isNumericLiteral(arg)) refs.push({ name: arg.getText(source), computed: true });
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) {
        refs.push({ name: key.text, computed: false });
      } else {
        refs.push({ name: key.getText(source), computed: true });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return refs;
}

function importsFrom(source: ts.SourceFile, moduleName: string): string[] {
  const names: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== moduleName) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        names.push(
          element.propertyName
            ? `${element.propertyName.text} as ${element.name.text}`
            : element.name.text,
        );
      }
    } else if (statement.importClause) {
      names.push('default-or-namespace');
    }
  }
  return names;
}

// -----------------------------------------------------------------------------
// Violation finders (also run against bad fixtures below)
// -----------------------------------------------------------------------------

/** An audit or security module, by package or path: only AUDIT_MODULE is allowed, for two names. */
function isAuditOrSecurityModule(moduleName: string): boolean {
  const lower = moduleName.toLowerCase();
  return lower.includes('audit') || lower.includes('security');
}

/** Imports that could reach a second audit writer: other audit or security modules, audit names, dynamic loads. */
function importViolations(source: ts.SourceFile): string[] {
  const problems: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const moduleName = node.moduleSpecifier.text;
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const named = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
      if (isAuditOrSecurityModule(moduleName) && moduleName !== AUDIT_MODULE) {
        problems.push(`import from ${moduleName}`);
      }
      if (
        moduleName === AUDIT_MODULE &&
        (clause?.name || (bindings && !ts.isNamedImports(bindings)))
      ) {
        problems.push(`default or namespace import from ${moduleName}`);
      }
      for (const element of named) {
        const imported = (element.propertyName ?? element.name).text;
        const allowed = moduleName === AUDIT_MODULE && AUDIT_MODULE_NAMES.has(imported);
        if (moduleName === AUDIT_MODULE && !allowed) {
          problems.push(`unexpected import ${imported} from ${moduleName}`);
        }
        if (!allowed && imported.toLowerCase().includes('audit')) {
          problems.push(`audit name ${imported} imported from ${moduleName}`);
        }
      }
    }
    if (ts.isImportEqualsDeclaration(node)) problems.push('import = require(...)');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      problems.push('dynamic import()');
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isAuditOrSecurityModule(node.moduleSpecifier.text)
    ) {
      problems.push(`re-export from ${node.moduleSpecifier.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return problems;
}

function auditViolations(source: ts.SourceFile): string[] {
  const problems: string[] = importViolations(source);
  const imported = importsFrom(source, AUDIT_MODULE);
  for (const name of imported) {
    if (!AUDIT_MODULE_NAMES.has(name)) problems.push(`unexpected import ${name}`);
  }
  const uses = identifierUses(source, 'audit');
  const logCalls = uses.filter((use) => {
    const parent = use.parent;
    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== use) return false;
    if (parent.name.text !== 'log') return false;
    return ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
  });
  if (uses.length !== 1 || logCalls.length !== 1) {
    problems.push(`audit must be used exactly once, as audit.log(...); found ${uses.length} uses`);
  } else if (enclosingFunctionName(logCalls[0] as ts.Node) !== 'commitAudited') {
    problems.push('audit.log is outside commitAudited');
  }
  return problems;
}

/** c.req.raw (the incoming Request, passed to getClientIp) is the one allowed raw member. */
function isRequestRaw(node: ts.Node, source: ts.SourceFile): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'raw' &&
    node.expression.getText(source) === 'c.req'
  );
}

function writeAccessViolations(source: ts.SourceFile): string[] {
  const problems = memberReferences(source)
    .filter((ref) => WRITE_MEMBERS.has(ref.name) || ESCAPE_MEMBERS.has(ref.name) || ref.computed)
    .map((ref) => {
      if (ref.computed) return `computed access [${ref.name}]`;
      return WRITE_MEMBERS.has(ref.name)
        ? `write member ${ref.name}`
        : `driver or reflection member ${ref.name}`;
    });
  // memberReferences lists every .raw; drop the one allowed c.req.raw per occurrence.
  let requestRaws = 0;
  const visit = (node: ts.Node): void => {
    if (isRequestRaw(node, source)) requestRaws += 1;
    if (
      ts.isIdentifier(node) &&
      ESCAPE_GLOBALS.has(node.text) &&
      !isImportName(node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      problems.push(`global ${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (let i = 0; i < requestRaws; i += 1) {
    const at = problems.indexOf('driver or reflection member raw');
    if (at !== -1) problems.splice(at, 1);
  }
  return problems;
}

/**
 * Non-test source files that mention a CRM table or write function (by name or
 * raw SQL) or the CRM queries module, plus every non-test file in
 * packages/db/src/queries.
 */
function activitySourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        ['node_modules', 'dist', '.next', '.turbo', '__tests__', 'coverage'].includes(entry.name)
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const isSource = ['.ts', '.tsx', '.mts', '.cts'].some((ext) => entry.name.endsWith(ext));
      const isTest = ['.test.', '.spec.'].some((marker) => entry.name.includes(marker));
      if (!isSource || isTest || entry.name.endsWith('.d.ts')) continue;
      const text = readFileSync(full, 'utf8');
      const inQueries = relative(REPO_ROOT, full).startsWith(QUERIES_DIR + sep);
      if (inQueries || CRM_MENTIONS.some((mention) => text.includes(mention))) {
        out.push(full);
      }
    }
  };
  for (const top of ['apps', 'packages']) {
    for (const project of readdirSync(join(REPO_ROOT, top), { withFileTypes: true })) {
      const src = join(REPO_ROOT, top, project.name, 'src');
      if (project.isDirectory()) {
        try {
          walk(src);
        } catch {
          // A project without a src directory has nothing to scan.
        }
      }
    }
  }
  return out;
}

interface ActivityFinding {
  kind: 'insert' | 'other';
  detail: string;
  fn: string | undefined;
}

/** Callees that read the table or derive a schema from it; any other use of the table object is a finding. */
const READ_ONLY_CALLEES = new Set([
  'from',
  'createSelectSchema',
  'createInsertSchema',
  'getTableColumns',
  'getTableName',
]);
const RAW_WRITE_VERBS = ['insert into', 'update', 'delete from', 'truncate'];

/** SQL text that writes a CRM table: a write verb followed closely by its name. */
function isRawActivityWrite(text: string): boolean {
  const lower = text.toLowerCase().split('"').join('');
  return CRM_SQL_TABLES.some((name) => {
    const table = lower.indexOf(name);
    if (table === -1) return false;
    return RAW_WRITE_VERBS.some((verb) => {
      const at = lower.indexOf(verb);
      return at !== -1 && table > at && table - at - verb.length <= 20;
    });
  });
}

/** The text a string expression folds to: literals, parentheses, + and templates of literals. */
function foldString(node: ts.Expression): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return foldString(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldString(node.left);
    const right = foldString(node.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const part = foldString(span.expression);
      if (part === undefined) return undefined;
      text += part + span.literal.text;
    }
    return text;
  }
  return undefined;
}

function isConcatenation(node: ts.Node): node is ts.Expression {
  return (
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
    ts.isTemplateExpression(node)
  );
}

/** True when a concatenation is an operand of a larger one (through parentheses). */
function isInsideConcatenation(node: ts.Node): boolean {
  let parent = node.parent;
  while (parent && ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent !== undefined && isConcatenation(parent);
}

function isRawCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === 'raw';
  return (
    ts.isElementAccessExpression(callee) &&
    ts.isStringLiteralLike(callee.argumentExpression) &&
    callee.argumentExpression.text === 'raw'
  );
}

/** Raw-driver and dynamic SQL shapes that could write the table without naming it. */
function dynamicSqlFindings(source: ts.SourceFile): ActivityFinding[] {
  const findings: ActivityFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isRawCall(node)) {
      const arg = node.arguments[0];
      const literal = arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg));
      if (!literal)
        findings.push({
          kind: 'other',
          detail: 'sql.raw with a non-literal argument',
          fn: undefined,
        });
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === '$client') {
      findings.push({ kind: 'other', detail: 'raw driver $client', fn: undefined });
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === '$client'
    ) {
      findings.push({ kind: 'other', detail: "raw driver ['$client']", fn: undefined });
    }
    if (isConcatenation(node) && !isInsideConcatenation(node)) {
      const folded = foldString(node);
      const lower = folded?.toLowerCase().split('"').join('') ?? '';
      if (CRM_SQL_TABLES.some((name) => lower.includes(name))) {
        findings.push({
          kind: 'other',
          detail: 'concatenated text spelling a CRM table',
          fn: undefined,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function isTypePosition(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    ts.isQualifiedName(parent) ||
    ts.isTypeQueryNode(parent) ||
    ((ts.isPropertySignature(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertyAssignment(parent)) &&
      parent.name === node)
  );
}

/** Every use of the crm_activities table object or name outside the schema directory. */
function activityFindings(source: ts.SourceFile): ActivityFinding[] {
  const findings: ActivityFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && node.propertyName?.text === 'crmActivities') {
      findings.push({ kind: 'other', detail: 'import alias of crmActivities', fn: undefined });
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'crmActivities'
    ) {
      findings.push({ kind: 'other', detail: "bracket access ['crmActivities']", fn: undefined });
    }
    const isText =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node);
    if (isText && isRawActivityWrite(node.text)) {
      findings.push({ kind: 'other', detail: 'raw SQL writing crm_activities', fn: undefined });
    }
    const isTableName =
      ts.isIdentifier(node) &&
      node.text === 'crmActivities' &&
      !isImportName(node) &&
      !isTypePosition(node) &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node);
    const isQualifiedTable =
      ts.isPropertyAccessExpression(node) && node.name.text === 'crmActivities';
    if (isTableName || isQualifiedTable) {
      const parent = node.parent;
      const isColumnRead = ts.isPropertyAccessExpression(parent) && parent.expression === node;
      const call =
        ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)
          ? parent
          : undefined;
      const calleeMember = call ? (call.expression.getText(source).split('.').pop() ?? '') : '';
      if (isColumnRead || (call && READ_ONLY_CALLEES.has(calleeMember))) {
        // Column reads, select().from(table) and schema derivation write nothing.
      } else if (call && calleeMember === 'insert') {
        findings.push({ kind: 'insert', detail: 'insert', fn: enclosingFunctionName(node) });
      } else {
        const text = parent.getText(source).slice(0, 60);
        findings.push({ kind: 'other', detail: `reference used in '${text}'`, fn: undefined });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

/** Relative module specifiers of imports and re-exports, in order. */
function relativeImports(source: ts.SourceFile): string[] {
  const found: string[] = [];
  for (const statement of source.statements) {
    const isModuleStatement =
      ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement);
    const specifier = isModuleStatement ? statement.moduleSpecifier : undefined;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')) {
      found.push(specifier.text);
    }
  }
  return found;
}

function relativeImportViolations(source: ts.SourceFile): string[] {
  return relativeImports(source)
    .filter((specifier) => !ALLOWED_RELATIVE_IMPORTS.includes(specifier))
    .map((specifier) => `relative import ${specifier} is not allowlisted`);
}

/**
 * References to the CRM tables and write functions outside their two modules.
 * `tables` is false for the queries module (it owns the tables).
 */
function crmReferenceFindings(
  source: ts.SourceFile,
  scope: { tables: boolean; writers: boolean; queriesModule: boolean },
): string[] {
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (scope.queriesModule && ts.isStringLiteralLike(node) && node.text.includes('queries/crm')) {
      findings.push(`references the CRM queries module (${node.text})`);
    }
    if (scope.writers) {
      const name = ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
      if (name && CRM_WRITERS.has(name)) findings.push(`references CRM writer ${name}`);
    }
    if (scope.tables) {
      if (
        ts.isImportSpecifier(node) &&
        node.propertyName &&
        CRM_TABLES.includes(node.propertyName.text)
      ) {
        findings.push(`import alias of ${node.propertyName.text}`);
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        CRM_TABLES.includes(node.argumentExpression.text)
      ) {
        findings.push(`bracket access ['${node.argumentExpression.text}']`);
      }
      const isName = ts.isIdentifier(node) && CRM_TABLES.includes(node.text);
      const isMember = ts.isPropertyAccessExpression(node) && CRM_TABLES.includes(node.name.text);
      const isUse =
        (isName &&
          !isImportName(node) &&
          !isTypePosition(node) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) ||
        isMember;
      if (isUse) {
        const parent = node.parent;
        const call =
          ts.isCallExpression(parent) && parent.arguments.includes(node as ts.Expression)
            ? parent
            : undefined;
        const callee = call ? (call.expression.getText(source).split('.').pop() ?? '') : '';
        if (!(call && DERIVE_CALLEES.has(callee))) {
          findings.push(`table reference used in '${parent.getText(source).slice(0, 60)}'`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function parseText(text: string): ts.SourceFile {
  return ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true);
}

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe('CRM one audit door', () => {
  it('uses audit exactly once, as audit.log inside commitAudited', () => {
    expect(auditViolations(parse(ROUTE_FILE))).toEqual([]);
  });

  it('never writes tables directly from the route module', () => {
    expect(writeAccessViolations(parse(ROUTE_FILE))).toEqual([]);
  });

  it('limits the route module to the allowlisted relative imports', () => {
    expect(relativeImports(parse(ROUTE_FILE)).sort()).toEqual(ALLOWED_RELATIVE_IMPORTS);
    expect(relativeImportViolations(parse(ROUTE_FILE))).toEqual([]);
  });

  it('references the CRM tables and write functions only from their own modules', () => {
    const files = activitySourceFiles();
    expect(files.length).toBeGreaterThan(0);
    const problems: string[] = [];
    let checkedOutsideOwners = 0;
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      if (rel.startsWith(SCHEMA_DIR + sep)) continue; // the table definitions
      const isRoute = rel === ROUTE_REL;
      const isQueries = rel === ACTIVITIES_WRITER;
      if (!(isRoute || isQueries)) checkedOutsideOwners += 1;
      const found = crmReferenceFindings(parse(file), {
        tables: !isQueries,
        writers: !(isRoute || isQueries),
        queriesModule: !(isRoute || isQueries),
      });
      for (const finding of found) problems.push(`${rel}: ${finding}`);
    }
    expect(checkedOutsideOwners).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  }, 60_000);

  it('has one writer of crm_activities across all non-test source', () => {
    const files = activitySourceFiles();
    expect(files.length).toBeGreaterThan(0);
    const inserts: string[] = [];
    const others: string[] = [];
    for (const file of files) {
      const rel = relative(REPO_ROOT, file);
      if (rel.startsWith(SCHEMA_DIR + sep)) continue; // the table definition itself
      const source = parse(file);
      for (const finding of [...activityFindings(source), ...dynamicSqlFindings(source)]) {
        if (finding.kind === 'insert') inserts.push(`${rel}:${finding.fn}`);
        else others.push(`${rel}: ${finding.detail}`);
      }
    }
    expect(others).toEqual([]);
    expect(inserts).toEqual([`${ACTIVITIES_WRITER}:insertCrmActivity`]);
  }, 60_000);
});

describe('one-door checks catch bypass shapes', () => {
  const route = (body: string) =>
    parseText(
      `import { audit, getClientIp } from '@revealui/core/security';\nasync function commitAudited() { ${body} }`,
    );

  it('accepts the one allowed audit.log call', () => {
    expect(auditViolations(route('await audit.log({}, {});'))).toEqual([]);
  });

  for (const [label, body] of [
    ['an alias', 'const log = audit.log; await log({});'],
    ['an alias of the object', 'const a = audit; await a.log({});'],
    ['bracket access', "await audit['log']({});"],
    ['destructuring', 'const { log } = audit; await log({});'],
    ['logDataAccess', 'await audit.logDataAccess({});'],
    ['a second log call', 'await audit.log({}); await audit.log({});'],
  ] as const) {
    it(`flags ${label}`, () => {
      expect(auditViolations(route(body))).not.toEqual([]);
    });
  }

  for (const [label, header] of [
    [
      'an aliased audit from @revealui/security',
      "import { audit as auditSys } from '@revealui/security';",
    ],
    ['audit from @revealui/security', "import { audit } from '@revealui/security';"],
    ['a namespace import of core security', "import * as security from '@revealui/core/security';"],
    ['an audit storage module', "import { write } from '../../lib/audit-storage.js';"],
    ['an audit name from another module', "import { auditLog } from '@revealui/db/schema';"],
    ['a re-export', "export { audit } from '@revealui/security';"],
  ] as const) {
    it(`flags ${label}`, () => {
      const text = `import { audit, getClientIp } from '@revealui/core/security';\n${header}\nasync function commitAudited() { await audit.log({}); }`;
      expect(auditViolations(parseText(text))).not.toEqual([]);
    });
  }

  it('flags a dynamic import and require of an audit module', () => {
    const base =
      "import { audit } from '@revealui/core/security';\nasync function commitAudited() { await audit.log({}); }\n";
    expect(
      auditViolations(parseText(`${base}const m = await import('@revealui/security');`)),
    ).not.toEqual([]);
    expect(auditViolations(parseText(`${base}import m = require('x');`))).not.toEqual([]);
  });

  it('flags audit.log outside commitAudited and an aliased import', () => {
    const outside = parseText(
      "import { audit } from '@revealui/core/security';\nfunction other() { audit.log({}); }",
    );
    expect(auditViolations(outside)).not.toEqual([]);
    const aliased = parseText(
      "import { audit as a } from '@revealui/core/security';\nfunction commitAudited() { a.log({}); }",
    );
    expect(auditViolations(aliased)).not.toEqual([]);
  });

  for (const [label, body] of [
    ['dot insert', 'tx.insert(t);'],
    ['bracket insert', "tx['insert'](t);"],
    ['destructured update', 'const { update } = tx; update(t);'],
    ['computed access', "const name = 'ins' + 'ert'; tx[name](t);"],
    ['execute', 'tx.execute(sql);'],
    ['delete', 'tx.delete(t);'],
    ['the raw driver', "db.$client.query('UPDATE crm_deals SET title = 1');"],
    ['a bracketed raw driver', "db['$client'].query('x');"],
    ['a session query', 'tx.session.client.run(q);'],
    ['Reflect', "Reflect.apply(Reflect.get(db, 'ins' + 'ert'), db, [t]);"],
    ['a property descriptor', "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(db), 'x');"],
    ['sql.raw', "tx.select().from(sql.raw('crm_deals'));"],
    ['globalThis', "globalThis['Reflect'];"],
    ['eval', "eval('x');"],
    ['require', "require('pg');"],
  ] as const) {
    it(`flags a route-module write by ${label}`, () => {
      expect(writeAccessViolations(parseText(`function f(tx: any) { ${body} }`))).not.toEqual([]);
    });
  }

  it('allows c.req.raw only', () => {
    expect(
      writeAccessViolations(parseText('function f(c: any) { return ip(c.req.raw); }')),
    ).toEqual([]);
    expect(writeAccessViolations(parseText('function f(c: any) { return c.raw; }'))).not.toEqual(
      [],
    );
    expect(
      writeAccessViolations(parseText('function f(c: any) { return c.req.raw.raw; }')),
    ).not.toEqual([]);
  });

  it('flags dynamic SQL and the raw driver in query modules', () => {
    const dq = (text: string) => dynamicSqlFindings(parseText(text));
    expect(
      dq(
        "function f(db: any) { return db.execute(sql.raw('INSERT INTO ' + ('crm_' + 'activities'))); }",
      ),
    ).not.toEqual([]);
    expect(dq('function f(db: any, t: string) { return db.execute(sql.raw(t)); }')).not.toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is source text that holds a template literal
    expect(dq("function f(db: any) { return db.execute(sql['raw'](`x ${1}`)); }")).not.toEqual([]);
    expect(dq("const t = 'crm_' + 'activities';")).not.toEqual([]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the fixture is source text that holds a template literal
    expect(dq("const t = `crm_${'activities'}`;")).not.toEqual([]);
    expect(dq("function f(db: any) { return db.$client.query('x'); }")).not.toEqual([]);
    expect(dq("function f(db: any) { return db['$client']; }")).not.toEqual([]);
    expect(dq("const ok = sql.raw('now()'); const label = 'crm_' + 'widgets';")).toEqual([]);
  });

  it('flags relative imports outside the route allowlist', () => {
    const viol = (text: string) => relativeImportViolations(parseText(text));
    expect(viol("import { a } from '../../lib/access.js';")).toEqual([]);
    expect(viol("import { a } from '../../lib/audit-storage.js';")).not.toEqual([]);
    expect(viol("import { a } from './other.js';")).not.toEqual([]);
    expect(viol("export { a } from '../../lib/audit-storage.js';")).not.toEqual([]);
    expect(viol("import type { a } from '../../lib/session.js';")).not.toEqual([]);
  });

  it('flags CRM table and writer references outside their modules', () => {
    const outside = { tables: true, writers: true, queriesModule: true };
    const fx = (text: string) => crmReferenceFindings(parseText(text), outside);
    for (const text of [
      "import { crmDeals } from 'x';\nfunction f(db: any) { db.insert(crmDeals); }",
      "import { crmContacts } from 'x';\nfunction f(db: any) { return db.select().from(crmContacts); }",
      "import { crmOrganizations as o } from 'x';\nconst t = o;",
      "import * as s from 'x';\nfunction f(db: any) { db.delete(s['crmDeals']); }",
      "import { crmActivities } from 'x';\nconst t = crmActivities;",
      "import { createCrmDeal } from '@revealui/db/queries/crm';",
      "import * as crm from '../queries/crm.js';",
      "const m = await import('@revealui/db/queries/crm');",
      "function f(crm: any) { return crm['updateCrmDeal'](1); }",
      'function f(crm: any) { const { insertCrmActivity } = crm; return insertCrmActivity(1); }',
      'function f(crm: any) { return crm.moveCrmDealStage(1); }',
    ]) {
      expect(fx(text)).not.toEqual([]);
    }
    // Derived schemas and type-only uses are allowed.
    expect(fx('const S = createSelectSchema(tables.crmDeals);')).toEqual([]);
    expect(fx("import { crmDeals } from 'x';\nconst S = createInsertSchema(crmDeals);")).toEqual(
      [],
    );
    expect(
      fx("import { crmDeals } from 'x';\nexport type Row = typeof crmDeals.$inferSelect;"),
    ).toEqual([]);
    // The queries module may use the tables; the route may use the writers.
    const own = { tables: false, writers: false, queriesModule: false };
    expect(
      crmReferenceFindings(
        parseText(
          "import { crmDeals } from 'x';\nexport async function createCrmDeal(db: any) { db.insert(crmDeals); }",
        ),
        own,
      ),
    ).toEqual([]);
  });

  it('flags crm_activities writers outside insertCrmActivity', () => {
    const fx = (text: string) => activityFindings(parseText(text));
    expect(
      fx("import { crmActivities as a } from 'x';\nfunction f(db: any) { db.insert(a); }"),
    ).not.toEqual([]);
    expect(fx("import { crmActivities } from 'x';\nconst t = crmActivities;")).not.toEqual([]);
    expect(
      fx("import { crmActivities } from 'x';\nfunction f(db: any) { db.update(crmActivities); }"),
    ).not.toEqual([]);
    expect(
      fx("import * as s from 'x';\nfunction f(db: any) { db.delete(s['crmActivities']); }"),
    ).not.toEqual([]);
    expect(
      fx('function f(db: any) { return db.execute(sql`insert into crm_activities values (1)`); }'),
    ).not.toEqual([]);
    const ok = fx(
      "import { crmActivities } from 'x';\nfunction insertCrmActivity(db: any) { db.insert(crmActivities); }\nfunction r(db: any) { return db.select().from(crmActivities).where(eq(crmActivities.dealId, 1)); }",
    );
    expect(ok).toEqual([{ kind: 'insert', detail: 'insert', fn: 'insertCrmActivity' }]);
    const ns = fx("import * as s from 'x';\nfunction g(db: any) { db.insert(s.crmActivities); }");
    expect(ns.map((finding) => finding.kind)).toEqual(['insert']);
  });
});
