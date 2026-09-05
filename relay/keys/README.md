# Relay JWT public keys

Drop the **public** half of the relay signing keypair here as `*.pem` — or,
in production, in the directory named by `RELAY_JWT_PUBLIC_KEY_DIR`
(default `/etc/paio/relay-keys`), which takes precedence. This directory is
the bundled fallback so a dev checkout and a not-yet-provisioned VPS both
have somewhere sane to look.

**Only public keys.** This process verifies and never signs. That asymmetry is
the point: the relay is the internet-facing half of the system, so a compromise
here must not yield the ability to mint tokens for other tenants. The private
key lives on the website host at `RELAY_JWT_PRIVATE_KEY_PATH` and nowhere else.
`.gitignore` refuses `*.pem` in this directory precisely so a private key
cannot be committed here by accident.

## Provisioning

On a machine you trust, in the website repo:

```bash
node scripts/gen-relay-keypair.js
# → relay-jwt.pem (private, 0600)  +  relay-jwt.pub.pem (public)  + a kid
```

Then:

```bash
# private → website host only
scp relay-jwt.pem productionaio-vps:/etc/paio/relay-jwt.pem
ssh productionaio-vps 'chmod 600 /etc/paio/relay-jwt.pem && chown <web-user> /etc/paio/relay-jwt.pem'

# public → relay
ssh productionaio-vps 'mkdir -p /etc/paio/relay-keys'
scp relay-jwt.pub.pem productionaio-vps:/etc/paio/relay-keys/relay-jwt.pub.pem
```

Restart the relay and confirm the startup banner prints the same `kid` the
generator did.

## Rotation

Additive, no flag day:

1. Generate a new pair.
2. Copy the **new public** key in *alongside* the old one; restart the relay.
   It loads every `*.pem` here and indexes them by `kid`, so both are accepted.
3. Swap the website's private key; restart the website.
4. Wait one token lifetime (15 minutes), then delete the old public key.

Questions: admin@productionaio.com
