#!/usr/bin/env node
import process from 'node:process';

const HELP = `sshvm — SSH & VM manager for your terminal

Usage:
  sshvm            start the manager (list of VMs, connect with Enter)
  sshvm --help     this help
  sshvm --version  version

Everything is stored encrypted (AES-256-GCM + scrypt) in ~/.sshvm/vault.json
and unlocked with one master password when you start the app. Imported key
files are copied into ~/.sshvm/keys — saved VMs use the copies, so the
original files can be moved or deleted.

Keys inside the app:
  ↑/↓  select VM               Enter  connect now
  n  add VM                    e      edit VM
  d  delete VM                 k      key manager (import / edit / delete)
  h  connection history        /      filter / search
  m  change master password    q      quit

Environment:
  SSHVM_HOME   vault directory (default: ~/.sshvm)

Requirements: OpenSSH (ssh) and expect — both are preinstalled on macOS.
`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h') || argv.includes('help')) {
  process.stdout.write(HELP);
  process.exit(0);
}
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('sshvm 1.0.0\n');
  process.exit(0);
}

const { run } = await import('../src/app.js');
run().catch((err) => {
  console.error('sshvm:', err && err.stack ? err.stack : err);
  process.exit(1);
});
