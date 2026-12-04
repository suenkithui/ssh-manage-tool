# sshvm — SSH & VM manager for your terminal

Pick a saved VM from a list, press **Enter**, and you're logged in — no more
typing domains, IPs or passwords every time. Your VMs, their passwords, your
SSH keys and your full connection history live in one **encrypted vault** on
your Mac.

```
 SSH VM Manager                                   3 VMs
 ─────────────────────────────────────────────────────────
   VM                ENDPOINT                      AUTH  LAST        USED
 ▸ web-1            root@203.0.113.10:22           pwd   2h ago       12×
   db-primary        admin@10.0.0.5:22              pwd   3d ago       4×
   staging            ubuntu@stg.example.com:22     key   never        0×
 ─────────────────────────────────────────────────────────
   ↑↓ select · Enter connect · n new · e edit · d delete · k keys · h history
   / filter · m master-pw · q quit
```

## Install

```sh
cd ./ssh-manage-tool 
npm install -g . --install-links=true    # or: npm link
sshvm
```

Requirements: `ssh` (OpenSSH) and `expect` — both are preinstalled on macOS.

## First run

1. `sshvm` asks you to create a **master password**. It encrypts the vault at
   `~/.sshvm/vault.json` (AES-256-GCM, key derived with scrypt). One password
   to remember instead of one per VM.
2. Press `n` to add your first VM: alias, host/IP, port, user, password.
3. Press **Enter** — done. The app remembers the domain *and* types the
   password for you automatically.

## Keys are managed separately

VMs and keys are two different things here: VMs *reference* keys, and keys
live in their own manager — press **`k`** from the VM list:

| Key | Action                                              |
|-----|-----------------------------------------------------|
| `n` | import a key file (name, path, optional passphrase) |
| `e` | edit the name / passphrase                          |
| `d` | delete the key (only if no VM uses it)              |

**When you add a key, sshvm copies the file into `~/.sshvm/keys/`**
(permissions `600`) and every VM uses that copy from then on. Move, rename or
delete the original file afterwards — saved VMs keep connecting, because the
path that could fail was never the one being used.

No permission dance either: the copy is written `600`, so the classic
freshly-downloaded-`.pem`-is-`644` problem can't bite you.

## Using a PEM key (AWS EC2, GCP, …)

Any key file `ssh -i` accepts works — including `.pem` keys:

1. `k` → `n` to import the key: a short name, the path (e.g.
   `~/Downloads/aws.pem`) and the passphrase if it has one. sshvm copies it
   into `~/.sshvm/keys/` and never needs the original again.
2. `n` to add the VM, put the **Auth** field on `(key)` (Enter toggles it),
   then Enter-cycle the **Key** field to your imported key — or pick
   `default ~/.ssh keys` to use `~/.ssh/id_*` without importing anything.
3. **Passphrase**: stored with the key; sshvm auto-types it — you never see
   the `Enter passphrase for key '…':` prompt again.

sshvm validates the file when you import it: a missing file gives a clear
error instead of a cryptic ssh refusal later, and pointing at a `.pub` file
redirects to the private key next to it.

## Keys reference

| Key      | Action                                          |
|----------|-------------------------------------------------|
| `↑` `↓`  | select VM                                       |
| `Enter`  | connect now                                     |
| `n`      | add a new VM                                    |
| `e`      | edit the selected VM                            |
| `d`      | delete the selected VM                          |
| `k`      | key manager (import / edit / delete keys)       |
| `h`      | connection history (when, duration, exit code)  |
| `/`      | filter by alias / host / tags / notes           |
| `m`      | change the master password                      |
| `q`      | quit                                             |

Inside forms: `↑↓`/`Tab` move between fields, type to edit, `Enter` next /
toggle / confirm, `Esc` cancel.

## What is stored, and where

- `~/.sshvm/vault.json` — everything, encrypted (VMs, keys, passwords,
  history). Permissions `600`, directory `700`. A `.bak` copy is kept on
  every save.
- `~/.sshvm/keys/` — sshvm's private copies of imported key files
  (permissions `600`). VMs connect with these copies, so the original files
  can be moved or deleted without breaking anything.
- Nothing is ever sent anywhere except to the VM you connect to.
- Want a custom location? `export SSHVM_HOME=/path/to/dir`.
- Forget the master password? The vault cannot be decrypted — delete
  `~/.sshvm/vault.json` to start fresh.

## How connecting works

- **key auth** → runs the real `ssh` binary (`AcceptNew` host keys, keepalives,
  10s connect timeout) with `-i` pointing at sshvm's own copy in
  `~/.sshvm/keys` — the original file's location never matters. You get a
  completely normal SSH session.
- **password auth** → runs `ssh` under `expect`; the password is passed via an
  environment variable and typed for you only when the server shows a
  `password:` prompt. You see everything else exactly as if you typed it.
- Every session is logged: host, start time, duration and exit code (`h` to view).
- If a server uses 2FA/OTP (e.g. PAM "Verification code:"), you just type the
  code when asked; sshvm only auto-types the *password/passphrase* prompts.

## Uninstall

```sh
npm rm -g sshvm
rm -rf ~/.sshvm
```
