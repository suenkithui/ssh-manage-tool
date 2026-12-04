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
  return { version: 1, hosts: [], history: [] };
}

export function newId() {
  return crypto.randomBytes(8).toString('hex');
}
