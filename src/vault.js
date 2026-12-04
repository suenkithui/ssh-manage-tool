// Encrypted vault: hosts + connection history in a single file,
// AES-256-GCM with an scrypt-derived key from the master password.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import process from 'node:process';

export function dir() {
  return process.env.SSHVM_HOME
    ? path.resolve(process.env.SSHVM_HOME)
    : path.join(os.homedir(), '.sshvm');
}

export function file() { return path.join(dir(), 'vault.json'); }
export function bakPath() { return path.join(dir(), 'vault.json.bak'); }
export function keysDirPath() { return path.join(dir(), 'keys'); }

// The keys directory, created on demand (~/.sshvm/keys, mode 700).
export function keysDir() {
  const d = keysDirPath();
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch { /* best effort */ }
  return d;
}

export function exists() {
  try { fs.accessSync(file()); return true; } catch { return false; }
}

const KDF = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

function derive(masterPw, salt) {
  return crypto.scryptSync(String(masterPw), salt, 32, KDF);
}

export function encrypt(data, masterPw) {
  const salt = crypto.randomBytes(16);
  const key = derive(masterPw, salt);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(data), 'utf8')),
    cipher.final(),
  ]);
  return {
    app: 'sshvm',
    v: 1,
    kdf: 'scrypt:N=32768,r=8,p=1',
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ct: ct.toString('hex'),
  };
}

// Throws on a wrong password (GCM auth tag) or a corrupt file.
export function decrypt(blob, masterPw) {
  const key = derive(masterPw, Buffer.from(blob.salt, 'hex'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(blob.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'hex'));
  const pt = Buffer.concat([
    decipher.update(Buffer.from(blob.ct, 'hex')),
    decipher.final(),
  ]);
  return JSON.parse(pt.toString('utf8'));
}

export function loadBlob() {
  const blob = JSON.parse(fs.readFileSync(file(), 'utf8'));
  if (blob.app !== 'sshvm' || !blob.ct) throw new Error('not a sshvm vault');
  return blob;
}

export function save(data, masterPw) {
  fs.mkdirSync(dir(), { recursive: true });
  try { fs.chmodSync(dir(), 0o700); } catch { /* best effort */ }
  const blob = encrypt(data, masterPw);
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(blob) + '\n', { mode: 0o600 });
  try { fs.copyFileSync(file(), bakPath()); } catch { /* first save */ }
  fs.renameSync(tmp, file());
}

export function emptyData() {
  return { version: 1, hosts: [], keys: [], history: [] };
}

export function newId() {
  return crypto.randomBytes(8).toString('hex');
}

// A free file name inside the keys directory for a copy of srcPath
// (never overwrites an existing file).
function uniqueKeyFile(srcPath) {
  const base = path.basename(String(srcPath));
  const safe = base.replace(/[^A-Za-z0-9._-]+/g, '_') || 'key';
  const kd = keysDir();
  let dest = path.join(kd, safe);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(kd, `${i}-${safe}`);
  return dest;
}

// Suggest a short, unique display name for a key based on its file name
// ("aws.pem" → "aws", "id_rsa" → "id_rsa", collisions get "-2", "-3", …).
export function suggestKeyName(existing, srcPath) {
  let base = path.basename(String(srcPath)).replace(/\.(pub|pem|key)$/i, '');
  if (!base) base = 'key';
  let name = base;
  for (let i = 2; existing.some((k) => k.name === name); i++) name = `${base}-${i}`;
  return name;
}

// Copy a private key file into ~/.sshvm/keys (mode 600) and return a new key
// record. From then on VMs connect with this copy, so the original file can
// be moved or deleted without breaking anything. Throws Error with a
// user-readable message on failure.
export function importKeyFile(src, opts = {}) {
  let st;
  try {
    st = fs.statSync(src);
  } catch {
    throw new Error(`Key file not found: ${src}`);
  }
  if (!st.isFile()) throw new Error(`Not a regular file: ${src}`);
  const dest = uniqueKeyFile(src);
  try {
    fs.copyFileSync(src, dest);
  } catch (e) {
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    throw new Error(`Cannot copy key: ${e.message}`);
  }
  try { fs.chmodSync(dest, 0o600); } catch { /* best effort */ }
  return {
    id: newId(),
    name: opts.name || path.basename(String(src)),
    origin: src,        // where it was imported from (display only)
    file: dest,        // sshvm's private copy — what ssh -i actually uses
    passphrase: opts.passphrase || '',
    createdAt: Date.now(),
  };
}
