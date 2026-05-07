# ProductionAIO — Update Mirror Setup (VPS)

Auto-update server that mirrors GitHub Release artifacts from the private repo so electron-updater can fetch them without authentication.

**VPS:** Hetzner CPX11 (IP managed in private ops repo)
**Domain:** `updates.productionaio.com`
**Architecture:**
```
GitHub Actions (build) → GitHub Releases (private)
                              ↓
VPS systemd timer (every 5 min) runs update-mirror.js
                              ↓
Downloads .exe/.dmg/.zip/.yml to /var/www/updates/
                              ↓
Nginx serves files at https://updates.productionaio.com
                              ↓
Electron app (electron-updater) fetches latest.yml + installers
```

---

## Prerequisites

- SSH access: `ssh root@updates.productionaio.com`
- DNS: `updates.productionaio.com` A record points at the VPS public IP (managed in the private ops repo)
- Nginx + certbot already installed (from relay setup)
- Node.js already installed (from relay setup)

---

## Step 1: Create a GitHub Personal Access Token

1. Go to https://github.com/settings/tokens/new
2. **Name:** `productionaio-update-mirror`
3. **Expiration:** No expiration (or set a long one and rotate)
4. **Scope:** `repo` (Full control of private repositories)
5. Click **Generate token** and copy it

---

## Step 2: Create directories and save config

```bash
ssh root@updates.productionaio.com
```

```bash
mkdir -p /var/www/updates /opt/productionaio-updates
```

Save the GitHub token (replace `ghp_YOUR_TOKEN_HERE` with your actual token):

```bash
cat > /opt/productionaio-updates/.env <<'EOF'
GITHUB_TOKEN=ghp_YOUR_TOKEN_HERE
MIRROR_DIR=/var/www/updates
EOF
chmod 600 /opt/productionaio-updates/.env
```

---

## Step 3: Deploy the mirror script

From your **dev machine** (not the VPS):

```bash
scp relay/update-mirror.js root@updates.productionaio.com:/opt/productionaio-updates/
```

Or if already on the VPS, pull it directly:

```bash
curl -H "Authorization: token $(grep GITHUB_TOKEN /opt/productionaio-updates/.env | cut -d= -f2)" \
  -H "Accept: application/vnd.github.v3.raw" \
  "https://api.github.com/repos/productionaio/productionaio/contents/relay/update-mirror.js?ref=main" \
  -o /opt/productionaio-updates/update-mirror.js
```

---

## Step 4: Create systemd service + timer

**Service** (runs the sync):

```bash
cat > /etc/systemd/system/paio-update-mirror.service <<'EOF'
[Unit]
Description=ProductionAIO Update Mirror Sync
After=network.target

[Service]
Type=oneshot
EnvironmentFile=/opt/productionaio-updates/.env
ExecStart=/usr/bin/node /opt/productionaio-updates/update-mirror.js
WorkingDirectory=/opt/productionaio-updates
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
```

**Timer** (every 5 minutes):

```bash
cat > /etc/systemd/system/paio-update-mirror.timer <<'EOF'
[Unit]
Description=Sync ProductionAIO updates every 5 minutes

[Timer]
OnBootSec=30
OnUnitActiveSec=5min
AccuracySec=1min

[Install]
WantedBy=timers.target
EOF
```

**Enable and start:**

```bash
systemctl daemon-reload
systemctl enable --now paio-update-mirror.timer
```

---

## Step 5: Configure nginx

```bash
cat > /etc/nginx/sites-available/updates.productionaio.com <<'EOF'
server {
    listen 80;
    server_name updates.productionaio.com;
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    server_name updates.productionaio.com;
    root /var/www/updates;
    autoindex off;

    location / {
        add_header Access-Control-Allow-Origin "*";
        add_header Cache-Control "public, max-age=60";
        try_files $uri =404;
    }
}
EOF

ln -sf /etc/nginx/sites-available/updates.productionaio.com /etc/nginx/sites-enabled/
```

**Get SSL certificate:**

```bash
certbot --nginx -d updates.productionaio.com
```

**Reload nginx:**

```bash
nginx -t && systemctl reload nginx
```

---

## Step 6: Run initial sync and verify

**Trigger sync:**

```bash
systemctl start paio-update-mirror.service
```

**Check logs:**

```bash
journalctl -u paio-update-mirror.service -n 30
```

**Verify files were downloaded:**

```bash
ls -lh /var/www/updates/
```

You should see files like:
```
latest.yml                          (Windows update metadata)
latest-mac.yml                      (Mac update metadata)
Production AIO-0.6.2-Mac-arm64.dmg
Production AIO-0.6.2-Mac-arm64.zip
Production AIO Setup 0.6.2.exe
*.blockmap                          (delta update maps)
```

**Test from outside:**

```bash
curl https://updates.productionaio.com/latest.yml
```

Should return something like:
```yaml
version: 0.6.2
files:
  - url: Production AIO Setup 0.6.2.exe
    sha512: ...
    size: ...
path: Production AIO Setup 0.6.2.exe
sha512: ...
releaseDate: ...
```

---

## Step 7 (Optional): CI auto-sync on release

Add the VPS SSH private key to GitHub so the release workflow can trigger an immediate sync instead of waiting up to 5 minutes.

1. On the VPS, generate a deploy key (if you don't have one):
   ```bash
   ssh-keygen -t ed25519 -f /root/.ssh/id_deploy_mirror -N ""
   cat /root/.ssh/id_deploy_mirror.pub >> /root/.ssh/authorized_keys
   cat /root/.ssh/id_deploy_mirror  # copy this private key
   ```

2. In GitHub → repo **Settings** → **Secrets and variables** → **Actions**:
   - Add secret: **`VPS_SSH_KEY`** → paste the private key

The `sync-update-mirror` job in `.github/workflows/release.yml` will then SSH in and run `systemctl start paio-update-mirror.service` after each release.

---

## Maintenance

**Check timer status:**
```bash
systemctl status paio-update-mirror.timer
systemctl list-timers | grep paio
```

**View sync logs:**
```bash
journalctl -u paio-update-mirror.service --since "1 hour ago"
```

**Manual sync:**
```bash
systemctl start paio-update-mirror.service
```

**Rotate GitHub token:**
```bash
nano /opt/productionaio-updates/.env   # update GITHUB_TOKEN
systemctl start paio-update-mirror.service   # test it works
```

**Update the mirror script:**
```bash
# From dev machine:
scp relay/update-mirror.js root@updates.productionaio.com:/opt/productionaio-updates/
```
