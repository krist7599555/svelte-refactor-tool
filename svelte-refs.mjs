#!/usr/bin/env node
// In-process cross-file (.ts + .svelte) code intelligence, mirroring how
// `svelte-check` wires up `svelte-language-server` internally -- every
// LSP-protocol-based tool tried for this either never opened .svelte files
// or silently returned empty results (usage and known gaps:
// README.md).
//
// The public `svelte-language-server` package only exports `SvelteCheck` /
// `startServer`; `PluginHost` and friends are internals reached via direct
// absolute-path `require()` into the compiled dist (the package.json
// `exports` map blocks subpath imports by name, but not direct file paths).
// Peer dependencies of the app: svelte-language-server, typescript.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fdir } from 'fdir';
import { Position } from 'vscode-languageserver';
import ts from 'typescript';

// The app root: `--root <dir>`, else the nearest package.json above the working directory.
/** @type {(dir: string) => string} */
const appRoot = (dir) => {
  if (existsSync(join(dir, 'package.json'))) return dir;
  if (dirname(dir) === dir) throw new Error('svelte-refs: no package.json above ' + process.cwd());
  return appRoot(dirname(dir));
};
const rootFlag = process.argv.indexOf('--root');
const ROOT = rootFlag >= 0 ? resolve(process.argv.splice(rootFlag, 2)[1]) : appRoot(process.cwd());

const require_ = createRequire(import.meta.url);
// The app's own svelte-language-server (it must match the app's svelte), else ours.
const SLS = [join(ROOT, 'node_modules'), join(dirname(fileURLToPath(import.meta.url)), '../node_modules')]
  .map((d) => join(d, 'svelte-language-server/dist/src'))
  .find((d) => existsSync(d));
if (!SLS) throw new Error('svelte-refs: install svelte-language-server in ' + ROOT);

const { DocumentManager } = require_(join(SLS, 'lib/documents/DocumentManager.js'));
const { Document } = require_(join(SLS, 'lib/documents/Document.js'));
const { LSConfigManager } = require_(join(SLS, 'ls-config.js'));
const { PluginHost } = require_(join(SLS, 'plugins/PluginHost.js'));
const { LSAndTSDocResolver } = require_(join(SLS, 'plugins/typescript/LSAndTSDocResolver.js'));
const { TypeScriptPlugin } = require_(join(SLS, 'plugins/typescript/TypeScriptPlugin.js'));
const { pathToUrl, urlToPath, normalizeUri } = require_(join(SLS, 'utils.js'));
const { configLoader } = require_(join(SLS, 'lib/documents/configLoader.js'));

