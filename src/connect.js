// SSH connection layer.
// - key auth: spawns the real `ssh` binary, fully interactive
// - password auth: spawns `expect`, which auto-types the stored password
//   when the server asks for it (never typed by you again)
// - pushKey: installs your public key on a VM so you can switch to
//   passwordless key auth.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export function expandTilde(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function sshArgs(host) {
  const args = [
    '-o', 'StrictHostKeyChecking=accept-new', // remember new hosts, warn on changed keys
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=6',
    '-o', 'ConnectTimeout=10',
    '-o', 'NumberOfPasswordPrompts=1',        // fail fast on a wrong stored password
  ];
  if (host.auth === 'key' && host.identityFile) {
    args.push('-i', expandTilde(host.identityFile));
    args.push('-o', 'IdentitiesOnly=yes'); // use only this key, ignore agent keys
  }
  if (host.auth === 'key' && host.passphrase) {
    args.push('-o', 'PasswordAuthentication=no'); // never fall back to a password prompt
  }
  args.push('-p', String(host.port || 22));
  args.push(`${host.user}@${host.host}`);
  return args;
}

// Quote a string as a single Tcl word using brace quoting.
function tclWord(s) {
  return '{' + String(s).replace(/[\\{}]/g, (m) => '\\' + m) + '}';
}

// Quote a string for a POSIX remote shell command.
function shellWord(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

// Interactive connect: the user gets a live ssh session. The two interact
// patterns only ever react to what the SERVER prints: host-key confirmation
// and password/passphrase prompts (incl. PAM/2FA stays manual).
function connectTcl(args) {
  return [
    'set timeout -1',
    'set pw $env(SSHVM_PW)',
    'spawn ' + args.map(tclWord).join(' '),
    'interact {',
    '    -o',
    '    -re {(?i)continue connecting} { send "yes\\r" }',
    '    -re {(?i)passphrase for key.*: ?$} { send -- "$pw\\r" }',
    '    -re {(?i)(password|passphrase).?: ?$} { send -- "$pw\\r" }',
    '}',
    'set w ""',
    'if {[catch {wait} w]} { exit 0 }',
    'if {$w eq ""} { exit 0 }',
    'exit [lindex $w end]',
    '',
  ].join('\n');
}

// Non-interactive script (used for installing a key): wait for prompts,
// answer them, then let ssh run the remote command and finish.
function pushTcl(args, remoteCmd) {
  return [
    'set timeout 60',
    'set pw $env(SSHVM_PW)',
    'spawn ' + args.map(tclWord).join(' ') + ' ' + tclWord(remoteCmd),
    'expect {',
    '    -re {(?i)continue connecting} { send "yes\\r"; exp_continue }',
    '    -re {(?i)passphrase for key.*: ?$} { send -- "$pw\\r"; exp_continue }',
    '    -re {(?i)(password|passphrase).?: ?$} { send -- "$pw\\r"; exp_continue }',
    '    eof',
    '}',
    'set w ""',
    'if {[catch {wait} w]} { exit 1 }',
    'if {$w eq ""} { exit 1 }',
    'exit [lindex $w end]',
    '',
  ].join('\n');
}

function runExpect(tcl, extraEnv = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshvm-'));
    const f = path.join(dir, 'r.tcl');
    fs.writeFileSync(f, tcl, { mode: 0o600 });
    let settled = false;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      resolve({ code: code ?? 1, error, startedAt, endedAt: Date.now() });
    };
    let child;
    try {
      child = spawn('expect', ['-f', f], {
        stdio: 'inherit',
        env: { ...process.env, ...extraEnv },
      });
    } catch (e) {
      done(127, e);
      return;
    }
    child.on('error', (e) => done(127, e));
    child.on('close', (code) => done(code));
  });
}

export function connectSSH(host) {
  if (host.auth === 'password') {
    return runExpect(connectTcl(['ssh', ...sshArgs(host)]), { SSHVM_PW: host.password || '' });
  }
  if (host.auth === 'key' && host.passphrase) {
    // key with a stored passphrase (e.g. a protected .pem): expect auto-types it
    return runExpect(connectTcl(['ssh', ...sshArgs(host)]), { SSHVM_PW: host.passphrase });
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    const done = (code, error) => {
      if (settled) return;
      settled = true;
      resolve({ code: code ?? 1, error, startedAt, endedAt: Date.now() });
    };
    let child;
    try {
      child = spawn('ssh', sshArgs(host), { stdio: 'inherit' });
    } catch (e) {
      done(127, e);
      return;
    }
    child.on('error', (e) => done(127, e));
    child.on('close', (code) => done(code));
  });
}

export function pubkeyCandidates() {
  const dir = path.join(os.homedir(), '.ssh');
  return ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']
    .map((f) => path.join(dir, f))
    .filter((p) => {
      try { return fs.statSync(p).isFile(); } catch { return false; }
    });
}

export function generateKey() {
  try {
    const sshDir = path.join(os.homedir(), '.ssh');
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
    const file = path.join(sshDir, 'id_ed25519');
    if (fs.existsSync(file)) return null; // never overwrite an existing key
    const res = spawnSync('ssh-keygen', [
      '-t', 'ed25519', '-N', '', '-f', file,
      '-C', `${os.userInfo().username}@${os.hostname()}`,
    ], { stdio: 'inherit' });
    return res.status === 0 ? file + '.pub' : null;
  } catch {
    return null;
  }
}

// Install a public key on the remote host, idempotently (grep guards dupes).
export function pushKey(host, pubkeyPath) {
  const startedAt = Date.now();
  let key;
  try {
    key = fs.readFileSync(pubkeyPath, 'utf8').trim();
  } catch (e) {
    return Promise.resolve({ code: 1, error: e, startedAt, endedAt: Date.now() });
  }
  if (!key) {
    return Promise.resolve({ code: 1, error: new Error('empty public key'), startedAt, endedAt: Date.now() });
  }
  const remoteCmd =
    'umask 077; mkdir -p ~/.ssh; touch ~/.ssh/authorized_keys; ' +
    `grep -qF ${shellWord(key)} ~/.ssh/authorized_keys 2>/dev/null || ` +
    `printf '%s\\n' ${shellWord(key)} >> ~/.ssh/authorized_keys`;
  return runExpect(pushTcl(['ssh', ...sshArgs(host)], remoteCmd), { SSHVM_PW: host.password || '' });
}
