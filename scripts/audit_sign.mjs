#!/usr/bin/env node
/**
 * audit_sign.mjs — authenticate the two documents the executor must not be able to write for itself:
 * an auditor APPROVAL (a shortlist record with approved_by_auditor:true) and a FLATTEN INSTRUCTION.
 *
 * WHY ASYMMETRIC
 * Before this file both were plain fields (`approved_by_auditor: true`, `signed_by: "..."`,
 * `session_kind: "auditor"`) that anyone able to write state/ could type. A shared secret would not help: the
 * gate runs in the executor's process, so whatever verifies the signature would also be able to forge it.
 * Ed25519 splits the two powers. The gate holds only the PUBLIC key (config/auditor_pubkey.json, not a
 * secret, committed). The PRIVATE key lives wherever the operator signs from, never in this repo and never in
 * the executor's sandbox. The auditor agent has no Bash (validate_config.sh enforces that), so signing is an
 * operator-run step between the auditor's write and the executor's read; docs/runbook.md says so.
 *
 * WHAT IS SIGNED
 * The canonical JSON (sorted keys, no whitespace) of the document with its own signature field removed, so
 * changing any field after signing — a contract count, a price, a position id — invalidates it.
 *
 * USAGE
 *   node scripts/audit_sign.mjs keygen --private-out <path-outside-repo> --public-out config/auditor_pubkey.json
 *   node scripts/audit_sign.mjs sign approval <file.json> --key-file <private.pem>   (adds auditor_signature)
 *   node scripts/audit_sign.mjs sign flatten  <file.json> --key-file <private.pem>   (adds signature)
 *   node scripts/audit_sign.mjs --selftest
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const FIELD = { approval: 'auditor_signature', flatten: 'signature' };

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function payload(kind, doc) {
  if (!FIELD[kind]) throw new Error(`unknown document kind ${kind}`);
  const { [FIELD[kind]]: _omit, ...rest } = doc;
  // The kind is part of what is signed: an approval signature cannot be replayed as a flatten instruction.
  return Buffer.from(`drmb-audit-v1:${kind}:${canonical(rest)}`);
}

export function signDoc(kind, doc, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  return { ...doc, [FIELD[kind]]: sign(null, payload(kind, doc), key).toString('base64') };
}

/** The configured public key, or null when the operator has not set one up. Never throws on absence. */
export function loadPublicKey(root = ROOT) {
  const p = join(root, 'config/auditor_pubkey.json');
  if (!existsSync(p)) return null;
  const j = JSON.parse(readFileSync(p, 'utf8'));
  if (j.alg !== 'ed25519' || typeof j.public_key_spki_b64 !== 'string') throw new Error('config/auditor_pubkey.json must be {alg:"ed25519", public_key_spki_b64}');
  return createPublicKey({ key: Buffer.from(j.public_key_spki_b64, 'base64'), format: 'der', type: 'spki' });
}

/** @returns {string|null} null when valid, otherwise the reason. */
export function verifyDoc(kind, doc, publicKey) {
  const s = doc?.[FIELD[kind]];
  if (typeof s !== 'string' || !s) return `${FIELD[kind]} is absent`;
  try {
    return verify(null, payload(kind, doc), publicKey, Buffer.from(s, 'base64')) ? null : `${FIELD[kind]} does not verify against config/auditor_pubkey.json`;
  } catch (e) { return `${FIELD[kind]} is unreadable (${e.message})`; }
}

function cli(argv) {
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] === 'keygen') {
    const priv = flag('private-out'); const pub = flag('public-out');
    if (!priv || !pub) throw new Error('keygen needs --private-out <path outside the repo> and --public-out <config/auditor_pubkey.json>');
    if (resolve(priv).startsWith(`${ROOT}/`)) throw new Error('refusing to write a private key inside the repository');
    if (existsSync(priv) || existsSync(pub)) throw new Error('refusing to overwrite an existing key file');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 }); chmodSync(priv, 0o600);
    writeFileSync(pub, `${JSON.stringify({ alg: 'ed25519', public_key_spki_b64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }, null, 2)}\n`);
    console.log(`private key ${priv} (mode 600, keep it off this machine's shared sandbox); public key ${pub}`);
    return 0;
  }
  if (argv[0] === 'sign') {
    const kind = argv[1]; const file = argv[2]; const keyFile = flag('key-file');
    if (!FIELD[kind] || !file || !keyFile) throw new Error('usage: sign <approval|flatten> <file.json> --key-file <private.pem>');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, `${JSON.stringify(signDoc(kind, doc, readFileSync(keyFile, 'utf8')))}\n`);
    console.log(`signed ${kind} ${file}`);
    return 0;
  }
  throw new Error('usage: keygen | sign <approval|flatten> <file> --key-file <pem> | --selftest');
}

function selftest() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const doc = { decision_id: 'D-1', contracts: 3, nested: { b: 2, a: 1 } };
  let bad = 0;
  const t = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); if (!cond) bad += 1; };
  const s = signDoc('approval', doc, priv);
  t('a signed approval verifies', verifyDoc('approval', s, publicKey) === null);
  t('key order does not matter', verifyDoc('approval', { nested: { a: 1, b: 2 }, contracts: 3, decision_id: 'D-1', auditor_signature: s.auditor_signature }, publicKey) === null);
  t('changing any field invalidates it', verifyDoc('approval', { ...s, contracts: 4 }, publicKey) !== null);
  t('an unsigned document is refused', /absent/.test(verifyDoc('approval', doc, publicKey)));
  t('an approval cannot be replayed as a flatten instruction', verifyDoc('flatten', { ...s, signature: s.auditor_signature }, publicKey) !== null);
  const other = generateKeyPairSync('ed25519').publicKey;
  t('a signature from another key is refused', verifyDoc('approval', s, other) !== null);
  t('garbage is a reason, not a throw', verifyDoc('approval', { ...s, auditor_signature: '!!!' }, publicKey) !== null);
  console.log(bad ? 'audit_sign: selftest FAILED' : 'audit_sign: selftest passed');
  return bad ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    process.exitCode = argv.includes('--selftest') ? selftest() : cli(argv);
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