const setup = async () => {
  // Without an explicit scope, configLoader.loadConfigs() recursively crawls
  // the whole workspace for svelte.config/vite.config files (only skipping
  // node_modules/dot-dirs) -- which means walking the vendored reference
  // projects some apps keep (excluded/, design/). Pin it to the app's own
  // vite.config.ts up front, exactly like SvelteCheck.initialize() does.
  configLoader.setExplicitConfigScope({
    configPath: ['vite.config.ts', 'vite.config.js', 'svelte.config.js']
      .map((f) => join(ROOT, f))
      .find((f) => existsSync(f)),
    rootDirectory: ROOT
  });

  const docManager = new DocumentManager(
    (/** @type {{ uri: string, text: string }} */ textDocument) =>
      new Document(textDocument.uri, textDocument.text)
  );
  const configManager = new LSConfigManager();
  const pluginHost = new PluginHost(docManager);
  const workspaceUris = [pathToUrl(ROOT)];

  const lsAndTSDocResolver = new LSAndTSDocResolver(docManager, workspaceUris, configManager, {
    tsconfigPath: join(ROOT, 'tsconfig.json'),
    isSvelteCheck: true
  });
  pluginHost.register(
    new TypeScriptPlugin(configManager, lsAndTSDocResolver, workspaceUris, docManager)
  );

  // PluginHost.getDocument() throws unless the queried file is already in
  // docManager, so every file that might be a query target (or an import
  // target reached while resolving one) has to be registered up front --
  // mirroring svelte-check's CLI, which does this for every .svelte file.
  const files = await new fdir()
    .filter((p) => /\.(svelte|ts|js)$/.test(p))
    .withFullPaths()
    .crawl(join(ROOT, 'src'))
    .withPromise();
  for (const absPath of files) {
    const text = readFileSync(absPath, 'utf-8');
    if (absPath.endsWith('.svelte')) {
      // openClientDocument() only *schedules* snapshot creation (fire-and-
      // forget 'documentOpen' listener in LSAndTSDocResolver) -- await
      // getOrCreateSnapshot() so the TS program actually has it before any
      // provider runs.
      const doc = docManager.openClientDocument({ uri: pathToUrl(absPath), text });
      await lsAndTSDocResolver.getOrCreateSnapshot(doc);
    } else {
      // DocumentSnapshot.fromDocument() (what openClientDocument() would
      // trigger here) unconditionally runs svelte2tsx on the content, with
      // no extension check -- fine for .svelte, but it corrupts plain
      // .ts/.js source (svelte2tsx expects markup, not a module body) and
      // silently breaks cross-file resolution into/through the file.
      // Register the file directly in docManager's map (bypassing the
      // 'documentOpen' event entirely, so that broken path never runs),
      // then seed the *correct* snapshot via the string overload, which
      // DocumentSnapshot.fromFilePath() correctly routes as plain ts/js.
      const uri = normalizeUri(pathToUrl(absPath));
      const doc = docManager.createDocument({ uri, text });
      doc.openedByClient = true;
      docManager.documents.set(uri, doc);
      await lsAndTSDocResolver.getOrCreateSnapshot(absPath);
    }
  }

  return { pluginHost, lsAndTSDocResolver };
};

/** @typedef {import('vscode-languageserver').Location} Location */
/** @typedef {import('vscode-languageserver').TextEdit} TextEdit */

/** @type {(p: string) => string} */
const toAbs = (p) => (existsSync(resolve(p)) ? resolve(p) : resolve(ROOT, p));
/** @type {(p: string) => string} */
const toUri = (p) => pathToUrl(toAbs(p));
/** @type {(line: string, col: string) => Position} */
const toPos = (line, col) => Position.create(Number(line) - 1, Number(col) - 1);

/** @type {(loc: Location) => string} */
const fmtLocation = (loc) => {
  const path = urlToPath(loc.uri) ?? loc.uri;
  const rel = relative(ROOT, path);
  const { line, character } = loc.range.start;
  return `${rel}:${line + 1}:${character + 1}`;
};

/** @type {(locs: Location[] | null | undefined) => void} */
const printLocations = (locs) => {
  if (!locs || locs.length === 0) {
    console.log('(none)');
    return;
  }
  for (const loc of locs) console.log(fmtLocation(loc));
};

/** @type {(edit: unknown) => void} */
const printWorkspaceEdit = (edit) => {
  console.log(edit ? JSON.stringify(edit, null, 2) : '(none)');
};

// updateImports() emits a relative specifier (`../../../../lib/api/x.remote`) or an alias with an
// explicit extension (`#lib/x.ts`). The apps write anything under an alias
// folder (package.json `imports` wildcards: `"#lib/*": "./src/lib/*"`) as that alias with no extension: `.svelte`
// stays, and a `.svelte.ts` module is written as `.svelte`. Except an importer in a `keepRelative`
// folder, or inside the target's own alias folder unless that alias is in `aliasWithin` (package.json
// "svelte-refs": { "keepRelative": ["vendor/shared/"], "aliasWithin": ["#lib/"] }). `fromFile` is the
// importer, to resolve relative specifiers. Global + quote-anchored too, for move-symbols'
// whole-import-statement edits.
/** @type {Record<string, unknown>} */
const IMPORTS = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).imports ?? {};
// Longest folder first: `#vendor/` (./src/lib/vendor/*) wins over a `#lib/` that would contain it.
const ALIASES = Object.entries(IMPORTS)
  .flatMap(([key, target]) =>
    typeof target === 'string' && key.endsWith('/*') && target.endsWith('/*')
      ? [{ alias: key.slice(0, -1), dir: join(ROOT, target.slice(0, -1)) }]
      : []
  )
  .sort((a, b) => b.dir.length - a.dir.length);
