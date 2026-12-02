#!/usr/bin/env node
/**
 * schema_check.mjs — the one JSON-schema subset validator. The gate (preflight_order.mjs) and the monitor tick's
 * producer-side heartbeat check both use it, so "the record satisfies the contract" cannot mean two different things.
 * Keywords: minLength/maxLength, allOf, if/then, type, const, enum, minimum/maximum, exclusiveMinimum/Maximum, pattern, format:date-time, minItems, items,
 * required, properties, additionalProperties:false. Any other keyword is IGNORED, so a schema must only rely on these;
 * --selftest fails if a schema under schema/ uses a validation keyword outside the list.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function typeOk(doc, t) {
  switch (t) {
    case 'string': return typeof doc === 'string';
    case 'number': return typeof doc === 'number' && Number.isFinite(doc);
    case 'integer': return Number.isInteger(doc);
    case 'boolean': return typeof doc === 'boolean';
    case 'null': return doc === null;
    case 'object': return doc !== null && typeof doc === 'object' && !Array.isArray(doc);
    case 'array': return Array.isArray(doc);
    default: return true;
  }
}

export function validate(doc, schema, pathLabel = '$', blockers = []) {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(doc, t))) {
      blockers.push(`${pathLabel}: expected ${types.join(' or ')}, got ${doc === null ? 'null' : Array.isArray(doc) ? 'array' : typeof doc}`);
      return blockers;
    }
  }
  if ('const' in schema && doc !== schema.const) blockers.push(`${pathLabel}: must be exactly ${JSON.stringify(schema.const)}, got ${JSON.stringify(doc)}`);
  if (schema.enum && !schema.enum.includes(doc)) blockers.push(`${pathLabel}: ${JSON.stringify(doc)} not in enum`);
  if (typeof doc === 'number') {
    if (schema.minimum !== undefined && doc < schema.minimum) blockers.push(`${pathLabel}: ${doc} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && doc > schema.maximum) blockers.push(`${pathLabel}: ${doc} > maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && doc <= schema.exclusiveMinimum) blockers.push(`${pathLabel}: ${doc} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && doc >= schema.exclusiveMaximum) blockers.push(`${pathLabel}: ${doc} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
  }
  if (schema.format === 'date-time' && (typeof doc !== 'string' || !Number.isFinite(Date.parse(doc)))) blockers.push(`${pathLabel}: not a valid date-time`);
  if (typeof doc === 'string' && schema.minLength !== undefined && doc.length < schema.minLength) blockers.push(`${pathLabel}: length ${doc.length} < minLength ${schema.minLength}`);
  if (typeof doc === 'string' && schema.maxLength !== undefined && doc.length > schema.maxLength) blockers.push(`${pathLabel}: length ${doc.length} > maxLength ${schema.maxLength}`);
  if (typeof doc === 'string' && schema.pattern && !new RegExp(schema.pattern).test(doc)) blockers.push(`${pathLabel}: does not match ${schema.pattern}`);
  if (Array.isArray(doc)) {
    if (schema.minItems && doc.length < schema.minItems) blockers.push(`${pathLabel}: ${doc.length} items < minItems ${schema.minItems}`);
    if (schema.items) doc.forEach((v, i) => validate(v, schema.items, `${pathLabel}[${i}]`, blockers));
  }
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    (schema.required || []).forEach((k) => { if (doc[k] === undefined) blockers.push(`${pathLabel}.${k}: required and absent`); });
    const props = schema.properties || {};
    Object.keys(doc).forEach((k) => {
      if (props[k]) validate(doc[k], props[k], `${pathLabel}.${k}`, blockers);
      else if (schema.additionalProperties === false) blockers.push(`${pathLabel}.${k}: not permitted by the schema`);
    });
  }
  (schema.allOf || []).forEach((sub) => validate(doc, sub, pathLabel, blockers));
  if (schema.if && schema.then && validate(doc, schema.if, pathLabel, []).length === 0) validate(doc, schema.then, pathLabel, blockers);
  return blockers;
}

const KNOWN = new Set(['$schema', '$id', '$ref', '$defs', 'title', 'description', 'type', 'const', 'enum', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'format', 'minItems', 'items', 'required', 'properties', 'minLength', 'maxLength', 'allOf', 'if', 'then', 'additionalProperties', 'examples', 'default', '$comment']);
/** Keywords a schema uses that validate() silently ignores (anyOf, oneOf, patternProperties, ...). */
export function ignoredKeywords(schema, path = '$') {
  const out = [];
  if (schema === null || typeof schema !== 'object') return out;
  for (const [k, v] of Object.entries(schema)) {
    if (!KNOWN.has(k)) out.push(`${path}.${k}`);
    if (k === 'properties') for (const [pk, pv] of Object.entries(v)) out.push(...ignoredKeywords(pv, `${path}.properties.${pk}`));
    else if (k === 'items') out.push(...ignoredKeywords(v, `${path}.items`));
    else if (k === 'allOf') v.forEach((sv, i) => out.push(...ignoredKeywords(sv, `${path}.allOf[${i}]`)));
    else if (k === 'if' || k === 'then') out.push(...ignoredKeywords(v, `${path}.${k}`));
    // $defs are not entered: nothing resolves $ref, so anything under them is documentation (the gate checks executor_view's approval in code).
  }
  return out;
}

function selftest() {
  let bad = 0;
  const t = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'} ${n}${d ? `  ${d}` : ''}`); if (!c) bad += 1; };
  const sc = { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'integer', minimum: 1 }, b: { type: 'string', format: 'date-time' } } };
  t('a valid record passes', validate({ a: 1, b: '2026-11-18T20:00:00Z' }, sc).length === 0);
  t('required, extra, type, minimum, date-time all refuse', validate({}, sc).length === 1 && validate({ a: 1, z: 1 }, sc).length === 1 && validate({ a: '1' }, sc).length === 1 && validate({ a: 0 }, sc).length === 1 && validate({ a: 1, b: 'x' }, sc).length === 1);
  t('maxLength and minLength refuse', validate({ s: 'abcd' }, { properties: { s: { type: 'string', maxLength: 3 } } }).length === 1 && validate({ s: 'a' }, { properties: { s: { type: 'string', minLength: 2 } } }).length === 1);
  const cond = { if: { properties: { k: { const: 'x' } } }, then: { required: ['m'] } };
  t('if/then applies only when the condition holds', validate({ k: 'x' }, cond).length === 1 && validate({ k: 'y' }, cond).length === 0);
  t('allOf subschemas all apply', validate({ n: 5 }, { allOf: [{ properties: { n: { minimum: 1 } } }, { properties: { n: { maximum: 3 } } }] }).length === 1);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'schema');
  for (const f of readdirSync(root).filter((n) => n.endsWith('.schema.json'))) {
    const ign = ignoredKeywords(JSON.parse(readFileSync(join(root, f), 'utf8')));
    t(`${f} uses only keywords validate() enforces`, ign.length === 0, ign.join(', '));
  }
  console.log(bad ? 'schema_check: selftest FAILED' : 'schema_check: selftest passed');
  return bad ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = process.argv.includes('--selftest') ? selftest() : 2;
