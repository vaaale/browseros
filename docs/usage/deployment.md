# BrowserOS — Docker Multi-User Deployment

## Architecture

```
Browser ──► bastion:80 ──► bos-{username}:8090 (Supervisor)
```

The bastion handles authentication, per-user container lifecycle, and proxies all HTTP and WebSocket traffic to each user's BOS instance. Containers are spawned dynamically on first login and then run until explicitly stopped (there is no idle reaper).

Each user gets three isolated volumes:
- **`src/`** — a git clone of BOS source they can freely mutate
- **`data/`** — their runtime data (VFS, conversations, agent state)
- **`bos-nm-{username}`** — their own `node_modules` Docker volume

## Quick start

### 1. Build the BOS image
```bash
docker build -t browseros:latest .
```

### 2. Build the bastion image
```bash
docker compose build bastion
```

### 3. Networks — nothing to create

Compose creates `bos-net` on first `up`; only the bastion (and Keycloak or the
voice services, if you run them) are on it. Each user's container gets a
network of its **own**, created by the bastion, whose only other member is the
bastion — users' containers can reach the bastion and the internet, never each
other. See [the developer guide](../dev/deployment.md#user-networks) for the
details, including the Docker setting to raise if you host more than about 30
users.

### 4. Configure
```bash
cp .env.example .env
# Edit .env — JWT_SECRET is required:
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env
```

### 4. Set the admin password (Simple auth)
```bash
docker compose up -d bastion
docker compose logs bastion | grep "First-run setup"
```

Open the `…/app/setup?token=…` link it prints and choose the admin password. The setup page refuses anyone without
that one-time token, and closes for good once the users file exists — see
[Docker — simple auth](getting-started/docker-simple-auth.md#5-first-run--set-the-admin-password).

### 5. Log in
Visit `http://localhost` — you will be redirected to the login page.

---

## Simple auth setup

`AUTH_PROVIDER=simple` (the default) reads users from `/data/users.yml` inside the bastion container (persisted to the `bastion-data` Docker volume).

### File format
```yaml
users:
  alice:
    passwordHash: "$2b$12$..."
    admin: true
  bob:
    passwordHash: "$2b$12$..."
    admin: false
```

### Generate a password hash
```bash
node -e "const b = require('bcryptjs'); console.log(b.hashSync('mypassword', 12));"
```

The file is hot-reloaded by `chokidar` — changes take effect immediately without a bastion restart.

---

## Keycloak setup

### 1. Start with the Keycloak override
```bash
docker compose -f docker-compose.yml -f docker-compose.keycloak.yml up -d
```

This starts Keycloak on port 8080 with the bundled `bos` realm pre-imported.

### 2. Configure bastion
In `.env`:
```env
AUTH_PROVIDER=keycloak
KEYCLOAK_ISSUER=http://keycloak:8080/realms/bos
KEYCLOAK_CLIENT_ID=bos-bastion
KEYCLOAK_CLIENT_SECRET=change-me-in-production
```

### 3. Add redirect URI in Keycloak admin
Log in at `http://localhost:8080` (admin/admin), navigate to `Clients → bos-bastion → Settings`, add `http://localhost/auth/callback` to Valid redirect URIs.

---

## Volume layout

```
VOLUME_BASE/               (default: ./user-data on the host)
  {username}/
    src/   ←── git clone of BOS source (bind → /app/src)
    data/  ←── BOS_DATA_DIR (bind → /app/data)

Docker named volumes:
  bos-nm-{username}  ←── /app/node_modules (per user)
  bastion-data       ←── /data inside bastion (users.yml, instances.json, config.json)
```

---

## Re-provisioning

Users can self-service from `/app/account`. Admins can use `/app/admin`.

| Operation | What it does |
|---|---|
| `restart` | Stop + start the container |
| **Update source** | Fetch and merge without discarding local commits, then start the container |
| `rebuild-nm` | Recreate the container on an empty `node_modules` volume and start it (npm install on startup); `src/` and `data/` are kept |
| `reset-data` | Wipe `data/`, restart |
| `full` | Full deprovision + reprovision (destroys everything, requires confirm) |

### Where an update pulls from

**Source configuration** on `/app/account` says where **Update source** fetches from:

- **Automatic** (the default) — the remote you registered for the BrowserOS
  source in Settings → Repositories (`origin` if present, otherwise the first
  registered source remote). If you registered none, it uses this server's
  deployed source.
- **A remote you pick** — kept until you choose Automatic again. Leave **Branch
  override** blank to use its configured default branch, or the local checked-out
  branch if no default is configured. This matches **Pull** on that remote in
  Settings → Repositories.

`bos-default` is **this server's deployed source** — the checkout the server was
deployed from. It only moves when the server itself is redeployed, so an update
pinned to it can be behind your own remote: Settings → Repositories → Pull then
finds commits the update did not bring. Choose Automatic (or your own remote) to
update from your remote directly.

Account shows the remote, branch and fetched commit even if the source was
already current. Starting the container does not rebuild the Docker image.
BrowserOS may still be building inside the container.

If the update cannot obtain Git history from a shallow deployment checkout,
select a registered remote with full history. See
[the dev deployment guide](../dev/deployment.md) for the mechanics.

---

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `JWT_SECRET` | — | **Required.** Signs session cookies. |
| `AUTH_PROVIDER` | `simple` | `simple` or `keycloak` |
| `BOS_IMAGE` | `browseros:latest` | Docker image for user containers |
| `BOS_BASE_REF` | `main` | Git ref to clone for new users' `src/` |
| `BASTION_PORT` | `80` | Host port for the bastion |
| `PUBLIC_URL` | `http://localhost` | Public URL (used for OIDC callback) |
| `VOLUME_BASE` | `./user-data` | Host path for per-user volumes |
| `MAX_CONCURRENT_INSTANCES` | `50` | Max simultaneous running containers |
| `KEYCLOAK_ISSUER` | — | OIDC issuer URL |
| `KEYCLOAK_CLIENT_ID` | — | OIDC client ID |
| `KEYCLOAK_CLIENT_SECRET` | — | OIDC client secret |
| `KEYCLOAK_USERNAME_CLAIM` | `preferred_username` | JWT claim for BOS username |
| `KEYCLOAK_ADMIN_ROLE` | `bos-admin` | Keycloak role that grants admin access |

---

## Development

```bash
# Run bastion in dev mode (hot-reload via ts-node-dev)
docker compose -f docker-compose.yml -f docker-compose.dev.yml up bastion

# Or run the bastion locally (requires Docker socket access):
cd bastion && JWT_SECRET=dev npm run dev

# Run the Vite UI dev server separately:
cd bastion/ui && npm install && npm run dev
# then visit http://localhost:5173/app/
```
