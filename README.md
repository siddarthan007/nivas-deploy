# Nivas PMS — Quick Start

Run the full Nivas PMS stack with one command using the pre-built container image (`ghcr.io/siddarthan007/nivas-pms:latest`).

## Prerequisites

- Docker 24+ with Docker Compose v2
- 4 GB RAM minimum

## Setup

1. Clone this repo (or download `docker-compose.quickstart.yml` and `.env.docker.example`).
2. Create your local env file:
   ```bash
   cp .env.docker.example .env.docker
   ```
3. Edit `.env.docker` and replace every `change-this-*` / placeholder value:
   - `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `BULLMQ_REDIS_PASSWORD`
   - `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_PUBLIC_URL` (e.g. `https://app.yourdomain.com/assets`, or `http://app.localhost/assets` locally)
   - `JWT_SECRET` (generate with `openssl rand -hex 32`)
   - `ALLOWED_ORIGINS` (exact comma-separated browser origins; wildcards are rejected in production)
   - `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD`
4. Start the stack:
   ```bash
   docker compose -f docker-compose.quickstart.yml --env-file .env.docker up -d
   ```
5. Verify health:
   ```bash
   curl -fsS http://localhost/health
   ```
6. Open the app:
   - **PMS App / Login**: `http://app.localhost/login` (or `https://app.yourdomain.com/login`)
   - **Landing Site**: `http://localhost` (or `https://yourdomain.com`)
   - Sign in with `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD` from `.env.docker`.

## Updating to the latest release

Run `git pull --ff-only` if you cloned this repo. If you downloaded the files individually, download the current [docker-compose.quickstart.yml](https://raw.githubusercontent.com/siddarthan007/nivas-deploy/main/docker-compose.quickstart.yml) into the same directory. Keep your existing `.env.docker` and Docker volumes.

Older copies reference `minio/minio`, which is no longer public on Docker Hub. The current file pins the Coollabs MinIO Community image for Linux AMD64 and ARM64. If your shell or `.env.docker` sets `MINIO_IMAGE` to the old image, remove that override to use the pinned default.

```bash
docker compose -f docker-compose.quickstart.yml --env-file .env.docker pull
docker compose -f docker-compose.quickstart.yml --env-file .env.docker up -d --wait
```

## Nivas Print Bridge (optional)

Download the desktop Print Bridge installer for Windows, macOS, or Linux from [GitHub Releases](https://github.com/siddarthan007/nivas-deploy/releases/latest) to print KOTs and bills to network thermal printers.

Print Bridge 2.10.8 and later accept `http://app.localhost` and `http://localhost` on the same machine as Docker, without a port. Use the HTTPS app address when printing from another computer.

### Software updates

Install 2.10.9 once if you use 2.10.8 or an earlier version. Open **Software updates** from the Print Bridge tray menu. Windows x64 and Linux x64 AppImage builds check after startup and every six hours. After a verified download, choose **Restart to install**. The bridge waits for current print jobs and their acknowledgements to finish. Close the window to keep working or select **Install later** while the bridge waits. On macOS, use **View releases** for a manual installation until Developer ID signing and notarization are available.

If signing is still in progress when a release appears, wait for `nivas-bridge.sigstore.json` and `SHA256SUMS` before trying again. The app rejects updates if the signature, version or installer hash cannot be verified. A network outage can also interrupt a check. Printing continues and you can retry from the tray.

### Verify a download

Releases starting with 2.10.8 include a GitHub artifact attestation. This signature binds the exact file bytes to the Nivas release workflow. Windows Authenticode and Apple notarization require separate publisher credentials and are currently unavailable. Follow your organization's installation policy if your computer requires either of them.

Download the installer and `nivas-bridge.sigstore.json` from the same release. Run this command from the downloads folder using [GitHub CLI](https://cli.github.com/). Substitute your downloaded filename for the example.

```sh
gh attestation verify "Nivas-Print-Bridge-Setup-2.10.9.exe" --repo siddarthan007/nivas-deploy --bundle nivas-bridge.sigstore.json --signer-workflow siddarthan007/nivas-deploy/.github/workflows/sign-print-bridge.yml --source-ref refs/heads/main --deny-self-hosted-runners --predicate-type https://github.com/siddarthan007/nivas-deploy/print-bridge-release/v1
```

If verification fails, leave your current version installed. Never run a file that fails verification.
