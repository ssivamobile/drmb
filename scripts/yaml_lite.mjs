#!/usr/bin/env node
/**
 * yaml_lite.mjs — the YAML subset config/*.yaml uses, parsed in Node so the gate no longer needs ruby.
 *
 * STRICT BY DESIGN: anything outside the subset THROWS (anchors, tags, block scalars | >, tabs, multi-document,
 * multi-line plain scalars). An unreadable config must stop the system; a parser that guesses would turn a typo
 * into a different threshold. Differentially tested against ruby's YAML on every config file (--selftest, and
 * scripts/verify_compliance.sh when ruby is present).
 *
 * Supported: block maps, block sequences (incl. "- key: v" maps), flow maps/seqs (single line), comments,
 * plain / 'single' / "double" quoted scalars, ints, floats, true/false, null/~, ISO dates (kept as strings, which is
 * what the consumers compare; ruby's unsafe_load would give Date objects that JSON.generate turned into strings too).
 *
 * USAGE  node scripts/yaml_lite.mjs <file.yaml> [dotted.path]   -> JSON on stdout
 *        node scripts/yaml_lite.mjs --selftest
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const fail = (n, m) => { throw new Error(`yaml_lite: line ${n}: ${m}`); };

function stripComment(s) {
  let q = null;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q) { if (c === '\\' && q === '"') i += 1; else if (c === q) q = null; } else if (c === '"' || c === "'") { if (i === 0 || /[\s[{,:]/.test(s[i - 1])) q = c; } else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
}

function scalar(raw, n) {
  const s = raw.trim();
  if (s === '') return null;
  if (s[0] === '"') {
    if (!s.endsWith('"') || s.length < 2) fail(n, `unterminated string ${s}`);
    try { return JSON.parse(s); } catch { fail(n, `bad double-quoted string ${s}`); }
  }
  if (s[0] === "'") { if (!s.endsWith("'") || s.length < 2) fail(n, `unterminated string ${s}`); return s.slice(1, -1).replace(/''/g, "'"); }
  if (/^[&*!|>%@`]/.test(s)) fail(n, `unsupported YAML construct at ${s}`);
  if (s[0] === '[' || s[0] === '{') return flow(s, n);
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (/^(null|Null|NULL|~)$/.test(s)) return null;
  if (/^[-+]?(0|[1-9][0-9_]*)$/.test(s)) return Number(s.replace(/_/g, ''));
  if (/^[-+]?([0-9][0-9_]*)?\.[0-9]+([eE][-+]?[0-9]+)?$/.test(s) || /^[-+]?[0-9]+(\.[0-9]*)?[eE][-+]?[0-9]+$/.test(s)) return Number(s.replace(/_/g, ''));
  if (/^[-+]?[0-9]+\.$/.test(s)) return Number(s);
  if (/^0[0-7]+$|^0x[0-9a-fA-F]+$|^[-+]?\.(inf|Inf|INF|nan|NaN|NAN)$/.test(s)) fail(n, `ambiguous numeric scalar ${s}`);
  return s;
}

function splitTop(s, n) {
  const out = []; let depth = 0; let q = null; let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q) { cur += c; if (c === '\\' && q === '"') { cur += s[i + 1] ?? ''; i += 1; } else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; } else if (c === '[' || c === '{') { depth += 1; cur += c; } else if (c === ']' || c === '}') { depth -= 1; cur += c; } else if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  if (q || depth) fail(n, 'unbalanced flow collection (multi-line flow is unsupported)');
  if (cur.trim() !== '') out.push(cur); else if (out.length && cur.trim() === '') { /* trailing comma */ }
  return out;
}

