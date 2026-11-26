#!/usr/bin/env node
// Spike: one .svelte (Svelte 5 runes) file -> a Solid 2 .tsx + .css, mechanically. What it can not map it marks
// with TODO(convert) for a model to finish. Imports are rewritten by shape only (.svelte suffix dropped), not resolved.
// Usage: svelte2solid <in.svelte>... [--out <dir>] [--cx-import <specifier>]
import { parse, compile } from 'svelte/compiler';
import MagicString from 'magic-string';
import fs from 'node:fs';
import path from 'node:path';

const BT = String.fromCharCode(96);
const TODO = (msg) => '/* TODO(convert): ' + msg.replaceAll('*/', '* /') + ' */';
const isNode = (v) => v && typeof v === 'object' && typeof v.type === 'string';
const cap = (s) => s[0].toUpperCase() + s.slice(1);

export function convert(src, file, { cxImport = '#lib/css-module' } = {}) {
  const ast = parse(src, { modern: true, filename: file });
  const name = componentName(file);
  const used = new Set(); // solid-js imports
  const meta = new Set(); // @solidjs/meta imports
  const todos = [];
  const todo = (m) => (todos.push(m), TODO(m));
  const imports = []; // import notes: not counted as work, imports are out of scope
  const note = (m) => (imports.push(m), TODO(m));

  // --- CSS: a CSS module. Svelte's compiler scopes every selector (element selectors too, which a module alone
  // would leave global) with its hash class; that hash becomes the module's local class `scope`, on every element.
  const hash =
    's-' + Math.abs([...file].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)).toString(36);
  let css = '';
  if (ast.css) {
    try {
      css =
        compile(src, {
          filename: file,
          css: 'external',
          cssHash: () => hash,
          experimental: { async: true }
        }).css?.code ?? '';
    } catch (e) {
      css =
        todo('svelte compile failed, CSS not scoped: ' + e.message) +
        '\n' +
        src.slice(ast.css.content.start, ast.css.content.end);
    }
  }
  if (css) css = css.replaceAll('.' + hash, '.scope');
  const scoped = css !== '';
  const S = /\bstyles\b/.test(src) ? 'styles_' : 'styles';
  const local = new Set([...css.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  const tok = (t) =>
    local.has(t)
      ? S + (/^[A-Za-z_$][\w$]*$/.test(t) ? '.' + t : '[' + JSON.stringify(t) + ']')
      : JSON.stringify(t);
  let usesCx = false;
  // a class value for Solid's class prop: names known at build time map to styles.x here (strings, array items,
  // object keys); only a name known at run time (a variable, a template) goes through cx() at run time
  const strTokens = (s) => {
    const t = s.split(/\s+/).filter(Boolean).map(tok);
    return t.length === 1 ? t[0] : '[' + t.join(', ') + ']';
  };
  const clsNode = (e, scope) => {
    if (e.type === 'Literal' && typeof e.value === 'string') return strTokens(e.value);
    if (e.type === 'ArrayExpression')
      return '[' + e.elements.map((x) => (x ? clsNode(x, scope) : 'null')).join(', ') + ']';
    if (
      e.type === 'ObjectExpression' &&
      e.properties.every((p) => p.type === 'Property' && !p.computed)
    )
      return (
        '{ ' +
        e.properties
          .map((p) => {
            const k = keyName(p.key);
            return (
              (local.has(k) ? '[' + tok(k) + ']' : JSON.stringify(k)) + ': ' + rw(p.value, scope)
            );
          })
          .join(', ') +
        ' }'
      );
    if (e.type === 'ConditionalExpression')
      return (
        rw(e.test, scope) +
        ' ? ' +
        clsNode(e.consequent, scope) +
        ' : ' +
        clsNode(e.alternate, scope)
      );
    if (e.type === 'LogicalExpression' && e.operator === '&&')
      return rw(e.left, scope) + ' && ' + clsNode(e.right, scope);
    const t = rw(e, scope);
    if (t === 'props.class') return t; // the caller's own (already scoped) classes: never ours
    usesCx = true;
    return 'cx(' + S + ', ' + t + ')';
  };

  // --- bindings: name -> 'signal' | 'memo' | 'prop:<key>' | 'accessor' | 'plain'
  const top = new Map();
  let propsParam = null;

  const script = ast.instance?.content;
  const written = new Set(); // $derived names assigned somewhere: writable derived (createSignal(fn))
  const refs = new Set(); // bind:this targets: let x!: T
  (function scan(n) {
    if (!isNode(n)) return;
    if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier') written.add(n.left.name);
    if (n.type === 'UpdateExpression' && n.argument.type === 'Identifier')
      written.add(n.argument.name);
    if (n.type === 'BindDirective') {
      if (n.name === 'this' && n.expression.type === 'Identifier') refs.add(n.expression.name);
      else if (n.expression.type === 'Identifier') written.add(n.expression.name);
    }
    for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(scan) : isNode(v) && scan(v);
  })({ type: 'Root', a: ast.module?.content, b: script, c: ast.fragment });
  (function snip(n) {
    if (!isNode(n)) return;
    if (n.type === 'SnippetBlock' && n.parameters.length === 0)
      top.set(n.expression.name, 'snippet0');
    for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(snip) : isNode(v) && snip(v);
  })(ast.fragment);
  const generics = ast.instance?.attributes?.find((a) => a.name === 'generics');
  const genericsRaw =
    generics && Array.isArray(generics.value) ? generics.value.map((v) => v.data).join('') : '';
  const genericsText = genericsRaw ? '<' + genericsRaw + ',>' : '';
  const genericNames = genericsRaw ? splitTop(genericsRaw).map((g) => g.trim().split(/\s/)[0]) : [];
  const genericTypes = new Set(); // hoisted types that use the component's generics
  for (const st of [...(ast.module?.content.body ?? []), ...(script?.body ?? [])]) {
    if (st.type !== 'VariableDeclaration') continue;
    for (const d of st.declarations) {
      const rune = runeOf(d.init);
      if (!rune) continue;
      if (rune.startsWith('$state') && d.id.type === 'Identifier') top.set(d.id.name, 'signal');
      else if (rune.startsWith('$derived') && d.id.type === 'Identifier')
        top.set(d.id.name, written.has(d.id.name) ? 'signal' : 'memo');
      else if (rune === '$props' && d.id.type === 'ObjectPattern') {
        for (const p of d.id.properties) {
          if (p.type === 'RestElement') continue;
          const local = p.value.type === 'AssignmentPattern' ? p.value.left : p.value;
          if (local.type === 'Identifier')
            top.set(local.name, 'prop:' + camelEvent(keyName(p.key)));
        }
      }
    }
  }

  // --- expression rewriting with a scope (Map). Returns text.
  function rw(node, scope = top) {
    const ms = new MagicString(src);
    const visit = (n, parent, key, scope) => {
      if (n.type === 'Identifier' && scope.has(n.name) && isRead(n, parent, key)) {
        const k = scope.get(n.name);
        const shorthand = parent?.type === 'Property' && parent.shorthand && key === 'value';
        const asValue = !(parent?.type === 'CallExpression' && key === 'callee');
        const repl =
          k === 'signal' || k === 'memo' || k === 'accessor'
            ? n.name + '()'
            : k.startsWith('prop:')
              ? 'props.' + k.slice(5)
              : k === 'snippet0' && asValue && parent?.type !== 'JSXExpressionContainer'
                ? n.name + '()'
                : null;
        if (repl) ms.overwrite(n.start, n.end, shorthand ? n.name + ': ' + repl : repl);
        return;
      }
      if (
        n.type === 'AssignmentExpression' &&
        n.left.type === 'Identifier' &&
        scope.has(n.left.name)
      ) {
        const k = scope.get(n.left.name);
        if (k === 'signal') {
          const rhs = rw(n.right, scope);
          const v =
            n.operator === '='
              ? rhs
              : n.left.name + '() ' + n.operator.slice(0, -1) + ' (' + rhs + ')';
          ms.overwrite(n.start, n.end, 'set' + cap(n.left.name) + '(' + v + ')');
          return;
        }
        if (k !== 'plain') ms.appendLeft(n.start, todo('write to ' + k + ' ' + n.left.name));
      }
      const mutated =
        n.type === 'AssignmentExpression' || n.type === 'UpdateExpression'
          ? (n.left ?? n.argument)
          : n.type === 'CallExpression' &&
              n.callee.type === 'MemberExpression' &&
              !n.callee.computed &&
              MUTATORS.has(n.callee.property.name)
            ? n.callee.object
            : null;
      if (mutated && mutated.type === 'MemberExpression') {
        const root = rootId(mutated);
        const k = root && scope.get(root);
        if (k === 'signal' || k === 'memo' || k?.startsWith('prop:'))
          ms.appendLeft(
            n.start,
            todo(
              'mutates ' +
                k +
                ' ' +
                root +
                ' in place: not reactive; set a copy, or make it a store'
            )
          );
      }
      if (
        n.type === 'CallExpression' &&
        runeOf(n)?.match(/^\$(state|derived|effect|props|bindable)/)
      )
        ms.appendLeft(n.start, todo(runeOf(n) + ' in a place the converter does not map'));
      if (
        n.type === 'UpdateExpression' &&
        n.argument.type === 'Identifier' &&
        scope.get(n.argument.name) === 'signal'
      ) {
        const x = n.argument.name;
        ms.overwrite(
          n.start,
          n.end,
          'set' + cap(x) + '(' + x + '() ' + (n.operator === '++' ? '+' : '-') + ' 1)'
        );
        return;
      }
      // ponytail: only function params shadow, not inner let/const; a real scope pass if it bites
      let inner = scope;
      if (/Function/.test(n.type) && n.params?.length) {
        inner = new Map(scope);
        for (const p of n.params) for (const id of patternIds(p)) inner.set(id, 'plain');
      }
      for (const [k, v] of Object.entries(n)) {
        if (
          k === 'typeAnnotation' ||
          k === 'returnType' ||
          k === 'typeParameters' ||
          k === 'typeArguments'
        )
          continue;
        if (Array.isArray(v)) v.forEach((c) => isNode(c) && visit(c, n, k, inner));
        else if (isNode(v)) visit(v, n, k, inner);
      }
    };
    visit(node, null, null, scope);
    return ms.slice(node.start, node.end);
  }

  // --- script: hoist imports/types, rewrite runes, the rest goes in the function body
  const head = [];
  const body = [];
  let jsxType = false;
  let prev = script?.start ?? 0;
  for (const st of script?.body ?? []) {
    const gap = src.slice(prev, st.start).replace(/^\s*\n/, '');
    prev = st.end;
    if (st.type === 'ImportDeclaration') {
      const s = importOf(st);
      if (s !== null) head.push(gap + s);
      else if (gap.trim()) head.push(gap.trimEnd());
      continue;
    }
    if (/^TS(Interface|TypeAlias)Declaration$/.test(st.type)) {
      let t = svelteTypes(src.slice(st.start, st.end));
      if (
        genericNames.some((g) => new RegExp('\\b' + g + '\\b').test(t.slice(st.id.end - st.start)))
      ) {
        genericTypes.add(st.id.name);
        const at = st.id.end - st.start;
        t = t.slice(0, at) + '<' + genericsRaw + '>' + t.slice(at);
      }
      head.push(gap + t);
      continue;
    }
    body.push(gap + statement(st));
  }

  function importOf(st) {
    const from = st.source.value;
    if (from === 'svelte') {
      let snippet = false;
      for (const s of st.specifiers) {
        const n = s.imported?.name;
        const same = {
          untrack: 'untrack',
          onMount: 'onSettled',
          onDestroy: 'onCleanup',
          ComponentProps: 'ComponentProps'
        }[n];
        if (n === 'Snippet') snippet = true;
        else if (same) {
          used.add(same);
          if (s.local.name !== same) body.push('const ' + s.local.name + ' = ' + same + ';');
        } else body.push(todo('svelte ' + n + ': Solid has createContext/useContext'));
      }
      if (snippet) jsxType = true;
      return snippet
        ? 'type Snippet<A extends unknown[] = []> = A extends [] ? JSX.Element : (...a: A) => JSX.Element;'
        : null;
    }
    if (from === 'svelte/elements') {
      jsxType = true;
      return null;
    }
    if (from === 'svelte/reactivity')
      return todo(
        'svelte/reactivity ' +
          st.specifiers.map((s) => s.local.name).join(', ') +
          ': a signal holding a new Map/Set per change, or a store'
      );
    if (from.startsWith('svelte/')) return note('svelte import: ' + src.slice(st.start, st.end));
    let s = src.slice(st.start, st.end).replace(/\.svelte(['"])/, '$1');
    if (from.startsWith('$app/') || from.startsWith('@sveltejs/'))
      s = note('SvelteKit ' + from + ': @solidjs/router / SolidStart') + ' ' + s;
    else if (/svelte/.test(from) && !from.endsWith('.svelte'))
      s = note('svelte package ' + from + ': find the Solid one') + ' ' + s;
    return s;
  }

  function statement(st) {
    if (
      st.type === 'VariableDeclaration' &&
      st.kind === 'let' &&
      st.declarations.every((d) => !d.init && d.id.type === 'Identifier' && refs.has(d.id.name))
    ) {
      return (
        'let ' +
        st.declarations
          .map(
            (d) =>
              d.id.name +
              '!' +
              (d.id.typeAnnotation
                ? src.slice(d.id.typeAnnotation.start, d.id.typeAnnotation.end)
                : ': HTMLElement')
          )
          .join(', ') +
        ';'
      );
    }
    if (st.type === 'VariableDeclaration' && st.declarations.length === 1) {
      const d = st.declarations[0];
      const rune = runeOf(d.init);
      if (rune?.startsWith('$state') && d.id.type === 'Identifier') {
        used.add('createSignal');
        const x = d.id.name;
        const t = d.init.typeArguments ?? d.init.typeParameters;
        const arg = d.init.arguments[0];
        const deep = arg && /^(Object|Array)Expression$/.test(arg.type) && rune === '$state';
        return (
          'const [' +
          x +
          ', set' +
          cap(x) +
          '] = createSignal' +
          (t ? src.slice(t.start, t.end) : '') +
          '(' +
          (arg ? rw(arg) : '') +
          ');' +
          (deep ? ' ' + todo('deep $state: in-place mutations need createStore') : '')
        );
      }
      if (rune?.startsWith('$derived') && d.id.type === 'Identifier') {
        used.add('createMemo');
        const arg = d.init.arguments[0];
        const text = rw(arg);
        const fn =
          rune === '$derived.by'
            ? text
            : (hasAwait(arg) ? 'async ' : '') +
              '() => ' +
              (arg.type === 'ObjectExpression' ? '(' + text + ')' : text);
        if (written.has(d.id.name)) {
          used.add('createSignal');
          return (
            'const [' +
            d.id.name +
            ', set' +
            cap(d.id.name) +
            '] = createSignal(' +
            fn +
            '); // writable derived'
          );
        }
        return 'const ' + d.id.name + ' = createMemo(' + fn + ');';
      }
      if (rune === '$props') return propsDecl(d);
    }
    if (st.type === 'ExpressionStatement' && st.expression.type === 'CallExpression') {
      const r = runeOf(st.expression);
      if (r?.startsWith('$effect')) {
        used.add('createTrackedEffect');
        return (
          'createTrackedEffect(' +
          rw(st.expression.arguments[0]) +
          ');' +
          (r === '$effect' ? '' : ' ' + todo(r))
        );
      }
    }
    return rw(st);
  }

  function propsDecl(d) {
    if (d.id.type === 'Identifier' && d.id.name === 'props') {
      propsParam = {
        type: d.id.typeAnnotation
          ? svelteTypes(
              src.slice(
                d.id.typeAnnotation.typeAnnotation.start,
                d.id.typeAnnotation.typeAnnotation.end
              )
            )
          : 'Record<string, unknown>',
        raw: false
      };
      return '';
    }
    if (d.id.type !== 'ObjectPattern') return todo('$props() not destructured') + ' ' + rw(d);
    const type = d.id.typeAnnotation
      ? svelteTypes(
          src.slice(
            d.id.typeAnnotation.typeAnnotation.start,
            d.id.typeAnnotation.typeAnnotation.end
          )
        )
      : 'Record<string, unknown>';
    const defaults = [];
    const keys = [];
    let rest = null;
    const notes = [];
    for (const p of d.id.properties) {
      if (p.type === 'RestElement') {
        rest = p.argument.name;
        continue;
      }
      const k = camelEvent(keyName(p.key));
      keys.push(k);
      if (p.value.type === 'AssignmentPattern') {
        const r = p.value.right;
        if (runeOf(r) === '$bindable') {
          notes.push(todo('$bindable ' + k + ': pass a value + setter pair'));
          if (r.arguments[0]) defaults.push([k, rw(r.arguments[0])]);
        } else defaults.push([k, rw(r)]);
      }
    }
    propsParam = { type, raw: defaults.length > 0 };
    const out = [];
    if (defaults.length) {
      used.add('merge');
      out.push(
        'const props = merge({ ' +
          defaults.map(([k, v]) => k + ': ' + v).join(', ') +
          ' }, rawProps);'
      );
    }
    if (rest) {
      used.add('omit');
      out.push(
        'const ' + rest + ' = omit(props, ' + keys.map((k) => JSON.stringify(k)).join(', ') + ');'
      );
    }
    return [...out, ...notes].join('\n');
  }

  // --- template -> JSX
  const snippetsTop = [];
  function frag(nodes, outer, inComponent = false) {
    const out = [];
    const props = [];
    const decls = [];
    const scope = new Map(outer);
    for (const n of nodes)
      if (n.type === 'DeclarationTag' || n.type === 'ConstTag')
        for (const d of n.declaration.declarations) {
          if (d.id.type === 'Identifier') scope.set(d.id.name, 'memo');
          else for (const id of patternIds(d.id)) scope.set(id, 'plain');
        }
    for (const n of nodes) {
      if (n.type === 'DeclarationTag' || n.type === 'ConstTag') {
        for (const d of n.declaration.declarations) {
          const init = runeOf(d.init) === '$derived' ? d.init.arguments[0] : d.init;
          const t = rw(init, scope);
          if (d.id.type === 'Identifier') {
            used.add('createMemo');
            decls.push(
              'const ' +
                d.id.name +
                ' = createMemo(() => ' +
                (init.type === 'ObjectExpression' ? '(' + t + ')' : t) +
                ');'
            );
          } else
            decls.push(
              'const ' +
                src.slice(d.id.start, d.id.end) +
                ' = ' +
                t +
                '; ' +
                todo('destructured template const: not reactive')
            );
        }
        continue;
      }
      if (n.type === 'SnippetBlock') {
        const s = snippet(n, scope);
        if (inComponent)
          props.push(
            n.expression.name +
              '={' +
              (n.parameters.length ? s : wrap(inline(frag(n.body.nodes, scope)))) +
              '}'
          );
        else decls.push(snippetFn(n, scope));
        continue;
      }
      out.push(node(n, scope));
    }
    return { jsx: out.join(''), props, decls };
  }
  const arrowBody = (f) =>
    f.decls.length ? '{ ' + f.decls.join(' ') + ' return ' + wrap(f.jsx) + '; }' : wrap(f.jsx);
  const inline = (f) => (f.decls.length ? '{(() => ' + arrowBody(f) + ')()}' : f.jsx);
  function snippet(n, scope) {
    const inner = new Map(scope);
    for (const p of n.parameters) for (const id of patternIds(p)) inner.set(id, 'plain');
    const params = n.parameters.map((p) => src.slice(p.start, p.end)).join(', ');
    return '(' + params + ') => ' + arrowBody(frag(n.body.nodes, inner));
  }
  function snippetFn(n, scope) {
    const inner = new Map(scope);
    for (const p of n.parameters) for (const id of patternIds(p)) inner.set(id, 'plain');
    const f = frag(n.body.nodes, inner);
    return (
      'function ' +
      n.expression.name +
      '(' +
      n.parameters.map((p) => src.slice(p.start, p.end)).join(', ') +
      ') { ' +
      f.decls.join(' ') +
      ' return ' +
      wrap(f.jsx) +
      '; }'
    );
  }
  const wrap = (jsx) => (jsx.trim() === '' ? 'null' : '<>' + jsx + '</>');
  const ex = (e, scope) => '{' + rw(e, scope) + '}';

  function node(n, scope) {
    switch (n.type) {
      case 'Text':
        return n.raw.replace(/[{}]/g, (c) => "{'" + c + "'}");
      case 'Comment':
        return '{/*' + n.data.replaceAll('*/', '* /') + '*/}';
      case 'ExpressionTag':
        return ex(n.expression, scope);
      case 'RegularElement':
        return element(n, n.name, scope, true);
      case 'Component':
        return element(n, n.name, scope, false);
      case 'IfBlock':
        return ifBlock(n, scope);
      case 'EachBlock':
        return each(n, scope);
      case 'RenderTag':
        return render(n, scope);
      case 'HtmlTag':
        return (
          '{' + todo('{@html}: put innerHTML on the parent element') + rw(n.expression, scope) + '}'
        );
      case 'SvelteHead':
        return headTag(n, scope);
      case 'SvelteBoundary': {
        used.add('Errored');
        used.add('Loading');
        return (
          '<Errored fallback={(err) => ' +
          todo('boundary failed snippet') +
          ' String(err())}><Loading>' +
          inline(frag(n.fragment.nodes, scope)) +
          '</Loading></Errored>'
        );
      }
      case 'ConstTag':
        return '{' + todo(src.slice(n.start, n.end)) + '}';
      default:
        return '{' + todo(n.type + ': ' + src.slice(n.start, Math.min(n.end, n.start + 60))) + '}';
    }
  }
  function headTag(n, scope) {
    return n.fragment.nodes
      .map((c) => {
        if (
          (c.type === 'RegularElement' || c.type === 'TitleElement') &&
          ['title', 'meta', 'link'].includes(c.name)
        ) {
          meta.add(cap(c.name));
          return element(c, cap(c.name), scope, false);
        }
        return c.type === 'Text' ? c.raw : node(c, scope);
      })
      .join('');
  }
  function render(n, scope) {
    const call = n.expression.type === 'ChainExpression' ? n.expression.expression : n.expression;
    const callee = call.callee;
    if (
      callee.type === 'Identifier' &&
      call.arguments.length === 0 &&
      scope.get(callee.name)?.startsWith('prop:')
    ) {
      // children / an argless snippet prop: in Solid it is the JSX itself
      return '{props.' + scope.get(callee.name).slice(5) + '}';
    }
    return ex(n.expression, scope);
  }
  function ifBlock(n, scope) {
    const chain = [];
    let cur = n;
    let fallback = null;
    for (;;) {
      chain.push([cur.test, cur.consequent.nodes]);
      const alt = cur.alternate?.nodes ?? null;
      const only = alt?.filter((x) => !(x.type === 'Text' && x.data.trim() === ''));
      if (only?.length === 1 && only[0].type === 'IfBlock' && only[0].elseif) {
        cur = only[0];
        continue;
      }
      fallback = alt;
      break;
    }
    const fb = fallback ? ' fallback={' + wrap(inline(frag(fallback, scope))) + '}' : '';
    if (chain.length === 1) {
      used.add('Show');
      return (
        '<Show when={' +
        rw(chain[0][0], scope) +
        '}' +
        fb +
        '>' +
        inline(frag(chain[0][1], scope)) +
        '</Show>'
      );
    }
    used.add('Switch');
    used.add('Match');
    return (
      '<Switch' +
      fb +
      '>' +
      chain
        .map(
          ([t, b]) => '<Match when={' + rw(t, scope) + '}>' + inline(frag(b, scope)) + '</Match>'
        )
        .join('') +
      '</Switch>'
    );
  }
  function each(n, scope) {
    used.add('For');
    const inner = new Map(scope);
    if (n.context) for (const id of patternIds(n.context)) inner.set(id, 'plain');
    if (n.index) inner.set(n.index, 'accessor');
    const item = n.context ? src.slice(n.context.start, n.context.end) : '_';
    const trivialKey =
      n.key &&
      n.key.type === 'Identifier' &&
      (n.key.name === n.context?.name || n.key.name === n.index);
    const key = ''; // Svelte's (key) dropped: For keys by item identity, same output, maybe more re-renders
    const fb = n.fallback ? ' fallback={' + wrap(inline(frag(n.fallback.nodes, scope))) + '}' : '';
    return (
      '<For each={' +
      rw(n.expression, scope) +
      '}' +
      fb +
      '>{' +
      key +
      '(' +
      item +
      (n.index ? ', ' + n.index : '') +
      ') => ' +
      arrowBody(frag(n.body.nodes, inner)) +
      '}</For>'
    );
  }

  function attrValue(v, scope) {
    if (v === true) return null;
    const parts = Array.isArray(v) ? v : [v];
    if (parts.length === 1 && parts[0].type === 'Text') return JSON.stringify(parts[0].data);
    if (parts.length === 1) return '{' + rw(parts[0].expression, scope) + '}';
    return (
      '{' +
      BT +
      parts
        .map((p) =>
          p.type === 'Text'
            ? p.data.replace(/[\x60$\\]/g, '\\$&')
            : '$' + '{' + rw(p.expression, scope) + '}'
        )
        .join('') +
      BT +
      '}'
    );
  }
  function element(n, tag, scope, isDom) {
    const attrs = [];
    const classes = []; // ClassValue items
    const style = [];
    const notes = [];
    let classAt = -1;
    for (const a of n.attributes) {
      switch (a.type) {
        case 'Attribute': {
          const v = attrValue(a.value, scope);
          if (a.name === 'class' && isDom) {
            if (classAt < 0) classAt = attrs.length;
            if (v === null) break;
            if (!scoped) {
              classes.push(v.startsWith('{') ? v.slice(1, -1) : v);
              break;
            }
            for (const p of Array.isArray(a.value) ? a.value : [a.value]) {
              if (p.type === 'Text') {
                if (p.data.trim()) classes.push({ js: strTokens(p.data) });
              } else classes.push({ js: clsNode(p.expression, scope) });
            }
            break;
          }
          attrs.push(v === null ? a.name : camelEvent(a.name) + '=' + v);
          break;
        }
        case 'SpreadAttribute':
          attrs.push('{...' + rw(a.expression, scope) + '}');
          break; // ponytail: a spread's class replaces ours (Svelte merges); clsx both if it bites
        case 'ClassDirective':
          classes.push(
            scoped
              ? {
                  js:
                    '{ ' +
                    (local.has(a.name) ? '[' + tok(a.name) + ']' : JSON.stringify(a.name)) +
                    ': ' +
                    rw(a.expression, scope) +
                    ' }'
                }
              : '{ ' + JSON.stringify(a.name) + ': ' + rw(a.expression, scope) + ' }'
          );
          break;
        case 'StyleDirective':
          style.push([a.name, a.value === true ? a.name : attrValue(a.value, scope)]);
          break;
        case 'BindDirective': {
          const x = a.expression.type === 'Identifier' ? a.expression.name : null;
          const k = x && scope.get(x);
          if (a.name === 'this') {
            attrs.push(
              'ref={' +
                (k === 'signal'
                  ? 'set' + cap(x)
                  : src.slice(a.expression.start, a.expression.end)) +
                '}'
            );
            break;
          }
          if (isDom && k === 'signal' && ['value', 'checked'].includes(a.name)) {
            attrs.push(
              a.name +
                '={' +
                x +
                '()} onInput={(e) => set' +
                cap(x) +
                '(e.currentTarget.' +
                a.name +
                ')}'
            );
            break;
          }
          notes.push(
            todo('bind:' + a.name + '={' + src.slice(a.expression.start, a.expression.end) + '}')
          );
          break;
        }
        case 'TransitionDirective':
        case 'AnimateDirective':
          notes.push(todo(src.slice(a.start, a.end) + ': use motion recipes'));
          break;
        default:
          notes.push(todo(a.type + ' ' + src.slice(a.start, a.end)));
      }
    }
    if (isDom && scoped) classes.push({ js: tok('scope') });
    if (classes.length) {
      let value;
      if (!scoped) {
        const allStr = classes.every((c) => c.startsWith('"'));
        value = allStr
          ? JSON.stringify(classes.map((c) => JSON.parse(c)).join(' '))
          : '{' + (classes.length === 1 ? classes[0] : '[' + classes.join(', ') + ']') + '}';
      } else {
        const parts = classes.map((c) => c.js);
        value = '{' + (parts.length === 1 ? parts[0] : '[' + parts.join(', ') + ']') + '}';
      }
      attrs.splice(classAt < 0 ? attrs.length : classAt, 0, 'class=' + value);
    }
    if (style.length) {
      if (attrs.some((x) => x.startsWith('style=')))
        notes.push(todo('style= and style: on one element'));
      else
        attrs.push(
          'style={{ ' +
            style
              .map(([k, v]) => JSON.stringify(k) + ': ' + (v.startsWith('{') ? v.slice(1, -1) : v))
              .join(', ') +
            ' }}'
        );
    }
    const kids = n.fragment.nodes;
    const f = frag(kids, scope, !isDom);
    attrs.push(...f.props);
    const kidsJsx = inline(f);
    const open = '<' + tag + (attrs.length ? ' ' + attrs.join(' ') : '');
    const pre = notes.length ? '{' + notes.join(' ') + '}' : '';
    if (kidsJsx.trim() === '') return pre + open + ' />';
    return pre + open + '>' + kidsJsx + '</' + tag + '>';
  }

  const roots = ast.fragment.nodes.filter(
    (x) => !(x.type === 'Text' && x.data.trim() === '') && x.type !== 'SnippetBlock'
  );
  const single = roots.length === 1 && /Element|Component/.test(roots[0].type);
  const topFrag = frag(ast.fragment.nodes, top);
  body.push(...topFrag.decls);
  const jsx = topFrag.jsx.trim();
  const moduleParts = [];
  {
    let p = ast.module?.content.start ?? 0;
    for (const st of ast.module?.content.body ?? []) {
      const gap = src.slice(p, st.start).replace(/^\s*\n/, '');
      p = st.end;
      if (st.type === 'ImportDeclaration') {
        const s = importOf(st);
        if (s !== null) head.push(gap + s);
        continue;
      }
      moduleParts.push(
        gap +
          (st.type === 'ExportNamedDeclaration' && st.declaration?.type === 'VariableDeclaration'
            ? 'export ' + statement(st.declaration)
            : statement(st))
      );
    }
  }
  const moduleScript = moduleParts.join('\n');
  const solidImports = [...used].sort();
  const out = [
    '// Converted from ' + file + ' by scripts/svelte2solid/convert.mjs',
    solidImports.length ? 'import { ' + solidImports.join(', ') + " } from 'solid-js';" : null,
    meta.size ? 'import { ' + [...meta].sort().join(', ') + " } from '@solidjs/meta';" : null,
    jsxType ? "import type { JSX } from '@solidjs/web';" : null,
    scoped ? 'import ' + S + " from './" + path.basename(file, '.svelte') + ".module.css';" : null,
    usesCx ? "import { cx } from '" + cxImport + "';" : null,
    ...head,
    moduleScript || null,
    '',
    'export default function ' +
      name +
      genericsText +
      '(' +
      (propsParam
        ? (propsParam.raw ? 'rawProps' : 'props') +
          ': ' +
          (genericTypes.has(propsParam.type)
            ? propsParam.type + '<' + genericNames.join(', ') + '>'
            : propsParam.type)
        : '') +
      ') {',
    ...body.map(indent),
    ...snippetsTop.map(indent),
    '  return ' +
      (jsx === ''
        ? 'null'
        : '(\n' +
          indent(indent(single && !jsx.startsWith('{') ? jsx : '<>' + jsx + '</>')) +
          '\n  )') +
      ';',
    '}',
    ''
  ].filter((l) => l !== null);
  return { name, tsx: out.join('\n'), css, todos, imports };
}

function runeOf(e) {
  if (e?.type !== 'CallExpression') return null;
  const c = e.callee;
  if (c.type === 'Identifier' && c.name.startsWith('$')) return c.name;
  if (
    c.type === 'MemberExpression' &&
    c.object.type === 'Identifier' &&
    c.object.name.startsWith('$') &&
    c.property.type === 'Identifier'
  )
    return c.object.name + '.' + c.property.name;
  return null;
}
// svelte/elements types -> Solid's JSX namespace. ponytail: the common names only
const svelteTypes = (t) =>
  t
    .replace(/\b(on[a-z]+)(\??:)/g, (m, n, c) => camelEvent(n) + c)
    .replace(/\bSvelteHTMLElements\b/g, 'JSX.IntrinsicElements')
    .replace(/\bHTMLAttributes\b/g, 'JSX.HTMLAttributes')
    .replace(/\bHTML(\w+)Attributes\b/g, 'JSX.$1HTMLAttributes<HTML$1Element>');
const MUTATORS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'add',
  'delete',
  'clear'
]);
const rootId = (m) => {
  while (m.type === 'MemberExpression' || m.type === 'ChainExpression')
    m = m.object ?? m.expression;
  return m.type === 'Identifier' ? m.name : null;
};
const EVENTS = new Map([
  ['onafterprint', 'onAfterPrint'],
  ['onbeforeprint', 'onBeforePrint'],
  ['onbeforeunload', 'onBeforeUnload'],
  ['ondevicemotion', 'onDeviceMotion'],
  ['ondeviceorientation', 'onDeviceOrientation'],
  ['ondeviceorientationabsolute', 'onDeviceOrientationAbsolute'],
  ['ongamepadconnected', 'onGamepadConnected'],
  ['ongamepaddisconnected', 'onGamepadDisconnected'],
  ['onhashchange', 'onHashchange'],
  ['onlanguagechange', 'onLanguageChange'],
  ['onmessage', 'onMessage'],
  ['onmessageerror', 'onMessageError'],
  ['onoffline', 'onOffline'],
  ['ononline', 'onOnline'],
  ['onorientationchange', 'onOrientationChange'],
  ['onpagehide', 'onPageHide'],
  ['onpagereveal', 'onPageReveal'],
  ['onpageshow', 'onPageShow'],
  ['onpageswap', 'onPageSwap'],
  ['onpopstate', 'onPopstate'],
  ['onrejectionhandled', 'onRejectionHandled'],
  ['onstorage', 'onStorage'],
  ['onunhandledrejection', 'onUnhandledRejection'],
  ['onunload', 'onUnload'],
  ['onabort', 'onAbort'],
  ['onanimationcancel', 'onAnimationCancel'],
  ['onanimationend', 'onAnimationEnd'],
  ['onanimationiteration', 'onAnimationIteration'],
  ['onanimationstart', 'onAnimationStart'],
  ['onauxclick', 'onAuxClick'],
  ['onbeforecopy', 'onBeforeCopy'],
  ['onbeforecut', 'onBeforeCut'],
  ['onbeforeinput', 'onBeforeInput'],
  ['onbeforematch', 'onBeforeMatch'],
  ['onbeforepaste', 'onBeforePaste'],
  ['onbeforetoggle', 'onBeforeToggle'],
  ['onbeforexrselect', 'onBeforeXRSelect'],
  ['onblur', 'onBlur'],
  ['oncancel', 'onCancel'],
  ['oncanplay', 'onCanPlay'],
  ['oncanplaythrough', 'onCanPlayThrough'],
  ['onchange', 'onChange'],
  ['onclick', 'onClick'],
  ['onclose', 'onClose'],
  ['oncommand', 'onCommand'],
  ['oncompositionend', 'onCompositionEnd'],
  ['oncompositionstart', 'onCompositionStart'],
  ['oncompositionupdate', 'onCompositionUpdate'],
  ['oncontentvisibilityautostatechange', 'onContentVisibilityAutoStateChange'],
  ['oncontextlost', 'onContextLost'],
  ['oncontextmenu', 'onContextMenu'],
  ['oncontextrestored', 'onContextRestored'],
  ['oncopy', 'onCopy'],
  ['oncuechange', 'onCueChange'],
  ['oncut', 'onCut'],
  ['ondblclick', 'onDblClick'],
  ['ondrag', 'onDrag'],
  ['ondragend', 'onDragEnd'],
  ['ondragenter', 'onDragEnter'],
  ['ondragexit', 'onDragExit'],
  ['ondragleave', 'onDragLeave'],
  ['ondragover', 'onDragOver'],
  ['ondragstart', 'onDragStart'],
  ['ondrop', 'onDrop'],
  ['ondurationchange', 'onDurationChange'],
  ['onemptied', 'onEmptied'],
  ['onended', 'onEnded'],
  ['onerror', 'onError'],
  ['onfocus', 'onFocus'],
  ['onfocusin', 'onFocusIn'],
  ['onfocusout', 'onFocusOut'],
  ['onformdata', 'onFormData'],
  ['onfullscreenchange', 'onFullscreenChange'],
  ['onfullscreenerror', 'onFullscreenError'],
  ['ongotpointercapture', 'onGotPointerCapture'],
  ['oninput', 'onInput'],
  ['oninvalid', 'onInvalid'],
  ['onkeydown', 'onKeyDown'],
  ['onkeypress', 'onKeyPress'],
  ['onkeyup', 'onKeyUp'],
  ['onload', 'onLoad'],
  ['onloadeddata', 'onLoadedData'],
  ['onloadedmetadata', 'onLoadedMetadata'],
  ['onloadstart', 'onLoadStart'],
  ['onlostpointercapture', 'onLostPointerCapture'],
  ['onmousedown', 'onMouseDown'],
  ['onmouseenter', 'onMouseEnter'],
  ['onmouseleave', 'onMouseLeave'],
  ['onmousemove', 'onMouseMove'],
  ['onmouseout', 'onMouseOut'],
  ['onmouseover', 'onMouseOver'],
  ['onmouseup', 'onMouseUp'],
  ['onpaste', 'onPaste'],
  ['onpause', 'onPause'],
  ['onplay', 'onPlay'],
  ['onplaying', 'onPlaying'],
  ['onpointercancel', 'onPointerCancel'],
  ['onpointerdown', 'onPointerDown'],
  ['onpointerenter', 'onPointerEnter'],
  ['onpointerleave', 'onPointerLeave'],
  ['onpointermove', 'onPointerMove'],
  ['onpointerout', 'onPointerOut'],
  ['onpointerover', 'onPointerOver'],
  ['onpointerrawupdate', 'onPointerRawUpdate'],
  ['onpointerup', 'onPointerUp'],
  ['onprogress', 'onProgress'],
  ['onratechange', 'onRateChange'],
  ['onreset', 'onReset'],
  ['onresize', 'onResize'],
  ['onscroll', 'onScroll'],
  ['onscrollend', 'onScrollEnd'],
  ['onscrollsnapchange', 'onScrollSnapChange'],
  ['onscrollsnapchanging', 'onScrollSnapChanging'],
  ['onsecuritypolicyviolation', 'onSecurityPolicyViolation'],
  ['onseeked', 'onSeeked'],
  ['onseeking', 'onSeeking'],
  ['onselect', 'onSelect'],
  ['onselectionchange', 'onSelectionChange'],
  ['onselectstart', 'onSelectStart'],
  ['onslotchange', 'onSlotChange'],
  ['onstalled', 'onStalled'],
  ['onsubmit', 'onSubmit'],
  ['onsuspend', 'onSuspend'],
  ['ontimeupdate', 'onTimeUpdate'],
  ['ontoggle', 'onToggle'],
  ['ontouchcancel', 'onTouchCancel'],
  ['ontouchend', 'onTouchEnd'],
  ['ontouchmove', 'onTouchMove'],
  ['ontouchstart', 'onTouchStart'],
  ['ontransitioncancel', 'onTransitionCancel'],
  ['ontransitionend', 'onTransitionEnd'],
  ['ontransitionrun', 'onTransitionRun'],
  ['ontransitionstart', 'onTransitionStart'],
  ['onvolumechange', 'onVolumeChange'],
  ['onwaiting', 'onWaiting'],
  ['onwheel', 'onWheel'],
  ['onencrypted', 'onEncrypted'],
  ['onwaitingforkey', 'onWaitingForKey'],
  ['onenterpictureinpicture', 'onEnterPictureInPicture'],
  ['onleavepictureinpicture', 'onLeavePictureInPicture'],
  ['onbegin', 'onBegin'],
  ['onend', 'onEnd'],
  ['onrepeat', 'onRepeat']
]);
// Svelte's DOM events are lower-case (onclick), Solid's types camelCase (onClick). Same rename in props types and reads.
const camelEvent = (n) => EVENTS.get(n) ?? n;
const keyName = (k) => (k.type === 'Identifier' ? k.name : String(k.value));
function hasAwait(n) {
  if (!isNode(n)) return false;
  if (n.type === 'AwaitExpression') return true;
  if (/Function/.test(n.type)) return false;
  return Object.values(n).some((v) =>
    Array.isArray(v) ? v.some(hasAwait) : isNode(v) && hasAwait(v)
  );
}
function patternIds(p) {
  if (!p) return [];
  switch (p.type) {
    case 'Identifier':
      return [p.name];
    case 'AssignmentPattern':
      return patternIds(p.left);
    case 'RestElement':
      return patternIds(p.argument);
    case 'ObjectPattern':
      return p.properties.flatMap((x) => patternIds(x.type === 'RestElement' ? x : x.value));
    case 'ArrayPattern':
      return p.elements.flatMap(patternIds);
    default:
      return [];
  }
}
function isRead(n, parent, key) {
  if (!parent) return true;
  if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return false;
  if (
    /^(Property|PropertyDefinition|MethodDefinition)$/.test(parent.type) &&
    key === 'key' &&
    !parent.computed
  )
    return false;
  if (parent.type === 'VariableDeclarator' && key === 'id') return false;
  if (/^(Import|Export)/.test(parent.type)) return false;
  if (
    parent.type.startsWith('TS') &&
    !/^TS(AsExpression|NonNullExpression|SatisfiesExpression)$/.test(parent.type)
  )
    return false;
  if (/^(LabeledStatement|BreakStatement|ContinueStatement)$/.test(parent.type)) return false;
  return true;
}
function componentName(file) {
  const base = path.basename(file, '.svelte').replace(/^\+/, '').replace(/@.*$/, '');
  const n = base.replace(/(^|[-_.\s])(\w)/g, (_, __, c) => c.toUpperCase()).replace(/[^\w$]/g, '');
  return /^[A-Z]/.test(n) ? n : 'C' + n;
}
function splitTop(s) {
  const out = [];
  let d = 0,
    cur = '';
  for (const c of s) {
    if ('<([{'.includes(c)) d++;
    if ('>)]}'.includes(c)) d--;
    if (c === ',' && d === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
const indent = (s) =>
  s
    .split('\n')
    .map((l) => (l ? '  ' + l : l))
    .join('\n');

// --- CLI
if (fs.realpathSync(process.argv[1]) === new URL(import.meta.url).pathname) {
  const args = process.argv.slice(2);
  const oi = args.indexOf('--out');
  const out = oi >= 0 ? args.splice(oi, 2)[1] : 'svelte2solid-out';
  const ci = args.indexOf('--cx-import');
  const cxImport = ci >= 0 ? args.splice(ci, 2)[1] : '#lib/css-module';
  fs.mkdirSync(path.join(out, 'src/lib'), { recursive: true });
  fs.copyFileSync(
    new URL('./css-module.ts', import.meta.url), // the cx runtime, for --cx-import's default
    path.join(out, 'src/lib/css-module.ts')
  );
  for (const f of args) {
    const r = convert(fs.readFileSync(f, 'utf8'), f, { cxImport });
    const dir = path.join(out, path.dirname(f));
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(f, '.svelte');
    fs.writeFileSync(path.join(dir, base + '.tsx'), r.tsx);
    if (r.css) fs.writeFileSync(path.join(dir, base + '.module.css'), r.css);
    console.log(f + '\t' + r.todos.length + ' TODO');
  }
}
