// Minimal zero-dependency TUI helpers: ANSI styling, key parsing, screen & keyboard.
import process from 'node:process';

export const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  rev: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(s) {
  return String(s).replace(ANSI_RE, '');
}

// Approximate visible width (CJK/emoji count as 2).
export function vwidth(s) {
  const str = stripAnsi(String(s));
  let w = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3041 && cp <= 0x33ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xa000 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

export function pad(s, n) {
  return String(s) + ' '.repeat(Math.max(0, n - vwidth(s)));
}

// Truncate plain text (no ANSI inside) to n visible columns, adding an ellipsis.
export function trunc(s, n) {
  s = String(s);
  if (vwidth(s) <= n) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = vwidth(ch);
    if (w + cw > n - 1) break;
    out += ch;
    w += cw;
  }
  return out + '…';
}

// Truncate a possibly ANSI-colored string, keeping escape sequences intact.
export function clip(s, maxw) {
  const str = String(s);
  let out = '';
  let w = 0;
  let i = 0;
  while (i < str.length) {
    if (str[i] === '\x1b') {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(str.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
      out += str[i];
      i += 1;
      continue;
    }
    const ch = String.fromCodePoint(str.codePointAt(i));
    const cw = vwidth(ch);
    if (w + cw > maxw) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return out + C.reset;
}

// Turn a stdin chunk into a list of key events.
// Handles arrows, enter, tab, backspace, escape, ctrl chars, and plain text
// (multi-char pastes become one event per character).
export function parseKeys(buf) {
  const s = buf.toString('utf8');
  const out = [];
  const SEQ = [
    ['\x1b[A', 'up'], ['\x1bOA', 'up'],
    ['\x1b[B', 'down'], ['\x1bOB', 'down'],
    ['\x1b[C', 'right'], ['\x1bOC', 'right'],
    ['\x1b[D', 'left'], ['\x1bOD', 'left'],
    ['\x1b[3~', 'delete'],
    ['\x1b[H', 'home'], ['\x1b[1~', 'home'], ['\x1bOH', 'home'],
    ['\x1b[F', 'end'], ['\x1b[4~', 'end'], ['\x1bOF', 'end'],
  ];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      const rest = s.slice(i);
      let matched = false;
      for (const [seq, name] of SEQ) {
        if (rest.startsWith(seq)) {
          out.push({ name });
          i += seq.length;
          matched = true;
          break;
        }
      }
      if (matched) continue;
      if (rest.length === 1) {
        out.push({ name: 'escape' });
        i += 1;
        continue;
      }
      // Unknown escape sequence (e.g. bracketed paste markers): skip it.
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(rest) || /^\x1bO./.exec(rest);
      i += m ? m[0].length : 1;
      continue;
    }
    const ch = s[i];
    if (ch === '\r' || ch === '\n') { out.push({ name: 'enter' }); i++; continue; }
    if (ch === '\t') { out.push({ name: 'tab' }); i++; continue; }
    if (ch === '\x7f' || ch === '\b') { out.push({ name: 'backspace' }); i++; continue; }
    if (ch === '\x03') { out.push({ name: 'ctrl-c' }); i++; continue; }
    if (ch === '\x15') { out.push({ name: 'ctrl-u' }); i++; continue; }
    const cp = s.codePointAt(i);
    if (cp >= 32) {
      const c = String.fromCodePoint(cp);
      out.push({ ch: c });
      i += c.length;
      continue;
    }
    if (cp >= 1 && cp <= 26) {
      out.push({ name: 'ctrl-' + String.fromCharCode(cp + 96) });
    }
    i++;
  }
  return out;
}

export class Screen {
  constructor(stream = process.stdout) {
    this.stream = stream;
    this.active = false;
  }

  get width() { return Math.max(40, this.stream.columns || 80); }
  get height() { return Math.max(10, this.stream.rows || 24); }

  enter() {
    this.active = true;
    this.stream.write('\x1b[?25l'); // hide cursor
    this.clearAll();
  }

  leave() {
    if (!this.active) return;
    this.stream.write(C.reset + '\x1b[?25h' + '\r\n');
    this.active = false;
  }

  clearAll() {
    this.stream.write('\x1b[H\x1b[2J');
  }

  // Full-frame redraw: move home, rewrite each line, clear to end of line/below.
  draw(lines) {
    const w = this.width;
    let s = '\x1b[H';
    for (const line of lines) {
      s += clip(line ?? '', w) + '\x1b[K' + '\r\n';
    }
    s += '\x1b[J';
    this.stream.write(s);
  }

  // Give the terminal back to a child process (ssh) for a while.
  suspend() {
    this.stream.write('\x1b[?25h' + C.reset);
  }

  resume() {
    this.stream.write('\x1b[?25l');
    this.clearAll();
  }
}

export class Keys {
  constructor(input = process.stdin) {
    this.input = input;
    this.onData = null;
    this.listening = false;
  }

  start(onKey) {
    if (this.listening) return;
    this.listening = true;
    if (this.input.isTTY) this.input.setRawMode(true);
    this.onData = (buf) => {
      for (const ev of parseKeys(buf)) onKey(ev);
    };
    this.input.on('data', this.onData);
    this.input.resume();
  }

  // Stop consuming input (a child process takes over the terminal).
  stop() {
    if (!this.listening) return;
    this.listening = false;
    this.input.removeListener('data', this.onData);
    this.input.pause();
  }

  // Fully restore the terminal (canonical + echo), like a shell would do
  // before handing the tty to a child such as ssh.
  restore() {
    try {
      if (this.input.isTTY && this.input.setRawMode) this.input.setRawMode(false);
      this.input.pause();
    } catch { /* ignore */ }
  }
}