/** @type {{ keepRelative?: string[], aliasWithin?: string[] }} */
const CONFIG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))['svelte-refs'] ?? {};
const KEEP_RELATIVE = (CONFIG.keepRelative ?? []).map((d) => join(ROOT, d) + '/');
const ALIAS_WITHIN = CONFIG.aliasWithin ?? [];
/** @type {(file: string) => boolean} */
const inKeepRelative = (file) => KEEP_RELATIVE.some((d) => file.startsWith(d));
/** @type {(spec: string) => string} */
const withoutExtension = (spec) => spec.replace(/\.(ts|js)$/, '');
/** @type {(newText: string, fromFile: string) => string} */
const normalizeAliasExtension = (newText, fromFile) =>
  newText
    .replace(
      /(^|['"])(\.\.?\/[^'"\s]+?)(?=['"]|$)/g,
      (m, /** @type {string} */ q, /** @type {string} */ spec) => {
        const abs = resolve(dirname(fromFile), spec);
        const to = ALIASES.find((a) => abs.startsWith(a.dir));
        const keepRelative =
          !to ||
          inKeepRelative(fromFile) ||
          (!ALIAS_WITHIN.includes(to.alias) && fromFile.startsWith(to.dir));
        return keepRelative ? m : q + withoutExtension(to.alias + abs.slice(to.dir.length));
      }
    )
    .replace(
      /(^|['"])(#[\w-]+\/[^'"\s]+?)(?=['"]|$)/g,
      (_, /** @type {string} */ q, /** @type {string} */ spec) => q + withoutExtension(spec)
    );

/** @type {(filePath: string, edits: TextEdit[]) => void} */
const applyEdit = (filePath, edits) => {
  const text = readFileSync(filePath, 'utf-8');
  const lines = text.split('\n');
  /** @type {(line: number, character: number) => number} */
  const offsetOf = (line, character) =>
    lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) + character;
  const sorted = [...edits].sort(
    (a, b) =>
      offsetOf(b.range.start.line, b.range.start.character) -
      offsetOf(a.range.start.line, a.range.start.character)
  );
  let out = text;
  for (const e of sorted) {
    const start = offsetOf(e.range.start.line, e.range.start.character);
    const end = offsetOf(e.range.end.line, e.range.end.character);
    out = out.slice(0, start) + normalizeAliasExtension(e.newText, filePath) + out.slice(end);
  }
  writeFileSync(filePath, out);
};

// PluginHost's TypeScript-backed providers (findReferences/getDefinitions/
// rename/hover) always go through getLSAndTSDocWorker(document), which
// unconditionally rebuilds the snapshot via the Document path -- so even
// with the correct snapshot pre-seeded in setup(), *querying* a position
// inside a .ts/.js file through PluginHost re-corrupts it at query time.
// svelte-language-server was only ever meant to be the LSP backend for
// .svelte files; a real editor talks to a separate tsserver (+
// typescript-svelte-plugin) for .ts files directly. So for .ts/.js targets,
// bypass PluginHost and drive the raw ts.LanguageService ourselves -- the
// program it serves still has every .svelte file correctly transpiled, so
// cross-file results landing in a .svelte file just need their generated
// offset mapped back to original source via that file's own snapshot.
/** @type {(lsAndTSDocResolver: any, absPath: string) => Promise<{ lang: ts.LanguageService, sourceFile: ts.SourceFile }>} */
const rawTsContext = async (lsAndTSDocResolver, absPath) => {
  const lsContainer = await lsAndTSDocResolver.getTSService(absPath);
  const lang = lsContainer.getService();
  const sourceFile = lang.getProgram().getSourceFile(absPath);
  if (!sourceFile) throw new Error(`${absPath} is not part of the TS program`);
  return { lang, sourceFile };
};

