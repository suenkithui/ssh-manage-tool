# sshvm — SSH & VM manager for your terminal

Pick a saved VM from a list, press **Enter**, and you're logged in — no more
typing domains, IPs or passwords every time. Your VMs, their passwords and
your full connection history live in one **encrypted vault** on your Mac.

```
 SSH VM Manager                                   3 VMs
 ─────────────────────────────────────────────────────────
   VM                ENDPOINT                      AUTH  LAST        USED
 ▸ web-1            root@203.0.113.10:22           pwd   2h ago       12×
   db-primary        admin@10.0.0.5:22              pwd   3d ago       4×
   staging            ubuntu@stg.example.com:22     key   never        0×
 ─────────────────────────────────────────────────────────
   ↑↓ select · Enter connect · n new · e edit · d delete · i install-key · h history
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

## Using a PEM key (AWS EC2, GCP, …)

Any key file `ssh -i` accepts works — including `.pem` keys:

1. `n` to add the VM, put the **Auth** field on `(key)` (Enter toggles it).
2. **Key file**: path to your key, e.g. `~/Downloads/aws.pem`
   (leave blank to use your default `~/.ssh` keys).
3. **Passphrase**: leave blank for a key without one; if the key is
   passphrase-protected, store it here and sshvm auto-types it — you never
   see the `Enter passphrase for key '…':` prompt again.

sshvm validates the file when you save: if it doesn't exist, or its
permissions are too open (the classic freshly-downloaded-`.pem`-is-`644`
problem), you get the exact fix (`chmod 600 …`) instead of a cryptic ssh
refusal later.

Note: `i` (install your key on the VM) is for password-auth VMs; PEM/key
VMs are already passwordless.

## Going fully passwordless (recommended)

While a VM is selected press **`i`** — *install my SSH key on this VM*. sshvm:

1. finds (or generates) your `~/.ssh/id_ed25519` key,
2. logs in once with the stored password and appends your public key to the
   server's `authorized_keys`,
3. offers to switch the VM to **key auth**.

From then on connecting needs no password at all — and the stored one is wiped.

Note: if a server uses 2FA/OTP (e.g. PAM "Verification code:"), you just type
the code when asked; sshvm only auto-types the *password* prompt.

## Keys reference

| Key      | Action                                          |
|----------|-------------------------------------------------|
| `↑` `↓` / `j` `k` | select VM                               |
| `Enter`  | connect now                                     |
| `n`      | add a new VM                                    |
| `e`      | edit the selected VM                            |
| `d`      | delete the selected VM                          |
| `i`      | install your SSH key on the VM (→ key auth)     |
| `h`      | connection history (when, duration, exit code)  |
| `/`      | filter by alias / host / tags / notes           |
| `m`      | change the master password                      |
| `q`      | quit                                             |

Inside forms: `↑↓`/`Tab` move between fields, type to edit, `Enter` next /
toggle / confirm, `Esc` cancel.

## What is stored, and where

- `~/.sshvm/vault.json` — everything, encrypted (hosts, passwords, history).
  Permissions `600`, directory `700`. A `.bak` copy is kept on every save.
- Nothing is ever sent anywhere except to the VM you connect to.
- Want a custom location? `export SSHVM_HOME=/path/to/dir`.
- Forget the master password? The vault cannot be decrypted — delete
  `~/.sshvm/vault.json` to start fresh.

## How connecting works

- **key auth** → runs the real `ssh` binary (`AcceptNew` host keys, keepalives,
  10s connect timeout). You get a completely normal SSH session.
- **password auth** → runs `ssh` under `expect`; the password is passed via an
  environment variable and typed for you only when the server shows a
  `password:` prompt. You see everything else exactly as if you typed it.
- Every session is logged: host, start time, duration and exit code (`h` to view).

## Uninstall

```sh
npm rm -g sshvm
rm -rf ~/.sshvm
```
