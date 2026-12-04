// sshvm application: state machine + all views.
import process from 'node:process';
import fs from 'node:fs';
import { Screen, Keys, C, pad, trunc, vwidth, clip } from './tui.js';
import * as vault from './vault.js';
import { connectSSH, expandTilde } from './connect.js';

const BULLET = '•';
const DIV = (w) => C.gray + '─'.repeat(w) + C.reset;

function fmtAgo(ts) {
  if (!ts) return 'never';
  const d = Date.now() - ts;
  if (d < 60e3) return 'just now';
  if (d < 3600e3) return `${Math.floor(d / 60e3)}m ago`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)}h ago`;
  if (d < 7 * 86400e3) return `${Math.floor(d / 86400e3)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function fmtWhen(ts) {
  const d = new Date(ts);
  const date = d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${date} ${time}`;
}

function wrapText(text, width) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const wd of words) {
    const cand = cur ? cur + ' ' + wd : wd;
    if (vwidth(cand) > width && cur) {
      lines.push(cur);
      cur = wd;
    } else {
      cur = cand;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export class App {
  constructor() {
    this.screen = new Screen();
    this.keys = new Keys();
    this.onKeyBound = (k) => this.onKey(k);

    this.masterPw = null;
    this.data = null;          // { hosts: [], history: [] }

    this.view = 'pw';          // pw | list | form | keys | keyform | history | confirm
    this.pw = null;            // master-password prompt state
    this.sel = 0;
    this.filter = '';
    this.filterMode = false;
    this.form = null;
    this.keyform = null;       // add / edit key form state
    this.confirmState = null;
    this.histSel = 0;
    this.keySel = 0;           // selected row in the key manager
    this.msg = null;           // { text, color }
    this.suspended = false;
    this.connecting = false;
  }

  async run() {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write('sshvm needs an interactive terminal (TTY).\n');
      process.exitCode = 1;
      return;
    }
    process.on('SIGWINCH', () => this.draw());
    process.on('SIGINT', () => this.exitNow(130));
    process.on('SIGTERM', () => this.exitNow(143));
    process.on('exit', () => {
      try { this.keys.stop(); } catch { /* ignore */ }
      try { this.keys.restore(); } catch { /* ignore */ }
      try { this.screen.leave(); } catch { /* ignore */ }
    });

    if (vault.exists()) this.setViewPw('unlock');
    else this.setViewPw('create', { firstRun: true });

    this.screen.enter();
    this.keys.start(this.onKeyBound);
    this.draw();
  }

  // ---------- small helpers -------------------------------------------------

  setMsg(text, color = C.green) {
    this.msg = { text, color };
  }

  exitNow(code, text) {
    try { this.keys.stop(); } catch { /* ignore */ }
    try { this.keys.restore(); } catch { /* ignore */ }
    try { this.screen.leave(); } catch { /* ignore */ }
    if (text) process.stdout.write(text + '\r\n');
    process.exit(code);
  }

  suspendTui() {
    this.suspended = true;
    this.keys.stop();      // stop reading stdin; ssh takes over the tty
    this.keys.restore();   // hand the tty back in canonical+echo mode (like the shell
                           // would before running ssh) so expect/ssh save & restore
                           // a sane state — and the user's terminal survives crashes
    this.screen.suspend(); // give the cursor back
  }

  resumeTui() {
    this.keys.start(this.onKeyBound);
    this.screen.resume();
    this.suspended = false;
  }

  setViewPw(mode, opts = {}) {
    this.view = 'pw';
    this.pw = {
      mode,                       // unlock | create | confirm
      input: '',
      candidate: null,
      error: null,
      firstRun: !!opts.firstRun,
      chpw: !!opts.chpw,
      tries: 0,
    };
  }

  confirmAsk(text, onYes, opts = {}) {
    this.view = 'confirm';
    this.confirmState = { text, onYes, back: opts.back || 'list' };
    this.draw();
  }

  sortHosts() {
    this.data.hosts.sort((a, b) => {
      const A = a.lastConnectedAt || 0;
      const B = b.lastConnectedAt || 0;
      if (A !== B) return B - A; // most recently used first, never-used last
      return String(a.alias).localeCompare(String(b.alias));
    });
  }

  visibleHosts() {
    this.sortHosts();
    const q = this.filter.toLowerCase();
    if (!q) return this.data.hosts;
    return this.data.hosts.filter((h) => {
      const hay = `${h.alias} ${h.host} ${h.user} ${(h.tags || []).join(' ')} ${h.notes || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  // ---------- keyboard dispatch --------------------------------------------

  onKey(k) {
    if (k.name === 'ctrl-c') { this.exitNow(0); return; }
    if (this.msg) this.msg = null;
    switch (this.view) {
      case 'pw': this.onPwKey(k); break;
      case 'list': this.onListKey(k); break;
      case 'form': this.onFormKey(k); break;
      case 'keys': this.onKeysKey(k); break;
      case 'keyform': this.onKeyFormKey(k); break;
      case 'history': this.onHistoryKey(k); break;
      case 'confirm': this.onConfirmKey(k); break;
      default: this.draw();
    }
  }

  // ---------- master password view -----------------------------------------

  onPwKey(k) {
    const p = this.pw;
    if (k.name === 'escape') {
      if (p.mode === 'unlock' || !this.data) this.exitNow(0);
      else { this.view = 'list'; this.pw = null; this.draw(); }
      return;
    }
    if (k.name === 'enter') { this.pwSubmit(); return; }
    if (k.name === 'backspace') { p.input = p.input.slice(0, -1); this.draw(); return; }
    if (k.name === 'ctrl-u') { p.input = ''; this.draw(); return; }
    if (k.ch) { p.input += k.ch; this.draw(); return; }
    this.draw();
  }

  pwSubmit() {
    const p = this.pw;
    if (p.mode === 'create') {
      if (!p.input) { p.error = 'Password cannot be empty.'; this.draw(); return; }
      p.candidate = p.input;
      p.input = '';
      p.mode = 'confirm';
      p.error = null;
      this.draw();
      return;
    }
    if (p.mode === 'confirm') {
      if (p.input !== p.candidate) {
        p.error = "Passwords don't match — try again.";
        p.mode = 'create';
        p.input = '';
        this.draw();
        return;
      }
      if (p.firstRun) {
        this.masterPw = p.candidate;
        this.data = vault.emptyData();
        try { vault.save(this.data, this.masterPw); } catch (e) {
          this.exitNow(1, `Cannot write vault: ${e.message}`);
          return;
        }
        this.setMsg(`Vault created at ${vault.file()}`, C.green);
      } else if (p.chpw) {
        this.masterPw = p.candidate;
        try { vault.save(this.data, this.masterPw); } catch (e) {
          this.exitNow(1, `Cannot write vault: ${e.message}`);
          return;
        }
        this.setMsg('Master password changed.', C.green);
      }
      this.view = 'list';
      this.pw = null;
      this.sel = 0;
      this.draw();
      return;
    }
    // unlock
    let blob;
    try {
      blob = vault.loadBlob();
    } catch (e) {
      this.exitNow(1, `Vault file at ${vault.file()} is unreadable. Restore ${vault.bakPath()} or delete it to start over. (${e.message})`);
      return;
    }
    try {
      this.data = vault.decrypt(blob, p.input);
      this.masterPw = p.input;
      this.migrateKeys(); // copy legacy raw key paths into ~/.sshvm/keys
      this.view = 'list';
      this.pw = null;
      this.sel = 0;
    } catch {
      p.tries += 1;
      const left = 3 - p.tries;
      if (left <= 0) {
        this.exitNow(1, `Too many failed attempts. If the password is lost, remove ${vault.file()} to start over.`);
        return;
      }
      p.error = `Wrong master password — ${left} ${left === 1 ? 'try' : 'tries'} left.`;
      p.input = '';
    }
    this.draw();
  }

  // ---------- VM list view --------------------------------------------------

  onListKey(k) {
    if (this.filterMode) {
      if (k.name === 'escape') { this.filter = ''; this.filterMode = false; this.sel = 0; this.draw(); return; }
      if (k.name === 'backspace') { this.filter = this.filter.slice(0, -1); this.sel = 0; this.draw(); return; }
      if (k.name === 'enter') { this.filterMode = false; this.draw(); return; }
      if (k.ch) { this.filter += k.ch; this.sel = 0; this.draw(); return; }
      this.draw();
      return;
    }

    const hosts = this.visibleHosts();
    if (k.name === 'up') { this.sel = Math.max(0, this.sel - 1); this.draw(); return; }
    if (k.name === 'down') { this.sel = Math.min(Math.max(0, hosts.length - 1), this.sel + 1); this.draw(); return; }
    if (k.name === 'enter') {
      if (hosts.length) this.connect(hosts[this.sel]);
      else this.draw();
      return;
    }
    if (k.name === 'escape') {
      if (this.filter) { this.filter = ''; this.sel = 0; }
      this.draw();
      return;
    }

    const ch = k.ch ? k.ch.toLowerCase() : null;
    if (ch === 'q') { this.exitNow(0); return; }
    if (ch === 'n') { this.openForm('add'); this.draw(); return; }
    if (ch === 'e') {
      if (hosts.length) { this.openForm('edit', hosts[this.sel]); this.draw(); }
      else this.draw();
      return;
    }
    if (ch === 'd' || k.name === 'delete') {
      if (hosts.length) this.confirmDelete(hosts[this.sel]);
      else this.draw();
      return;
    }
    if (ch === 'k') { this.view = 'keys'; this.keySel = 0; this.draw(); return; }
    if (ch === 'h') { this.view = 'history'; this.histSel = 0; this.draw(); return; }
    if (ch === '/') { this.filterMode = true; this.draw(); return; }
    if (ch === 'm') { this.setViewPw('create', { chpw: true }); this.draw(); return; }
    this.draw();
  }

  // ---------- form view (add / edit VM) ------------------------------------

  openForm(mode, host) {
    const src = mode === 'edit' ? host : {};
    const managed = this.data.keys || [];
    // Key picker preselection: the VM's key if it still exists, otherwise the
    // first managed key (add mode) / a typed path (legacy edit mode).
    let keySel = managed.length ? managed[0].id : 'default';
    if (mode === 'edit' && src.auth === 'key') {
      if (src.keyId && managed.some((k) => k.id === src.keyId)) keySel = src.keyId;
      else if (src.identityFile) keySel = 'new';
    }
    this.form = {
      mode,
      editingId: mode === 'edit' ? host.id : null,
      focus: 0,
      error: null,
      v: {
        alias: src.alias || '',
        host: src.host || '',
        port: src.port != null ? String(src.port) : '', // empty = default 22
        user: src.user || '',                            // empty = must type
        auth: src.auth || 'password',
        password: src.password || '',          // prefilled so bullets show real length
        passphrase: src.passphrase || '',       // for key auth (.pem passphrase etc.)
        identityFile: src.identityFile || '',
        keySel,                                 // managed key id | 'new' | 'default'
        tags: (src.tags || []).join(', '),
        notes: src.notes || '',
      },
    };
    this.view = 'form';
  }

  formFields() {
    const f = this.form;
    const fields = [
      { key: 'alias', label: 'Alias', type: 'text', max: 24, hint: 'short name, e.g. web-1' },
      { key: 'host', label: 'Host', type: 'text', max: 63, hint: 'IP or domain' },
      { key: 'port', label: 'Port', type: 'digits', max: 5, hint: 'default 22' },
      { key: 'user', label: 'User', type: 'text', max: 32, hint: 'login user, e.g. root' },
      { key: 'auth', label: 'Auth', type: 'toggle', options: ['password', 'key'] },
    ];
    if (f.v.auth === 'password') {
      fields.push({ key: 'password', label: 'Password', type: 'secret', max: 128 });
    }
    if (f.v.auth === 'key') {
      fields.push({ key: 'keySel', label: 'Key', type: 'keypick' });
      if (f.v.keySel === 'new') {
        fields.push({ key: 'identityFile', label: 'Key file', type: 'text', max: 120, hint: 'e.g. ~/Downloads/aws.pem' });
        fields.push({ key: 'passphrase', label: 'Passphrase', type: 'secret', max: 128, hint: 'blank if none' });
      } else if (f.v.keySel === 'default') {
        fields.push({ key: 'passphrase', label: 'Passphrase', type: 'secret', max: 128, hint: 'for ~/.ssh default keys' });
      }
    }
    fields.push({ key: 'tags', label: 'Tags', type: 'text', max: 60, hint: 'comma separated' });
    fields.push({ key: 'notes', label: 'Notes', type: 'text', max: 96 });
    return fields;
  }

  onFormKey(k) {
    const f = this.form;
    const fields = this.formFields();
    const n = fields.length;
    const total = n + 2; // + Save + Cancel buttons

    if (k.name === 'escape') { this.view = 'list'; this.form = null; this.draw(); return; }
    if (k.name === 'up') { f.focus = (f.focus - 1 + total) % total; f.error = null; this.draw(); return; }
    if (k.name === 'down' || k.name === 'tab') { f.focus = (f.focus + 1) % total; f.error = null; this.draw(); return; }

    if (k.name === 'enter') {
      if (f.focus === n) { this.formSave(); return; }
      if (f.focus === n + 1) { this.view = 'list'; this.form = null; this.draw(); return; }
      const fld = fields[f.focus];
      if (fld.type === 'toggle') {
        f.v.auth = f.v.auth === 'password' ? 'key' : 'password';
        f.focus = Math.min(f.focus, this.formFields().length - 1);
        this.draw();
        return;
      }
      if (fld.type === 'keypick') {
        f.v.keySel = this.nextKeyOption(f.v.keySel);
        f.focus = Math.min(f.focus, this.formFields().length - 1);
        this.draw();
        return;
      }
      f.focus = (f.focus + 1) % total;
      this.draw();
      return;
    }

    if (k.name === 'backspace' || k.name === 'delete') {
      const fld = fields[f.focus];
      if (fld && f.focus < n) {
        const cur = String(f.v[fld.key] ?? '');
        f.v[fld.key] = k.name === 'delete' ? '' : cur.slice(0, -1);
      }
      this.draw();
      return;
    }

    if (k.name === 'ctrl-u') {
      const fld = fields[f.focus];
      if (fld && f.focus < n) f.v[fld.key] = '';
      this.draw();
      return;
    }

    if (k.ch) {
      const fld = fields[f.focus];
      if (fld && f.focus < n) {
        if (fld.type === 'digits' && !/[0-9]/.test(k.ch)) { this.draw(); return; }
        const cur = String(f.v[fld.key] ?? '');
        if (cur.length < (fld.max ?? 100)) {
          f.v[fld.key] = cur + k.ch;
        }
      }
      this.draw();
      return;
    }
    this.draw();
  }

  formErr(text) {
    this.form.error = text;
    this.draw();
  }

  formSave() {
    const f = this.form;
    const v = f.v;
    const alias = v.alias.trim();
    const hostAddr = v.host.trim();
    const user = v.user.trim();
    const port = parseInt(v.port, 10) || 22;

    if (!alias) return this.formErr('Alias is required.');
    if (!hostAddr) return this.formErr('Host (IP or domain) is required.');
    if (/\s/.test(hostAddr)) return this.formErr('Host cannot contain spaces.');
    if (!user) return this.formErr('User is required.');
    if (!(port >= 1 && port <= 65535)) return this.formErr('Port must be a number between 1 and 65535.');
    if (v.auth === 'password' && !v.password) {
      return this.formErr('Password is required for password auth (or switch Auth to key).');
    }
    if (!Array.isArray(this.data.keys)) this.data.keys = [];

    // Resolve which key this VM will use. 'new' imports (copies) the given
    // file into ~/.sshvm/keys; a managed key is reused as-is — either way the
    // VM ends up pointing at sshvm's private copy, never the original path.
    let keyRec = null;
    let importedKey = null;
    if (v.auth === 'key' && v.keySel === 'new') {
      const raw = v.identityFile.trim();
      if (!raw) return this.formErr('Key file is required — or pick a managed key (Enter cycles).');
      const r = this.resolvePrivateKey(raw);
      if (r.error) return this.formErr(r.error);
      keyRec = this.findKeyByOrigin(r.path);
      if (keyRec && v.passphrase) {
        keyRec.passphrase = v.passphrase;
        for (const h of this.data.hosts) {
          if (h.keyId === keyRec.id) h.passphrase = keyRec.passphrase;
        }
      }
      if (!keyRec) {
        try {
          keyRec = vault.importKeyFile(r.path, {
            name: vault.suggestKeyName(this.data.keys, r.path),
            passphrase: v.passphrase,
          });
        } catch (e) {
          return this.formErr(e.message);
        }
        this.data.keys.push(keyRec);
        importedKey = keyRec;
      }
    } else if (v.auth === 'key' && v.keySel !== 'default') {
      keyRec = this.data.keys.find((k) => k.id === v.keySel);
      if (!keyRec) return this.formErr('That key no longer exists — press Enter on the Key field to pick another.');
    }
    const dup = this.data.hosts.find((h) => h.alias === alias && h.id !== f.editingId);
    if (dup) return this.formErr(`Alias "${alias}" already exists — pick another.`);

    let rec;
    if (f.mode === 'edit') {
      rec = this.data.hosts.find((h) => h.id === f.editingId);
      if (!rec) { this.view = 'list'; this.form = null; this.draw(); return; }
    } else {
      rec = { id: vault.newId(), createdAt: Date.now(), lastConnectedAt: null, connectCount: 0 };
      this.data.hosts.push(rec);
    }

    rec.alias = alias;
    rec.host = hostAddr;
    rec.port = port;
    rec.user = user;
    rec.auth = v.auth;
    rec.password = v.auth === 'password' ? v.password : '';
    if (v.auth === 'key') {
      if (keyRec) {
        // always point at sshvm's private copy — the original path may disappear
        rec.keyId = keyRec.id;
        rec.identityFile = keyRec.file;
        rec.passphrase = keyRec.passphrase || '';
      } else {
        rec.keyId = null;              // default ~/.ssh keys
        rec.identityFile = '';
        rec.passphrase = v.passphrase;
      }
    } else {
      rec.keyId = null;
      rec.identityFile = '';
      rec.passphrase = '';
    }
    rec.tags = v.tags.split(',').map((s) => s.trim()).filter(Boolean);
    rec.notes = v.notes.trim();

    try {
      vault.save(this.data, this.masterPw);
    } catch (e) {
      if (f.mode === 'add') this.data.hosts = this.data.hosts.filter((h) => h !== rec);
      if (importedKey) {
        this.data.keys = this.data.keys.filter((k) => k !== importedKey);
        try { fs.rmSync(importedKey.file, { force: true }); } catch { /* ignore */ }
      }
      return this.formErr(`Cannot write vault: ${e.message}`);
    }

    this.sortHosts();
    this.view = 'list';
    this.form = null;
    const vis = this.visibleHosts();
    const idx = vis.findIndex((h) => h.id === rec.id);
    this.sel = idx >= 0 ? idx : Math.min(this.sel, Math.max(0, vis.length - 1));
    const base = f.mode === 'add' ? `Added "${alias}". Press Enter to connect.` : `Saved "${alias}".`;
    this.setMsg(importedKey ? `${base} Key copied into ${vault.keysDirPath()}.` : base);
    this.draw();
  }

  // ---------- delete / confirm ----------------------------------------------

  confirmDelete(host) {
    this.confirmAsk(
      `Delete "${host.alias}" (${host.user}@${host.host})? This only removes the saved record — the server is untouched.`,
      () => {
        this.data.hosts = this.data.hosts.filter((h) => h.id !== host.id);
        try { vault.save(this.data, this.masterPw); } catch { /* ignore */ }
        this.sel = Math.min(this.sel, Math.max(0, this.visibleHosts().length - 1));
        this.setMsg(`Deleted "${host.alias}".`, C.yellow);
      }
    );
  }

  onConfirmKey(k) {
    const cs = this.confirmState;
    const fn = cs && cs.onYes;
    const ch = k.ch ? k.ch.toLowerCase() : null;
    this.confirmState = null;
    this.view = (cs && cs.back) || 'list';
    if (ch === 'y' && fn) {
      const r = fn();
      if (r && typeof r.then === 'function') {
        r.then(() => this.draw()).catch(() => this.draw());
      } else {
        this.draw();
      }
      return;
    }
    this.draw();
  }

  // ---------- history view --------------------------------------------------

  onHistoryKey(k) {
    const hist = this.data.history;
    const ch = k.ch ? k.ch.toLowerCase() : null;
    if (k.name === 'escape' || ch === 'q' || ch === 'h') { this.view = 'list'; this.draw(); return; }
    if (k.name === 'up') { this.histSel = Math.max(0, this.histSel - 1); this.draw(); return; }
    if (k.name === 'down') { this.histSel = Math.min(Math.max(0, hist.length - 1), this.histSel + 1); this.draw(); return; }
    if (ch === 'c') {
      this.confirmAsk('Clear the whole connection history?', () => {
        this.data.history = [];
        try { vault.save(this.data, this.masterPw); } catch { /* ignore */ }
        this.histSel = 0;
        this.setMsg('History cleared.', C.yellow);
      });
      return;
    }
    this.draw();
  }

  // ---------- connect --------------------------------------------------------

  async connect(host) {
    if (this.connecting) return;
    // Key auth: always use sshvm's copy of the key, so a moved/deleted
    // original file can never break a saved VM.
    if (host.auth === 'key' && host.keyId) {
      const k = (this.data.keys || []).find((x) => x.id === host.keyId);
      if (k) {
        host.identityFile = k.file;
        host.passphrase = k.passphrase || '';
      }
    }
    this.connecting = true;
    this.suspendTui();
    process.stdout.write(
      `\r\n${C.cyan}${C.bold}→ ${host.alias}${C.reset}${C.gray}  (${host.user}@${host.host}:${host.port}, ${host.auth === 'key' ? 'key' : 'password'} auth)${C.reset}\r\n\r\n`
    );
    host.lastConnectedAt = Date.now();
    host.connectCount = (host.connectCount || 0) + 1;

    let r;
    try {
      r = await connectSSH(host);
    } catch (e) {
      r = { code: 1, error: e, startedAt: Date.now(), endedAt: Date.now() };
    }

    this.data.history.unshift({
      hostId: host.id,
      alias: host.alias,
      endpoint: `${host.user}@${host.host}`,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      exitCode: r.code,
    });
    if (this.data.history.length > 500) this.data.history.length = 500;
    try { vault.save(this.data, this.masterPw); } catch { /* ignore */ }

    this.resumeTui();
    this.sortHosts();
    const vis = this.visibleHosts();
    const idx = vis.findIndex((h) => h.id === host.id);
    if (idx >= 0) this.sel = idx;

    const dur = fmtDur((r.endedAt || 0) - (r.startedAt || 0));
    if (r.code === 0) {
      this.setMsg(`Session with ${host.alias} ended after ${dur}.`, C.green);
    } else if (r.error) {
      const hint = host.auth === 'password'
        ? 'is "expect" installed? (brew install expect)'
        : 'is "ssh" in your PATH?';
      this.setMsg(`Could not start the connection: ${r.error.message} — ${hint}`, C.red);
    } else {
      this.setMsg(`Connection to ${host.alias} ended with code ${r.code} after ${dur}.`, C.red);
    }
    this.connecting = false;
    this.draw();
  }

  // ---------- key manager ----------------------------------------------------

  // Expand a typed path; if it points at a .pub file, use the private key
  // next to it (ssh -i needs the private one).
  resolvePrivateKey(raw) {
    const p = expandTilde(String(raw).trim());
    if (p.toLowerCase().endsWith('.pub')) {
      const priv = p.slice(0, -4);
      let st = null;
      try { st = fs.statSync(priv); } catch { st = null; }
      if (!st || !st.isFile()) {
        return { error: `"${raw}" is a public key — point at the private key file instead.` };
      }
      return { path: priv };
    }
    return { path: p };
  }

  findKeyByOrigin(expandedPath) {
    return (this.data.keys || []).find((k) => k.origin === expandedPath);
  }

  // Options for the VM form's Key field: managed keys + type-a-new-path +
  // default ~/.ssh keys.
  keyOptions() {
    const opts = (this.data.keys || []).map((k) => ({ id: k.id, label: k.name }));
    opts.push({ id: 'new', label: 'new: from file path' });
    opts.push({ id: 'default', label: 'default ~/.ssh keys' });
    return opts;
  }

  keyOptionLabel(id) {
    const o = this.keyOptions().find((x) => x.id === id);
    return o ? o.label : '?';
  }

  nextKeyOption(id) {
    const opts = this.keyOptions();
    const i = opts.findIndex((x) => x.id === id);
    return opts[(i + 1 + opts.length) % opts.length].id;
  }

  onKeysKey(k) {
    const keys = this.data.keys || [];
    const ch = k.ch ? k.ch.toLowerCase() : null;
    if (k.name === 'escape' || ch === 'q' || ch === 'k') { this.view = 'list'; this.draw(); return; }
    if (k.name === 'up') { this.keySel = Math.max(0, this.keySel - 1); this.draw(); return; }
    if (k.name === 'down') { this.keySel = Math.min(Math.max(0, keys.length - 1), this.keySel + 1); this.draw(); return; }
    if (ch === 'n') { this.openKeyForm('add'); this.draw(); return; }
    if (ch === 'e') {
      if (keys.length) this.openKeyForm('edit', keys[this.keySel]);
      this.draw();
      return;
    }
    if (ch === 'd' || k.name === 'delete') {
      if (keys.length) this.confirmDeleteKey(keys[this.keySel]);
      else this.draw();
      return;
    }
    this.draw();
  }

  openKeyForm(mode, key) {
    this.keyform = {
      mode,
      editingId: mode === 'edit' ? key.id : null,
      file: mode === 'edit' ? key.file : '',
      origin: mode === 'edit' ? (key.origin || '') : '',
      focus: 0,
      error: null,
      v: {
        name: key ? key.name : '',
        identityFile: '',
        passphrase: key ? (key.passphrase || '') : '',
      },
    };
    this.view = 'keyform';
  }

  keyFormFields() {
    const fields = [
      { key: 'name', label: 'Name', type: 'text', max: 24, hint: 'short name, e.g. aws-prod' },
    ];
    if (this.keyform.mode === 'add') {
      fields.push({ key: 'identityFile', label: 'Key file', type: 'text', max: 120, hint: 'path to private key, e.g. ~/Downloads/aws.pem' });
    }
    fields.push({ key: 'passphrase', label: 'Passphrase', type: 'secret', max: 128, hint: 'blank if none' });
    return fields;
  }

  onKeyFormKey(k) {
    const f = this.keyform;
    const fields = this.keyFormFields();
    const n = fields.length;
    const total = n + 2; // + Save + Cancel buttons

    if (k.name === 'escape') { this.view = 'keys'; this.keyform = null; this.draw(); return; }
    if (k.name === 'up') { f.focus = (f.focus - 1 + total) % total; f.error = null; this.draw(); return; }
    if (k.name === 'down' || k.name === 'tab') { f.focus = (f.focus + 1) % total; f.error = null; this.draw(); return; }
    if (k.name === 'enter') {
      if (f.focus === n) { this.keySave(); return; }
      if (f.focus === n + 1) { this.view = 'keys'; this.keyform = null; this.draw(); return; }
      f.focus = (f.focus + 1) % total;
      this.draw();
      return;
    }
    if (k.name === 'backspace' || k.name === 'delete') {
      const fld = fields[f.focus];
      if (fld && f.focus < n) {
        const cur = String(f.v[fld.key] ?? '');
        f.v[fld.key] = k.name === 'delete' ? '' : cur.slice(0, -1);
      }
      this.draw();
      return;
    }
    if (k.name === 'ctrl-u') {
      const fld = fields[f.focus];
      if (fld && f.focus < n) f.v[fld.key] = '';
      this.draw();
      return;
    }
    if (k.ch) {
      const fld = fields[f.focus];
      if (fld && f.focus < n) {
        const cur = String(f.v[fld.key] ?? '');
        if (cur.length < (fld.max ?? 100)) f.v[fld.key] = cur + k.ch;
      }
      this.draw();
      return;
    }
    this.draw();
  }

  keyFormErr(text) {
    this.keyform.error = text;
    this.draw();
  }

  keySave() {
    const f = this.keyform;
    const v = f.v;
    const mode = f.mode;
    const name = v.name.trim();
    if (!name) return this.keyFormErr('Name is required.');
    if (!Array.isArray(this.data.keys)) this.data.keys = [];
    const dupName = this.data.keys.some((k) => k.name === name && k.id !== f.editingId);
    if (dupName) return this.keyFormErr(`Key name "${name}" already exists — pick another.`);

    if (mode === 'edit') {
      const rec = this.data.keys.find((k) => k.id === f.editingId);
      if (!rec) { this.view = 'keys'; this.keyform = null; this.draw(); return; }
      rec.name = name;
      rec.passphrase = v.passphrase;
      for (const h of this.data.hosts) {
        if (h.keyId === rec.id) h.passphrase = rec.passphrase; // keep VM copies in sync
      }
      try { vault.save(this.data, this.masterPw); } catch (e) {
        return this.keyFormErr(`Cannot write vault: ${e.message}`);
      }
      this.afterKeySave(mode, rec);
      return;
    }

    // add: copy the file into ~/.sshvm/keys
    const raw = v.identityFile.trim();
    if (!raw) return this.keyFormErr('Key file is required.');
    const r = this.resolvePrivateKey(raw);
    if (r.error) return this.keyFormErr(r.error);
    const existing = this.findKeyByOrigin(r.path);
    if (existing) return this.keyFormErr(`Already imported as "${existing.name}" — edit that key instead.`);
    let rec;
    try {
      rec = vault.importKeyFile(r.path, { name, passphrase: v.passphrase });
    } catch (e) {
      return this.keyFormErr(e.message);
    }
    this.data.keys.push(rec);
    try { vault.save(this.data, this.masterPw); } catch (e) {
      this.data.keys = this.data.keys.filter((k) => k !== rec);
      try { fs.rmSync(rec.file, { force: true }); } catch { /* ignore */ }
      return this.keyFormErr(`Cannot write vault: ${e.message}`);
    }
    this.afterKeySave(mode, rec);
  }

  afterKeySave(mode, rec) {
    this.view = 'keys';
    this.keyform = null;
    const idx = (this.data.keys || []).findIndex((k) => k.id === rec.id);
    this.keySel = idx >= 0 ? idx : 0;
    this.setMsg(mode === 'add'
      ? `Imported "${rec.name}" — VMs use the copy in ${vault.keysDirPath()}, so the original can be moved or deleted.`
      : `Saved key "${rec.name}".`);
    this.draw();
  }

  confirmDeleteKey(key) {
    const users = this.data.hosts.filter((h) => h.keyId === key.id);
    if (users.length) {
      this.setMsg(`"${key.name}" is used by ${users.map((h) => h.alias).join(', ')} — edit those VMs to another key first.`, C.red);
      this.draw();
      return;
    }
    this.confirmAsk(
      `Delete key "${key.name}"? The private copy at ${key.file} is removed — the original file is untouched.`,
      () => {
        this.data.keys = (this.data.keys || []).filter((k) => k.id !== key.id);
        try { fs.rmSync(key.file, { force: true }); } catch { /* ignore */ }
        try { vault.save(this.data, this.masterPw); } catch { /* ignore */ }
        this.keySel = Math.min(this.keySel, Math.max(0, (this.data.keys || []).length - 1));
        this.setMsg(`Deleted key "${key.name}".`, C.yellow);
      },
      { back: 'keys' }
    );
  }

  // One-time upgrade: hosts saved before the key manager existed store a raw
  // key path (e.g. ~/Downloads/aws.pem). Copy each such file into ~/.sshvm/keys
  // and point the host at the copy, so connecting no longer depends on the
  // original file existing.
  migrateKeys() {
    if (!this.data || !Array.isArray(this.data.hosts)) return;
    if (!Array.isArray(this.data.keys)) this.data.keys = [];
    let imported = 0;
    let changed = false;
    const failed = [];
    for (const h of this.data.hosts) {
      if (h.auth !== 'key' || h.keyId || !h.identityFile) continue;
      const r = this.resolvePrivateKey(h.identityFile);
      if (r.error) { failed.push(`${h.alias}: ${r.error}`); continue; }
      let k = this.findKeyByOrigin(r.path);
      if (!k) {
        try {
          k = vault.importKeyFile(r.path, {
            name: vault.suggestKeyName(this.data.keys, r.path),
            passphrase: h.passphrase || '',
          });
          this.data.keys.push(k);
          imported += 1;
        } catch (e) {
          failed.push(`${h.alias}: ${e.message}`);
          continue;
        }
      }
      h.keyId = k.id;
      h.identityFile = k.file;
      h.passphrase = k.passphrase || '';
      changed = true;
    }
    if (changed) {
      try { vault.save(this.data, this.masterPw); } catch { /* saved on next change */ }
    }
    if (failed.length) {
      this.setMsg(`Could not copy ${failed.length} saved key file${failed.length === 1 ? '' : 's'}: ${failed[0]}${failed.length > 1 ? ' …' : ''}`, C.yellow);
    } else if (imported) {
      this.setMsg(`Copied ${imported} key file${imported === 1 ? '' : 's'} into ${vault.keysDirPath()} — VMs no longer depend on the original paths.`, C.green);
    }
  }

  // ---------- rendering ------------------------------------------------------

  draw() {
    if (this.suspended || !this.screen.active) return;
    const L = [];
    switch (this.view) {
      case 'pw': this.drawPw(L); break;
      case 'list': this.drawList(L); break;
      case 'form': this.drawForm(L); break;
      case 'keys': this.drawKeys(L); break;
      case 'keyform': this.drawKeyForm(L); break;
      case 'history': this.drawHistory(L); break;
      case 'confirm': this.drawConfirm(L); break;
    }
    this.screen.draw(L);
  }

  titleBar(title, right) {
    const w = this.screen.width;
    const left = ` ${title}`;
    let s = C.bold + C.cyan + left + C.reset;
    if (right) {
      const rw = vwidth(right);
      s += ' '.repeat(Math.max(1, w - vwidth(left) - rw)) + C.dim + right + C.reset;
    }
    return s;
  }

  drawPw(L) {
    const w = this.screen.width;
    const p = this.pw;
    const title = p.firstRun
      ? 'SSH VM Manager — create your vault'
      : p.chpw
        ? 'SSH VM Manager — change master password'
        : 'SSH VM Manager';
    L.push(this.titleBar(title, ''));
    L.push(DIV(w));
    L.push('');
    if (p.firstRun) {
      L.push(`  ${C.gray}Vault file:${C.reset} ${vault.file()}`);
      L.push(`  ${C.gray}Encrypted with AES-256-GCM + scrypt. If you forget this`);
      L.push(`  ${C.gray}password, the saved VMs cannot be recovered.${C.reset}`);
      L.push('');
    } else if (p.chpw) {
      L.push(`  ${C.gray}Vault stays at ${vault.file()} — it will be re-encrypted.${C.reset}`);
      L.push('');
    }
    const label =
      p.mode === 'confirm' ? 'Confirm password:'
      : p.mode === 'create' ? (p.chpw ? 'New master password:' : 'Choose master password:')
      : 'Master password:';
    const stars = C.cyan + BULLET.repeat(Math.min(p.input.length, 40)) + C.reset;
    L.push('  ' + C.bold + pad(label, 24) + C.reset + stars + C.rev + ' ' + C.reset);
    if (p.error) L.push('  ' + C.red + p.error + C.reset);
    L.push('');
    L.push(`  ${C.dim}Enter confirm · Esc ${p.mode === 'unlock' ? 'quit' : 'back'}${C.reset}`);
  }

  drawList(L) {
    const w = this.screen.width;
    const hosts = this.visibleHosts();
    const total = this.data.hosts.length;
    L.push(this.titleBar('SSH VM Manager', `${total} VM${total === 1 ? '' : 's'}${this.filter ? ' · filtered' : ''}`));
    L.push(DIV(w));
    L.push('');

    if (!hosts.length) {
      if (!total) {
        L.push(`  ${C.dim}No VMs yet — press ${C.reset}${C.bold}n${C.reset}${C.dim} to add your first one.${C.reset}`);
      } else {
        L.push(`  ${C.dim}No match for "${clip(this.filter, w - 20)}"${C.reset}`);
      }
      L.push('');
    } else {
      L.push('  ' + C.gray + pad('VM', 18) + pad('ENDPOINT', 30) + pad('AUTH', 6) + pad('LAST', 12) + 'USED' + C.reset);
      const area = Math.max(3, this.screen.height - 13);
      let start = 0;
      if (hosts.length > area) {
        start = Math.min(Math.max(0, this.sel - (area >> 1)), hosts.length - area);
      }
      if (start > 0) L.push(`  ${C.dim}··· ${start} more above${C.reset}`);
      for (let i = start; i < Math.min(hosts.length, start + area); i++) {
        const h = hosts[i];
        const alias = pad(trunc(h.alias || '?', 16), 17);
        const ep = pad(trunc(`${h.user}@${h.host}`, 23) + C.gray + `:${h.port}` + C.reset, 29);
        const auth = h.auth === 'key' ? C.green + 'key ' + C.reset : C.yellow + 'pwd ' + C.reset;
        const last = h.lastConnectedAt
          ? pad(fmtAgo(h.lastConnectedAt), 11)
          : pad(C.dim + 'never' + C.reset, 11);
        const cnt = C.dim + `${h.connectCount || 0}×` + C.reset;
        const marker = i === this.sel ? C.cyan + '▸' + C.reset : ' ';
        let line = ' ' + marker + alias + ep + auth + ' ' + last + ' ' + cnt;
        if (i === this.sel) line = C.rev + line + C.reset;
        L.push(line);
      }
      if (start + area < hosts.length) {
        L.push(`  ${C.dim}··· ${hosts.length - start - area} more below${C.reset}`);
      }
      L.push('');
    }

    L.push(DIV(w));
    if (this.filterMode) {
      L.push(`  ${C.cyan}filter:${C.reset}${this.filter}█ ${C.dim}Enter apply · Esc clear${C.reset}`);
    } else if (this.filter) {
      L.push(`  ${C.dim}filter "${this.filter}" · Esc clear · / edit${C.reset}`);
    } else {
      L.push(`  ${C.dim}↑↓ select · Enter connect · n new · e edit · d delete · k keys · h history${C.reset}`);
    }
    L.push(`  ${C.dim}/ filter · m master-pw · q quit${C.reset}`);
    if (this.msg) L.push('  ' + this.msg.color + clip(this.msg.text, w - 3) + C.reset);
  }

  drawForm(L) {
    const w = this.screen.width;
    const f = this.form;
    const fields = this.formFields();
    const n = fields.length;
    L.push(this.titleBar(f.mode === 'add' ? 'Add VM' : `Edit "${f.v.alias || '?'}"`, 'Esc cancel'));
    L.push(DIV(w));
    L.push('');
    fields.forEach((fl, i) => L.push(this.fieldRow(f, fl, i)));
    L.push('');
    const b1 = f.focus === n ? C.rev + C.bold : C.gray;
    const b2 = f.focus === n + 1 ? C.rev + C.bold : C.gray;
    L.push('  ' + b1 + '[ Save ]' + C.reset + '   ' + b2 + '[ Cancel ]' + C.reset);
    if (f.error) L.push('  ' + C.red + clip(f.error, w - 3) + C.reset);
    L.push('');
    L.push(`  ${C.dim}↑↓/Tab move · type to edit · Enter next/toggle/confirm · Esc cancel${C.reset}`);
    if (this.msg) L.push('  ' + this.msg.color + clip(this.msg.text, w - 3) + C.reset);
  }

  // One input row, shared by the VM form and the key form.
  fieldRow(f, fl, i) {
    const active = i === f.focus;
    const raw = String(f.v[fl.key] ?? '');
    const lab = (active ? C.bold + C.cyan : C.gray) + pad(fl.label + ':', 13) + C.reset;
    let val;
    if (fl.type === 'secret') {
      val = raw ? C.cyan + BULLET.repeat(Math.min(raw.length, 24)) + C.reset : '';
    } else if (fl.type === 'toggle') {
      val = active ? C.bold + `(${raw})` + C.reset : `(${raw})`;
    } else if (fl.type === 'keypick') {
      const label = this.keyOptionLabel(raw);
      val = active ? C.bold + `(${label})` + C.reset : `(${label})`;
    } else {
      val = raw;
    }
    const cur = active && fl.type !== 'toggle' && fl.type !== 'keypick' ? C.rev + ' ' + C.reset : '';
    let extra = '';
    if (fl.type === 'toggle' && active) {
      extra = ` ${C.dim}Enter toggles${C.reset}`;
    } else if (fl.type === 'keypick' && active) {
      extra = ` ${C.dim}Enter cycles${C.reset}`;
    } else if (fl.hint && !raw) {
      extra = ` ${C.gray}${fl.hint}${C.reset}`;
    }
    return '  ' + lab + val + cur + extra;
  }

  drawKeys(L) {
    const w = this.screen.width;
    const keys = this.data.keys || [];
    const total = keys.length;
    L.push(this.titleBar('Key manager', `${total} key${total === 1 ? '' : 's'}`));
    L.push(DIV(w));
    L.push('');
    if (!total) {
      L.push(`  ${C.dim}No keys yet — press ${C.reset}${C.bold}n${C.reset}${C.dim} to import a key file.${C.reset}`);
      L.push(`  ${C.dim}Imported keys are copied into ${vault.keysDirPath()} (600), so saved${C.reset}`);
      L.push(`  ${C.dim}VMs keep working even if the original file is moved or deleted.${C.reset}`);
      L.push('');
    } else {
      L.push('  ' + C.gray + pad('KEY', 18) + pad('FROM', 30) + pad('USED', 8) + 'ADDED' + C.reset);
      const area = Math.max(3, this.screen.height - 11);
      let start = 0;
      if (total > area) {
        start = Math.min(Math.max(0, this.keySel - (area >> 1)), total - area);
      }
      if (start > 0) L.push(`  ${C.dim}··· ${start} more above${C.reset}`);
      for (let i = start; i < Math.min(total, start + area); i++) {
        const k = keys[i];
        const name = pad(trunc(k.name || '?', 16), 17);
        const from = pad(trunc(k.origin || k.file, 28), 29);
        const used = pad(`${this.data.hosts.filter((h) => h.keyId === k.id).length}×`, 7);
        const added = fmtAgo(k.createdAt);
        const marker = i === this.keySel ? C.cyan + '▸' + C.reset : ' ';
        let line = ' ' + marker + name + from + used + ' ' + added;
        if (i === this.keySel) line = C.rev + line + C.reset;
        L.push(line);
      }
      if (start + area < total) {
        L.push(`  ${C.dim}··· ${total - start - area} more below${C.reset}`);
      }
      L.push('');
    }
    L.push(DIV(w));
    L.push(`  ${C.dim}↑↓ select · n add · e edit · d delete · Esc back${C.reset}`);
    if (this.msg) L.push('  ' + this.msg.color + clip(this.msg.text, w - 3) + C.reset);
  }

  drawKeyForm(L) {
    const w = this.screen.width;
    const f = this.keyform;
    const fields = this.keyFormFields();
    const n = fields.length;
    L.push(this.titleBar(f.mode === 'add' ? 'Import key' : `Edit key "${f.v.name || '?'}"`, 'Esc cancel'));
    L.push(DIV(w));
    L.push('');
    if (f.mode === 'edit') {
      L.push(`  ${C.gray}copy:${C.reset} ${clip(f.file, w - 10)}`);
      L.push(`  ${C.gray}from:${C.reset} ${clip(f.origin, w - 10)}`);
    } else {
      L.push(`  ${C.dim}The key file is copied into ${vault.keysDirPath()} (600);${C.reset}`);
      L.push(`  ${C.dim}VMs connect with the copy, so the original can move or vanish.${C.reset}`);
    }
    L.push('');
    fields.forEach((fl, i) => L.push(this.fieldRow(f, fl, i)));
    L.push('');
    const b1 = f.focus === n ? C.rev + C.bold : C.gray;
    const b2 = f.focus === n + 1 ? C.rev + C.bold : C.gray;
    L.push('  ' + b1 + '[ Save ]' + C.reset + '   ' + b2 + '[ Cancel ]' + C.reset);
    if (f.error) L.push('  ' + C.red + clip(f.error, w - 3) + C.reset);
    L.push('');
    L.push(`  ${C.dim}↑↓/Tab move · type to edit · Enter next/confirm · Esc cancel${C.reset}`);
    if (this.msg) L.push('  ' + this.msg.color + clip(this.msg.text, w - 3) + C.reset);
  }

  drawHistory(L) {
    const w = this.screen.width;
    const hist = this.data.history;
    const total = hist.length;
    const area = Math.max(4, this.screen.height - 9);
    const start = total > area ? Math.min(Math.max(0, this.histSel - (area >> 1)), total - area) : 0;
    L.push(this.titleBar('Connection history', `${total} session${total === 1 ? '' : 's'}`));
    L.push(DIV(w));
    L.push('');
    if (!total) {
      L.push(`  ${C.dim}No sessions yet — connect to a VM from the list (Enter).${C.reset}`);
      L.push('');
    } else {
      L.push('  ' + C.gray + pad('WHEN', 19) + pad('DURATION', 11) + pad('EXIT', 7) + pad('VM', 17) + 'ENDPOINT' + C.reset);
      if (start > 0) L.push(`  ${C.dim}···${C.reset}`);
      for (let i = start; i < Math.min(total, start + area); i++) {
        const r = hist[i];
        const when = pad(fmtWhen(r.startedAt), 18);
        const dur = pad(fmtDur((r.endedAt || r.startedAt) - r.startedAt), 10);
        const ex = r.exitCode === 0
          ? C.green + 'ok    ' + C.reset
          : C.red + pad(trunc(String(r.exitCode), 6), 6) + C.reset;
        const al = pad(trunc(r.alias || '(deleted)', 15), 16);
        let line = ' ' + when + ' ' + dur + ' ' + ex + ' ' + al + C.dim + trunc(r.endpoint || '', 24) + C.reset;
        if (i === this.histSel) line = C.rev + line + C.reset;
        L.push(line);
      }
      if (start + area < total) L.push(`  ${C.dim}···${C.reset}`);
      L.push('');
    }
    L.push(DIV(w));
    L.push(`  ${C.dim}↑↓ scroll · c clear all · Esc/q back${C.reset}`);
    if (this.msg) L.push('  ' + this.msg.color + clip(this.msg.text, w - 3) + C.reset);
  }

  drawConfirm(L) {
    const w = this.screen.width;
    const cs = this.confirmState;
    L.push(this.titleBar('Confirm', ''));
    L.push(DIV(w));
    L.push('');
    for (const t of wrapText(cs ? cs.text : '', w - 6)) L.push('  ' + t);
    L.push('');
    L.push(`  ${C.bold}y${C.reset} yes  ·  ${C.dim}any other key: no${C.reset}`);
  }
}

export async function run() {
  const app = new App();
  await app.run();
}
