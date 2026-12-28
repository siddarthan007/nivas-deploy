# Nivas

Hotel management software. This starts all of it on one server with Docker.

1. Put `docker-compose.quickstart.yml` and `.env.docker.example` into an empty folder, or clone this repository.
2. `cp .env.docker.example .env.docker`
3. Fill in part 1 of `.env.docker`. To only try it on your own computer, set `APP_URL=http://app.localhost`.
4. `docker compose -f docker-compose.quickstart.yml --env-file .env.docker up -d`
5. Open the address in `APP_URL` and sign in with the email and password you chose.

A server for a real hotel needs an https address, a mail account and backups: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Update

Make a backup first: **System > Back up now**. Coming from 2.10, read [From 2.10 to 2.11](docs/DEPLOYMENT.md#from-210-to-211) before you start, because one setting is new and required.

```bash
docker compose -f docker-compose.quickstart.yml --env-file .env.docker pull
docker compose -f docker-compose.quickstart.yml --env-file .env.docker up -d --wait --wait-timeout 300
```

What changes with each version, and how to go back, is in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#7-update).

## Print Bridge

Download the desktop Print Bridge installer for Windows, macOS, or Linux from [GitHub Releases](https://github.com/siddarthan007/nivas-deploy/releases/latest) to print KOTs and bills to network thermal printers.

Print Bridge 2.10.8 and later accept `http://app.localhost` and `http://localhost` on the same machine as Docker, without a port. Use the HTTPS app address when printing from another computer.

### Software updates

Install 2.10.9 once if you use 2.10.8 or an earlier version. Open **Software updates** from the Print Bridge tray menu. Windows x64 and Linux x64 AppImage builds check after startup and every six hours. After a verified download, choose **Restart to install**. The bridge waits for current print jobs and their acknowledgements to finish. Close the window to keep working or select **Install later** while the bridge waits. On macOS, use **View releases** for a manual installation until Developer ID signing and notarization are available.

If signing is still in progress when a release appears, wait for `nivas-bridge.sigstore.json` and `SHA256SUMS` before trying again. The app rejects updates if the signature, version or installer hash cannot be verified. A network outage can also interrupt a check. Printing continues and you can retry from the tray.

### Verify a download

Releases starting with 2.10.8 include a GitHub artifact attestation. This signature binds the exact file bytes to the Nivas release workflow. Windows Authenticode and Apple notarization require separate publisher credentials and are currently unavailable. Follow your organization's installation policy if your computer requires either of them.

Download the installer and `nivas-bridge.sigstore.json` from the same release. Run this command from the downloads folder using [GitHub CLI](https://cli.github.com/). Substitute your downloaded filename for the example.

```sh
gh attestation verify "Nivas-Print-Bridge-Setup-2.12.0.exe" --repo siddarthan007/nivas-deploy --bundle nivas-bridge.sigstore.json --signer-workflow siddarthan007/nivas-deploy/.github/workflows/sign-print-bridge.yml --source-ref refs/heads/main --deny-self-hosted-runners --predicate-type https://github.com/siddarthan007/nivas-deploy/print-bridge-release/v1
```

If verification fails, leave your current version installed. Never run a file that fails verification.
