# svelte-refactor-tool

Refactoring tools for Svelte 5 codebases, for people and coding agents:

- **`svelte-refs`**: TypeScript-semantic references, rename, move file / move symbols across `.ts` **and** `.svelte` files.
- **`svelte2solid`**: a best-effort `.svelte` → Solid 2 `.tsx` + `.module.css` converter that leaves `TODO` comments where it can't.

```sh
npm i -D @krist7599555/svelte-refactor-tool svelte-language-server typescript@6  # TypeScript 7 (native) has no JS API
npx svelte-refs references src/lib/x.ts 12 5
npx svelte2solid src/routes/+page.svelte --out solid-out
```

## svelte-refs

`svelte-refs` gives real TypeScript-semantic `references`,
`file-references`, `component-references`, `definitions`, `rename`, `update-imports`, `move` and
`move-symbols`, spanning both `.ts` and `.svelte` files. It drives `svelte-language-server`
in-process the same way `svelte-check` does internally (not the LSP protocol). Startup takes
about 5s.

Usage (positions are 1-based; paths are relative to the working directory, else to the app root: `--root <dir>`, else the
nearest `package.json` above the working directory):
`svelte-refs [--root <dir>] <command> ...`

- `references <file> <line> <col>` / `definitions <file> <line> <col>`
- `file-references <file>` / `component-references <file>`
- `rename <file> <line> <col> <newName>`: writes the edit and prints each file's count. From a `.ts`/`.js`
  position (a declaration or a use, `Loan.listBorrows` through a namespace import too) through
  TypeScript's `findRenameLocations`, uses inside `.svelte` included; from a `.svelte` position through
  svelte-language-server (an imported name there renames only that file's copy: start an export's
  rename at its declaration). An `Effect.fn('Module.old')` span name on the declaration is renamed too.
  Comments are not renamed: `rg` the old name after.
- `rename-batch <plan.json>`: many renames in one process (setup is ~15 s, each rename then
  ~0.5 s): `{ "<file.ts>": { "<oldName>": "<newName>" } }`, each old name a top-level declaration of
  that file (no positions). Edited files are re-read after each rename; prints `## file old -> new`
  or `FAILED …` (exit 1).
- `update-imports <oldPath> <newPath>`: computes the import-fixing edit only and prints it as
  JSON (a dry run of `move`).
- `move <oldPath> <newPath>`: a file or a whole directory. Computes the edit, `git mv`s first (a
  directory's inner edits come back at the new paths), then applies it to every real importer
  (skipping generated `.svelte-kit/types/**/proxy+*` files, which self-heal on the next
  `svelte-kit sync`). An edit to a file that doesn't exist is skipped with a `SKIPPED` line.
- `move-symbols <file> <fromLine> <toLine> <targetFile>`: TypeScript's own "Move to file"
  refactor over every top-level statement touching that line range (`.ts`/`.js` sources only).
  It moves them with their JSDoc, exports what the source still uses, carries their imports, and
  rewrites every other importer. Then expect to hand-fix a self-import in the target, duplicate
  import lines and formatting (run prettier). **Refuses when an importer is a `.svelte` file**
  (offsets aren't mapped back yet). Works around a TS bug where bundled `.d.ts` exports
  (`declare class X; export { X }`: neverthrow, @zenstackhq/orm) crash the refactor with
  "Expected symbol to be a module".

Importers that `move` / `move-symbols` rewrite use the package.json `imports` aliases
(`"#lib/*": "./src/lib/*"`) without an extension (`.svelte` kept, a `.svelte.ts` module written as
`.svelte`), e.g. `'./data.remote'` → `'#lib/api/borrow.remote'`. An importer keeps relative specifiers when
it is in a `keepRelative` folder, or inside the target's own alias folder unless that alias is in `aliasWithin`:

```json
{ "svelte-refs": { "keepRelative": ["vendor/shared-lib"], "aliasWithin": ["#lib/"] } }
```

**Must-use for renaming a symbol or moving a file and updating its imports; never `grep`/`sed`
for this.** A regex can false-positive on an unrelated local of the same name, miss a re-export
or type-only import, or break on route paths like `(app)` and `[docId]`, or on a character that
collides with the `sed` delimiter. `grep` is still fine for open-ended discovery ("find every
file that mentions X concept"), just not for the rename/move itself.

**After any `move`, run `svelte-kit sync` and `svelte-check`** (`move` doesn't sync).
If that reports a type error, in order of likelihood:

1. The moved file had its own relative import to a sibling. `updateImports`'s self-edit for that
   case comes back with a malformed zero-length range, so `move` skips it and prints
   `SKIPPED self-edit for ...`: fix that one import by hand.
2. `svelte-kit sync` wasn't rerun after the move.
3. A dynamic `import('...')` built from a non-literal path: `move` only sees static specifiers.

## svelte2solid

`svelte2solid <in.svelte>... [--out <dir>] [--cx-import <specifier>]` writes `<out>/<path>/<Name>.tsx` (+ `.module.css`)
per file and prints its TODO count. Target: solid-js 2 (`createSignal`, `createMemo`, `createTrackedEffect`, `<Show>`,
`<For>`, `<Errored>`, `<Loading>`). Parsed with `svelte/compiler`, rewritten with magic-string:

- `$state` → `createSignal` (a written `$derived` → `createSignal(fn)`), `$derived` → `createMemo` (async when it awaits),
  `$props` → `props` with `merge`/`omit`, `$effect` → `createTrackedEffect`, `onMount` → `onSettled`.
- `{#if}`/else-if → `<Show>`/`<Switch>`, `{#each}` → `<For>`, snippets → functions or JSX props, `{@const}` → `createMemo`,
  `<svelte:boundary>` → `<Errored><Loading>`, `<svelte:head><title>` → `@solidjs/meta`, DOM events → camelCase.
- Scoped `<style>` → `<Name>.module.css` (Svelte's compiled selectors, its hash class renamed `scope`); static classes map
  in place (`{ [styles.hidden]: busy }`), dynamic ones go through `cx()` (`css-module.ts`, copied to `<out>/src/lib/`).
- TODO: in-place mutation of signals, `$bindable`, most `bind:`, transitions, `svelte/reactivity`.

Measured on one 234-file SvelteKit app: all convert, ~half with 0 TODO and 0 tsc errors against solid-js 2.0.4, and
server-side-rendered HTML equal to the Svelte original on 20/20 sampled cases. Only the first render was compared.

## License
MIT