/** @type {(lsAndTSDocResolver: any, entries: readonly ts.DocumentSpan[] | undefined) => Promise<Location[]>} */
const tsEntriesToLocations = async (lsAndTSDocResolver, entries) => {
  const locs = [];
  for (const e of entries ?? []) {
    const snapshot = await lsAndTSDocResolver.getOrCreateSnapshot(e.fileName);
    const start = snapshot.getOriginalPosition(snapshot.positionAt(e.textSpan.start));
    locs.push({ uri: pathToUrl(e.fileName), range: { start, end: start } });
  }
  return locs;
};

/** A top-level declaration's name position in `sourceFile` (const, function, class, interface, type, enum). */
/** @type {(sourceFile: ts.SourceFile, name: string) => number} */
const declarationOffset = (sourceFile, name) => {
  for (const s of sourceFile.statements) {
    const decls = ts.isVariableStatement(s) ? s.declarationList.declarations : [s];
    for (const d of decls) {
      const id = /** @type {{ name?: ts.Node }} */ (d).name;
      if (id && ts.isIdentifier(id) && id.text === name) return id.getStart(sourceFile);
    }
  }
  throw new Error(`no top-level declaration ${name} in ${sourceFile.fileName}`);
};

/** TypeScript's rename of the symbol at `offset`, as edits per file uri (.svelte uses mapped back). */
/** @type {(lsAndTSDocResolver: any, absPath: string, offset: number, newName: string) => Promise<Record<string, TextEdit[]>>} */
const tsRenameChanges = async (lsAndTSDocResolver, absPath, offset, newName) => {
  const { lang, sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
  const info = lang.getRenameInfo(absPath, offset, { allowRenameOfImportPath: false });
  if (!info.canRename) throw new Error(`cannot rename: ${info.localizedErrorMessage}`);
  const locs =
    lang.findRenameLocations(absPath, offset, false, false, {
      providePrefixAndSuffixTextForRename: true
    }) ?? [];
  /** @type {Record<string, TextEdit[]>} */
  const changes = {};
  for (const l of locs) {
    const snapshot = await lsAndTSDocResolver.getOrCreateSnapshot(l.fileName);
    const at = (/** @type {number} */ n) => snapshot.getOriginalPosition(snapshot.positionAt(n));
    (changes[pathToUrl(l.fileName)] ??= []).push({
      range: { start: at(l.textSpan.start), end: at(l.textSpan.start + l.textSpan.length) },
      newText: (l.prefixText ?? '') + newName + (l.suffixText ?? '')
    });
  }
  const span = spanNameEdit(sourceFile, offset, newName);
  if (span) (changes[pathToUrl(absPath)] ??= []).push(span);
  return changes;
};

// `export const list = Effect.fn('Loan.list')(…)`: the span name is a string, so TypeScript's rename
// leaves it. Renamed with the declaration when it is the old name, or ends in `.<old name>`.
/** @type {(sourceFile: ts.SourceFile, offset: number, newName: string) => TextEdit | undefined} */
const spanNameEdit = (sourceFile, offset, newName) => {
  /** @type {(n: ts.Node) => ts.Node | undefined} */
  const find = (n) =>
    n.getStart(sourceFile) <= offset && offset < n.getEnd()
      ? ts.isIdentifier(n) ? n : ts.forEachChild(n, find)
      : undefined;
  const id = find(sourceFile);
  const decl = id?.parent;
  if (!id || !decl || !ts.isVariableDeclaration(decl) || decl.name !== id) return undefined;
  const old = /** @type {ts.Identifier} */ (id).text;
  for (let c = decl.initializer; c && ts.isCallExpression(c); c = c.expression) {
    const lit = c.arguments[0];
    const callee = c.expression.getText(sourceFile);
    if (!lit || !ts.isStringLiteralLike(lit) || !/(^|\.)fn$/.test(callee)) continue;
    if (lit.text !== old && !lit.text.endsWith('.' + old)) return undefined;
    const pos = (/** @type {number} */ n) => sourceFile.getLineAndCharacterOfPosition(n);
    const start = lit.getStart(sourceFile) + 1;
    return {
      range: { start: pos(start), end: pos(lit.getEnd() - 1) },
      newText: lit.text.slice(0, lit.text.length - old.length) + newName
    };
  }
  return undefined;
};

/** Writes each file's edits, prints its count, returns the paths written. */
/** @type {(changes: Record<string, TextEdit[]>) => string[]} */
const writeChanges = (changes) =>
  Object.entries(changes).map(([uri, edits]) => {
    const path = fileURLToPath(uri);
    applyEdit(path, edits);
    console.log(`${relative(ROOT, path)}: ${edits.length}`);
    return path;
  });

const main = async () => {
  const [cmd] = process.argv.slice(2);
  // Typed as present: a missing argument fails inside the command, no arity check per command.
  const args = /** @type {[string, string, string, string]} */ (process.argv.slice(3));
  const { pluginHost, lsAndTSDocResolver } = await setup();

  switch (cmd) {
    case 'references': {
      const [file, line, col] = args;
      if (file.endsWith('.svelte')) {
        printLocations(
          await pluginHost.findReferences({ uri: toUri(file) }, toPos(line, col), {
            includeDeclaration: true
          })
        );
      } else {
        const absPath = toAbs(file);
        const { lang, sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
        const offset = ts.getPositionOfLineAndCharacter(
          sourceFile,
          Number(line) - 1,
          Number(col) - 1
        );
        const symbols = lang.findReferences(absPath, offset) ?? [];
        printLocations(
          await tsEntriesToLocations(
            lsAndTSDocResolver,
            symbols.flatMap((s) => s.references)
          )
        );
      }
      break;
    }
    case 'file-references': {
      const [file] = args;
      printLocations(await pluginHost.fileReferences(toUri(file)));
      break;
    }
    case 'component-references': {
      const [file] = args;
      printLocations(await pluginHost.findComponentReferences(toUri(file)));
      break;
    }
    case 'definitions': {
      const [file, line, col] = args;
      if (file.endsWith('.svelte')) {
        printLocations(await pluginHost.getDefinitions({ uri: toUri(file) }, toPos(line, col)));
      } else {
        const absPath = toAbs(file);
        const { lang, sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
        const offset = ts.getPositionOfLineAndCharacter(
          sourceFile,
          Number(line) - 1,
          Number(col) - 1
        );
        const defs = lang.getDefinitionAtPosition(absPath, offset) ?? [];
        printLocations(await tsEntriesToLocations(lsAndTSDocResolver, defs));
      }
      break;
    }
    case 'rename': {
      // Writes the edit. From a .svelte position through svelte-language-server; from a .ts/.js
      // declaration or use through TypeScript's own findRenameLocations (see rawTsContext: the
      // program has every .svelte file transpiled, so uses inside .svelte are found and mapped back).
      const [file, line, col, newName] = args;
      /** @type {Record<string, TextEdit[]>} */
      let changes;
      if (file.endsWith('.svelte')) {
        const edit = await pluginHost.rename({ uri: toUri(file) }, toPos(line, col), newName);
        changes = edit?.changes ?? {};
      } else {
        const absPath = toAbs(file);
        const { sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
        const offset = ts.getPositionOfLineAndCharacter(
          sourceFile,
          Number(line) - 1,
          Number(col) - 1
        );
        changes = await tsRenameChanges(lsAndTSDocResolver, absPath, offset, newName);
      }
      if (Object.keys(changes).length === 0) console.log('(none)');
      writeChanges(changes);
      break;
    }
    case 'rename-batch': {
      // Many renames in one process (setup is the slow part): a JSON file
      // { "<file.ts>": { "<oldName>": "<newName>" } }, each old name a top-level declaration of
      // that file. After each rename the edited files are re-read, so the next one sees them.
      const [planFile] = args;
      /** @type {Record<string, Record<string, string>>} */
      const plan = JSON.parse(readFileSync(toAbs(planFile), 'utf-8'));
      let failed = 0;
      for (const [file, names] of Object.entries(plan)) {
        const absPath = toAbs(file);
        for (const [oldName, newName] of Object.entries(names)) {
          try {
            const { sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
            const offset = declarationOffset(sourceFile, oldName);
            const changes = await tsRenameChanges(lsAndTSDocResolver, absPath, offset, newName);
            const paths = writeChanges(changes);
            for (const p of paths) {
              await (p.endsWith('.svelte')
                ? lsAndTSDocResolver.updateExistingSvelteFile(p)
                : lsAndTSDocResolver.updateExistingTsOrJsFile(p));
            }
            console.log(`## ${file} ${oldName} -> ${newName}: ${paths.length} files`);
          } catch (e) {
            failed++;
            console.log(`FAILED ${file} ${oldName}: ${e instanceof Error ? e.message : e}`);
          }
        }
      }
      if (failed) process.exitCode = 1;
      break;
    }
    case 'update-imports': {
      const [oldPath, newPath] = args;
      printWorkspaceEdit(
        await pluginHost.updateImports({ oldUri: toUri(oldPath), newUri: toUri(newPath) })
      );
      break;
    }
    case 'move': {
      const [oldPath, newPath] = args;
      const oldAbs = toAbs(oldPath);
      const newAbs = toAbs(newPath);
      const edit = await pluginHost.updateImports({
        oldUri: toUri(oldPath),
        newUri: toUri(newPath)
      });
      // Move first: for a directory, the edits to the files inside it come back at their NEW
      // paths, which only exist once the directory has moved.
      mkdirSync(dirname(newAbs), { recursive: true });
      execFileSync('git', ['mv', oldAbs, newAbs], { cwd: ROOT });
      for (const change of edit?.documentChanges ?? []) {
        const filePath = urlToPath(change.textDocument.uri);
        if (!filePath || filePath.includes('/.svelte-kit/')) {
          // Generated proxy files (proxy+page.server.ts etc.) -- not real
          // importers, and svelte-kit sync regenerates them from the real
          // route file, which this loop *does* fix.
          continue;
        }
        if (filePath === oldAbs || filePath === newAbs) {
          // updateImports' self-edit for the moved file's own relative
          // imports comes back with a malformed zero-length range, keyed to
          // the old path or the new one -- skip it here rather than corrupt
          // the file; fix any such import by hand afterward.
          console.log(
            `SKIPPED self-edit for ${oldPath} -- if it has a relative import to a sibling, fix it by hand (see the svelte-refs README)`
          );
          continue;
        }
        if (!existsSync(filePath)) {
          console.log(`SKIPPED ${relative(ROOT, filePath)}: no such file, fix its imports by hand`);
          continue;
        }
        applyEdit(filePath, change.edits);
        console.log(`updated ${relative(ROOT, filePath)}`);
      }
      console.log(`moved ${oldPath} -> ${newPath}`);
      console.log('Run svelte-kit sync + svelte-check next.');
      break;
    }
    case 'move-symbols': {
      // TypeScript's own "Move to file" refactor over every top-level statement touching
      // fromLine..toLine: moves them (with JSDoc), exports what the source still uses,
      // carries their imports over, and rewrites every other importer.
      const [file, fromLine, toLine, targetFile] = args;
      const absPath = toAbs(file);
      const { lang, sourceFile } = await rawTsContext(lsAndTSDocResolver, absPath);
      const lineStart = (/** @type {string | number} */ l) =>
        ts.getPositionOfLineAndCharacter(sourceFile, Number(l) - 1, 0);
      const from = lineStart(fromLine);
      const to = lineStart(Number(toLine) + 1) - 1;
      const stmts = sourceFile.statements.filter(
        (s) => s.end > from && s.getStart(sourceFile) <= to
      );
      const [first] = stmts;
      const last = stmts.at(-1);
      if (!first || !last) {
        throw new Error(`no top-level statement on ${file}:${fromLine}-${toLine}`);
      }
      const range = { pos: first.getStart(sourceFile), end: last.end };
      // TS bug: bundled .d.ts files (`declare class X; export { X }`, e.g. neverthrow,
      // @zenstackhq/orm) give X no `parent`, so Move to file mistakes it for a module symbol
      // and trips "Expected symbol to be a module". Reporting those as unknown sends them down
      // its copy-the-import-verbatim path instead. ponytail: may leave a duplicate or unused
      // name in the target's imports; check/lint flags it, fix by hand.
      const checker = /** @type {ts.Program} */ (lang.getProgram()).getTypeChecker();
      const isUnknown = checker.isUnknownSymbol.bind(checker);
      const isModuleDecl = (/** @type {ts.Declaration} */ d) =>
        ts.isSourceFile(d) || (ts.isModuleDeclaration(d) && ts.isStringLiteral(d.name));
      /** @type {(s: ts.Symbol) => boolean} */
      const hasNoParent = (s) =>
        /** @type {ts.Symbol & { parent?: ts.Symbol }} */ (s).parent === undefined;
      checker.isUnknownSymbol = (s) =>
        isUnknown(s) || (hasNoParent(s) && !s.declarations?.some(isModuleDecl));
      // Aliases by default; relative when the source or target is in a keepRelative folder.
      // normalizeAliasExtension turns the other importers' relative ones into aliases.
      const shared = [absPath, toAbs(targetFile)].some(inKeepRelative);
      const info = lang.getEditsForRefactor(
        absPath,
        ts.getDefaultFormatCodeSettings(),
        range,
        'Move to file',
        'Move to file',
        { importModuleSpecifierPreference: shared ? 'relative' : 'non-relative' },
        { targetFile: toAbs(targetFile) }
      );
      const changes = (info?.edits ?? []).filter((c) => !c.fileName.includes('/.svelte-kit/'));
      // ponytail: .svelte importers not mapped back; add snapshot mapping
      // (tsEntriesToLocations-style) when a moved symbol is used from a component
      const svelte = changes.filter((c) => c.fileName.endsWith('.svelte'));
      if (svelte.length) {
        throw new Error(`refusing: edits land in .svelte files: ${svelte.map((c) => c.fileName)}`);
      }
      for (const { fileName, textChanges } of changes) {
        const sorted = [...textChanges].sort((a, b) => b.span.start - a.span.start);
        const text = sorted.reduce(
          (out, { span, newText }) =>
            out.slice(0, span.start) +
            normalizeAliasExtension(newText, fileName) +
            out.slice(span.start + span.length),
          readFileSync(fileName, 'utf-8')
        );
        writeFileSync(fileName, text);
        console.log(`updated ${relative(ROOT, fileName)}`);
      }
      console.log('Run svelte-kit sync + svelte-check next.');
      break;
    }
    default:
      console.error(
        'Usage: svelte-refs [--root <dir>] <references|file-references|component-references|definitions|rename|rename-batch|update-imports|move|move-symbols> ...'
      );
      process.exitCode = 1;
  }
};

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