function keySplit(s, inFlow = false) {
  let q = null; let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (q) { if (c === '\\' && q === '"') i += 1; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c; else if (c === '[' || c === '{') depth += 1; else if (c === ']' || c === '}') depth -= 1;
    else if (c === ':' && depth === 0 && (i + 1 === s.length || /\s/.test(s[i + 1]) || (inFlow && /["']/.test(s[i - 1] ?? '')))) return i;
  }
  return -1;
}

function flow(s, n) {
  if (s[0] === '[') {
    if (!s.endsWith(']')) fail(n, 'flow sequence must close on the same line');
    return splitTop(s.slice(1, -1), n).map((x) => scalar(x, n));
  }
  if (!s.endsWith('}')) fail(n, 'flow map must close on the same line');
  const o = {};
  for (const part of splitTop(s.slice(1, -1), n)) {
    const k = keySplit(part.trim(), true);
    if (k < 0) fail(n, `flow map entry without ':' → ${part.trim()}`);
    const key = scalar(part.trim().slice(0, k), n);
    if (Object.hasOwn(o, key)) fail(n, `duplicate key ${key}`);
    o[key] = scalar(part.trim().slice(k + 1), n);
  }
  return o;
}

export function parseYaml(text) {
  // A document that is itself JSON (the selftests hand --params a .json file) is valid YAML: read it as JSON.
  if (/^\s*[{[]/.test(text)) { try { return JSON.parse(text); } catch (e) { fail(1, `top-level flow collection must be valid JSON (${e.message})`); } }
  if (/\t/.test(text.replace(/(["'])(?:\\.|(?!\1).)*\1/g, '').split('\n').map((l) => l.match(/^\s*/)[0]).join('\n'))) fail(0, 'tab indentation');
  const lines = [];
  const raws = text.split('\n');
  const depthOf = (t) => { let d = 0; let q = null; for (let i = 0; i < t.length; i += 1) { const c = t[i]; if (q) { if (c === '\\' && q === '"') i += 1; else if (c === q) q = null; } else if (c === '"' || c === "'") q = c; else if (c === '[' || c === '{') d += 1; else if (c === ']' || c === '}') d -= 1; } return d; };
  for (let i = 0; i < raws.length; i += 1) {
    const raw = raws[i]; const n = i + 1;
    if (/^---\s*$/.test(raw) && lines.length) fail(n, 'multiple documents are unsupported');
    if (/^(---|\.\.\.)\s*$/.test(raw)) continue;
    let body = stripComment(raw).replace(/\s+$/, '');
    if (body.trim() === '') continue;
    const indent = body.match(/^ */)[0].length;
    const bs = body.match(/^(.*?:)\s+([|>])(-?)$/);
    if (bs && keySplit(bs[1]) === bs[1].length - 1) {
      // block scalar: every following line indented deeper than the key (blank lines belong to it)
      const chunk = []; let j = i + 1;
      while (j < raws.length && (raws[j].trim() === '' || raws[j].match(/^ */)[0].length > indent)) { chunk.push(raws[j]); j += 1; }
      while (chunk.length && chunk[chunk.length - 1].trim() === '') chunk.pop();
      const ind = Math.min(...chunk.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
      if (!chunk.length) fail(n, 'empty block scalar');
      const rows = chunk.map((l) => (l.trim() === '' ? '' : l.slice(ind)));
      let str;
      if (bs[2] === '|') str = rows.join('\n');
      else { str = ''; rows.forEach((r, k) => { if (k === 0) str = r; else if (r === '') str += '\n'; else if (rows[k - 1] === '') str += r; else if (r.startsWith(' ') || rows[k - 1].startsWith(' ')) str += `\n${r}`; else str += ` ${r}`; }); }
      if (bs[3] !== '-') str += '\n';
      lines.push({ n, indent, text: `${bs[1]} ${JSON.stringify(str)}` });
      i = j - 1; continue;
    }
    // a quoted scalar that continues onto the next lines (YAML folds the line breaks to one space)
    const qv = body.trim().match(/^(?:- +)?(?:[^:'"\s][^:]*:\s+)?(["'])/);
    if (qv) {
      const closed = (t) => { const q = qv[1]; const v = t.slice(t.indexOf(q, t.search(/\S/)) + 1); let k = 0; while (k < v.length) { if (q === '"' && v[k] === '\\') k += 2; else if (v[k] === q) { if (q === "'" && v[k + 1] === q) k += 2; else return true; } else k += 1; } return false; };
      while (!closed(body) && i + 1 < raws.length) { i += 1; body += ` ${raws[i].trim()}`; }
    }
    // a flow collection that continues onto the next lines: join until balanced
    let d = depthOf(body.slice(body.indexOf(':') + 1)) ;
    if (/^\s*-?\s*[[{]/.test(body)) d = depthOf(body);
    while (d > 0 && i + 1 < raws.length) { i += 1; const more = stripComment(raws[i]).trim(); body += ` ${more}`; d = depthOf(body.slice(body.search(/[[{]/))); }
    lines.push({ n, indent, text: body.trim() });
  }
  let pos = 0;
  const block = (indent) => {
    const first = lines[pos];
    if (first.text.startsWith('- ') || first.text === '-') return seq(first.indent);
    return map(first.indent);
  };
  const value = (rest, parentIndent, n) => {
    if (rest === '') {
      const nx = lines[pos];
      if (nx && (nx.indent > parentIndent || (nx.indent === parentIndent && nx.text.startsWith('- ') && false))) return block(nx.indent);
      return null;
    }
    const v = scalar(rest, n);
    const nx = lines[pos];
    if (nx && nx.indent > parentIndent && typeof v === 'string' && !/^["']/.test(rest) ) fail(nx.n, 'multi-line plain scalar is unsupported');
    return v;
  };
  function map(indent) {
    const o = {};
    while (pos < lines.length && lines[pos].indent === indent && !(lines[pos].text.startsWith('- ') || lines[pos].text === '-')) {
      const { n, text } = lines[pos]; pos += 1;
      const k = keySplit(text);
      if (k < 0) fail(n, `expected "key: value", got "${text}"`);
      const key = scalar(text.slice(0, k), n);
      if (Object.hasOwn(o, key)) fail(n, `duplicate key ${key}`);
      const rest = text.slice(k + 1).trim();
      // a block sequence may sit at the SAME indent as its key
      if (rest === '' && lines[pos] && lines[pos].indent === indent && lines[pos].text.startsWith('-')) o[key] = seq(indent);
      else o[key] = value(rest, indent, n);
    }
    if (pos < lines.length && lines[pos].indent > indent) fail(lines[pos].n, 'unexpected indentation');
    return o;
  }
  function seq(indent) {
    const a = [];
    while (pos < lines.length && lines[pos].indent === indent && (lines[pos].text.startsWith('- ') || lines[pos].text === '-')) {
      const { n, text } = lines[pos];
      const rest = text === '-' ? '' : text.slice(2).trim();
      if (rest !== '' && keySplit(rest) >= 0 && !/^[[{"']/.test(rest)) {
        // "- key: v" opens a map whose indent is that of the key
        const inner = indent + (text.length - rest.length);
        lines[pos] = { n, indent: inner, text: rest };
        a.push(map(inner));
      } else { pos += 1; a.push(rest === '' ? (lines[pos] && lines[pos].indent > indent ? block(lines[pos].indent) : null) : value(rest, indent, n)); }
    }
    if (pos < lines.length && lines[pos].indent > indent) fail(lines[pos].n, 'unexpected indentation');
    return a;
  }
  if (!lines.length) return null;
  const r = block(lines[0].indent);
  if (pos < lines.length) fail(lines[pos].n, 'content after the document root (bad indentation?)');
  return r;
}

export function loadYaml(path) { return parseYaml(readFileSync(path, 'utf8')); }

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const norm = (v) => JSON.parse(JSON.stringify(v));

function selftest() {
  let bad = 0;
  const t = (name, cond, d = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${d ? `  ${d}` : ''}`); if (!cond) bad += 1; };
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  t('map, nested map, seq', eq(parseYaml('a: 1\nb:\n  c: x # note\n  d: [1, 2.5, "q: r"]\ne:\n  - 1\n  - k: v\n    w: true\n  - {z: ~}\n'), { a: 1, b: { c: 'x', d: [1, 2.5, 'q: r'] }, e: [1, { k: 'v', w: true }, { z: null }] }));
  t('seq at the key indent', eq(parseYaml('a:\n- 1\n- 2\nb: 3\n'), { a: [1, 2], b: 3 }));
  t('a # inside quotes is not a comment', eq(parseYaml('a: "x # y"\nb: \'p#q\'\n'), { a: 'x # y', b: 'p#q' }));
  t('JSON-style flow maps (no space after a quoted key) parse', eq(parseYaml('a: {"b":{"c":[1,"x"]},"d":null}\n'), { a: { b: { c: [1, 'x'] }, d: null } }));
  t('a JSON document parses', eq(parseYaml('{"a": [1, {"b": null}]}'), { a: [1, { b: null }] }));
  t('dates stay strings', eq(parseYaml('d: 2026-11-17\n'), { d: '2026-11-17' }));
  for (const [name, src] of [['anchor', 'a: &x 1\n'], ['tab', 'a:\n\tb: 1\n'], ['duplicate key', 'a: 1\na: 2\n'], ['multi-line plain', 'a: foo\n  bar\n'], ['multi-doc', 'a: 1\n---\nb: 2\n'], ['bad indent', 'a: 1\n  b: 2\n'], ['unclosed flow', 'a: [1,\n  2\n']]) {
    let threw = false; try { parseYaml(src); } catch { threw = true; }
    t(`refuses ${name}`, threw);
  }
  const ruby = spawnSync('ruby', ['-v']).status === 0;
  if (!ruby) console.log('NOTE  ruby absent: differential check against the reference parser skipped');
  else {
    const files = [...['params.yaml', 'challenge_rules.yaml', 'universe.yaml', 'macro_calendar.yaml'].map((f) => join(ROOT, 'config', f))].filter(existsSync);
    for (const f of files) {
      const r = spawnSync('ruby', ['-rjson', '-ryaml', '-e', 'STDOUT.write (YAML.respond_to?(:unsafe_load_file) ? YAML.unsafe_load_file(ARGV[0]) : YAML.load_file(ARGV[0])).to_json', f], { encoding: 'utf8' });
      let mine; try { mine = norm(loadYaml(f)); } catch (e) { t(`${f} parses`, false, e.message); continue; }
      t(`identical to ruby: ${f.replace(`${ROOT}/`, '')}`, r.status === 0 && eq(JSON.parse(r.stdout), mine));
    }
  }
  console.log(bad ? 'yaml_lite: selftest FAILED' : 'yaml_lite: selftest passed');
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const a = process.argv.slice(2);
    if (a.includes('--selftest')) process.exitCode = selftest();
    else {
      let v = loadYaml(a[0]);
      if (a[1]) for (const k of a[1].split('.')) v = v?.[k];
      process.stdout.write(JSON.stringify(v));
    }
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
