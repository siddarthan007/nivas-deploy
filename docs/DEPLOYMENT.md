# Installing and running Nivas

1. [What you need](#1-what-you-need)
2. [Install](#2-install)
3. [Open it at an https address](#3-open-it-at-an-https-address)
4. [Sign in for the first time](#4-sign-in-for-the-first-time)
5. [Print Bridge](#5-print-bridge)
6. [Phone app](#6-phone-app)
7. [Update](#7-update)
8. [Backups](#8-backups)
9. [Jobs and old data](#9-jobs-and-old-data)
10. [Tax records](#10-tax-records)
11. [Several servers](#11-several-servers)
12. [When something does not work](#12-when-something-does-not-work)

## 1. What you need

- A Linux server with 4 GB of memory, 20 GB of free disk space, and Docker 24 or newer with Compose v2. For 20 to 30 hotels take 4 processor cores, 8 GB of memory and 100 GB of disk: in our test (`tools/harness/stress.ts`) 30 hotels of 30 rooms, with a year of work in each and 150 people at once, needed about 1 GB of memory and 3.5 GB for the database. Fourteen backups of it take another 6 GB.
- An address such as `app.example.com` that points to the server.
- A mail account that Nivas may send from. The first sign-in needs it.

To only try Nivas on your own computer, you need Docker and the mail account. The address is then `http://app.localhost`.

## 2. Install

There are three compose files for production. Take the first one unless you have a reason not to.

| File | What it runs |
|------|--------------|
| `docker-compose.quickstart.yml` | The published image: nginx and the server in one container |
| `docker-compose.platform.yml` | The same, built from the source code |
| `docker-compose.prod.yml` | nginx, the server and the website each in a container, for [several servers](#11-several-servers) |

Each of them also runs PostgreSQL 16, two Redis servers (one for sessions and live updates, one for the job queue) and MinIO for files. Only the web ports are open to the outside.

```bash
# 1. Put docker-compose.quickstart.yml and .env.docker.example into an empty folder
cp .env.docker.example .env.docker

# 2. Fill in part 1 of .env.docker

# 3. Every command needs both files, so give it a short name
alias nivas='docker compose -f docker-compose.quickstart.yml --env-file .env.docker'

# 4. Start it
nivas up -d
nivas ps
```

`nivas ps` shows `healthy` after about a minute. If a setting is missing or unsafe, Nivas does not start and `nivas logs platform` names it.

All settings are explained in `.env.docker.example`. These two decide the most:

- `APP_URL` is the address people open. Links in emails, bills and QR codes start with it. It has to start with `https://`; only an address on the same computer, such as `http://app.localhost`, may do without. Printed QR codes hold this address, so decide on it before you print any.
- `JWT_SECRET` signs every sign-in and locks the payment, AI, tax and mail keys that hotels enter. Keep a copy somewhere safe. With another value everybody is signed out and those keys have to be entered again.

The database keeps the password it was first started with. To change `POSTGRES_PASSWORD` later, change it in the database too:

```bash
nivas exec postgres psql -U postgres -c "ALTER ROLE postgres PASSWORD 'the new one'"
```

## 3. Open it at an https address

Browsers keep people signed in over https only, so put a proxy with a certificate in front. Caddy fetches and renews the certificate by itself. It needs ports 80 and 443, so give Nivas another port in `.env.docker`:

```
FRONTEND_PORT=127.0.0.1:8080
```

`/etc/caddy/Caddyfile`:

```caddy
app.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Then run `nivas up -d` and `sudo systemctl reload caddy`.

Nivas answers at the address in `APP_URL`, and at the one in `GUEST_PORTAL_URL` if you set it. It closes the connection for any other name.

The image also holds the website, at `nivaspms.com`. If you run that too, add it to the Caddyfile with the same port. With `docker-compose.prod.yml` the website has a port of its own, `LANDING_PORT`.

**Behind Cloudflare.** Nivas slows down whoever keeps guessing passwords and PINs, by address. Behind Cloudflare all visitors seem to come from the same few addresses, so tell Caddy to pass on the real one, and let only Cloudflare reach ports 80 and 443:

```caddy
app.example.com {
    reverse_proxy 127.0.0.1:8080 {
        header_up X-Forwarded-For {http.request.header.CF-Connecting-IP}
    }
}
```

## 4. Sign in for the first time

Open `APP_URL` and sign in with `SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_PASSWORD`. Nivas sends a code to that mailbox. If the code cannot be sent, correct the `DEFAULT_SMTP_` settings and run `nivas up -d`.

As the super admin:

- **Settings**: fill in the invoice details, the support contacts that hotels see, and the sending accounts.
- **Plans**: check the plans and their prices.
- **Hotels > Add a hotel**: add the first hotel. You choose its owner's first password and tell it to them.
- **System > Back up now**: make one backup, choose **Check that it can be read** and copy it to another machine.

As the hotel's owner:

- **Settings**: hotel details, VAT and tax, bill layout, ways to pay.
- **Rooms**, **Menu** and **Staff**: enter what the hotel has.
- **Settings > Sending accounts**: the hotel's own mail and SMS account. Messages to guests are sent from it, never from the platform's.
- **Settings > Guest portal**: print the QR codes for the rooms and open one with a phone.
- **Settings > Saathi**: the hotel's own Gemini key.
- **Settings > IRD billing (CBMS)**: only after the tax office has approved the hotel's electronic billing and given it a user name and password.

**A super admin's password is lost.** Nivas never mails it, because the codes go to the same mailbox. Put a new one into `SUPER_ADMIN_PASSWORD`, then:

```bash
nivas up -d
nivas exec platform bun run scripts/reset-super-admin.ts
```

## 5. Print Bridge

Print Bridge is a small program for the computer near the printers. It fetches from Nivas what has to be printed, so the printers need no open port.

**Settings > Printers** in Nivas has the download and the two things it asks for: the address and the key. After that it runs beside the clock and starts with the computer.

To build it from source: `cd apps/print-bridge && npm ci`, then `npm run dist:win`, `dist:mac` or `dist:linux`.

## 6. Phone app

The app for staff is built for one server, with Expo's build service, and goes to the stores under your own accounts. `docs/PHONE-APP.md` in the source code has the steps.

## 7. Update

Make a backup first (**System > Back up now**). An update may change the database, and an older version cannot read it afterwards.

```bash
nivas pull
nivas up -d --wait --wait-timeout 300
```

The second command ends with an error when the new version does not start. With `docker-compose.platform.yml` or `docker-compose.prod.yml`, fetch the new code and add `--build` to it instead of pulling.

At the start Nivas compares the database with the code and changes what is missing. If that fails, it does not start and the log says why. For large installations, try the update on a copy of the database.

### From 2.11 to 2.12

Make a backup, then the two commands above. No setting has to change. Three things work differently, so tell the front desk:

- **Leaving early.** A guest who leaves in the afternoon no longer pays for the coming night by itself. Whoever wants to charge it adds it to the bill.
- **Seasons.** Each night of a new booking is billed at the price it was booked at, not at the average of the stay. Bookings from before the update keep the average.
- **A guest who has not left.** Their room is no longer offered for tonight, even when the booked check-out day is over.

`ANDROID_APP_CERTIFICATES` and `APPLE_TEAM_ID` are new and only needed for your own phone app. They also need the new `docker-compose.quickstart.yml`.

To go back, stop Nivas, put the backup back ([section 8](#8-backups), without its last line), set `NIVAS_PLATFORM_IMAGE=ghcr.io/siddarthan007/nivas-pms:v2.11.0` in `.env.docker` and run `nivas up -d --wait --wait-timeout 300`.

### From 2.10 to 2.11

1. Make a backup and copy it to another computer. Version 2.10 cannot read the database after the update, so this backup is the only way back.
2. Replace `docker-compose.quickstart.yml` with the new one. Keep the folder and its name, because Docker finds your data by it.
3. Check these lines in `.env.docker`. Everything else can stay, and `JWT_SECRET` and the passwords must stay.

   | Setting | Why |
   |---|---|
   | `APP_URL=https://app.example.com` | New, and Nivas does not start without it. The address people open. Links, pictures and QR codes begin with it |
   | `SUPER_ADMIN_EMAIL` | Has to be a mailbox you read: the codes to sign in go there |

   `GUEST_PORTAL_URL`, `ALLOWED_ORIGINS`, `MINIO_PUBLIC_URL` and `API_BASE_URL` are no longer needed. `BACKUP_KEEP` now keeps 14 backups instead of 3.
4. `nivas pull`, then `nivas up -d --wait --wait-timeout 300`.
5. Sign in and open one hotel's dashboard, one bill and **System**.
6. Print the QR codes for the tables again. Print Bridge 2.10.9 updates itself; install the new one by hand over 2.10.8 and older.

To go back, stop Nivas, put the backup back ([section 8](#8-backups), without its last line), set `NIVAS_PLATFORM_IMAGE=ghcr.io/siddarthan007/nivas-pms:v2.10.9` and start with the old compose file.

## 8. Backups

Unless you change it, Nivas copies the whole database every night at 01:00 and reads the copy to its end before it counts. Super admins get a message in the app and one email when a backup fails or is late.

- **System** in the super admin's menu lists the backups. There you can make one now, check that one can be read, and download it.
- **Settings > Backups** sets how often they are made and how many are kept.
- They are in the MinIO bucket `nivas-backups`, on the same server as the database. Copy them to another machine regularly.

**Pictures and scans are not in these backups.** Copy the file storage as well, together with a backup from the same day:

```bash
nivas stop minio
docker run --rm -v nivas_minio_data:/data -v "$PWD":/copy alpine tar czf /copy/files.tgz -C /data .
nivas start minio
```

The volume's name starts with `nivas-platform_` or `nivas-prod_` for the other two compose files.

**To put a backup back**, run these lines one after the other in the folder with the downloaded file, and stop at the first error. What was saved since that backup is no longer in Nivas. The database of today stays beside it as `nivas_db_before`.

```bash
nivas stop platform
nivas exec postgres createdb -U postgres nivas_restored
nivas exec -T postgres pg_restore --exit-on-error --no-owner -U postgres -d nivas_restored < backup-<date>.dump
nivas exec postgres psql -U postgres -c 'ALTER DATABASE nivas_db RENAME TO nivas_db_before' -c 'ALTER DATABASE nivas_restored RENAME TO nivas_db'
nivas start platform
```

Until the fourth line nothing has changed: `nivas start platform` alone then brings everything back as it was. When all is well, make room with `nivas exec postgres dropdb -U postgres nivas_db_before`.

On a new server, install Nivas with the same `JWT_SECRET` first and start it once. For a database that does not run in Docker, **System** shows the command under "How to restore it". It needs the PostgreSQL tools in version 16 or newer.

## 9. Jobs and old data

Nivas itself starts the backups, the night audit, reminders, bills to the tax office and the cleanup. The server needs no cron jobs. A run that was missed while Nivas was off is made up at the next start, unless it is too late for it.

**System** shows when each job last ran, when it runs next and why it failed, and can run it now.

Every night at 03:30 Nivas deletes read notifications, printed jobs, ended sign-ins, used codes and old logs. **Settings > Old data** sets how long each is kept, and **System > Delete old data** shows what would go. Bills, payments, accounts and tax registers are never deleted this way.

## 10. Tax records

Triggers in the database lock issued bills, credit notes, payments, posted journals, the record of printed bills and the audit log for seven years. They do not hold for the login that owns the tables. To lock Nivas out as well, give it a login of its own:

```bash
nivas exec postgres psql -U postgres -d nivas_db -c "CREATE ROLE nivas_app LOGIN PASSWORD 'letters and digits only'"
```

```
DATABASE_APP_ROLE=nivas_app
DATABASE_APP_PASSWORD=the same password
```

Then run `nivas up -d`. From now on Nivas uses the owner's login only at the start, for backups and to remove a hotel. At every start it takes the right to change or erase tax records away from `nivas_app`.

## 11. Several servers

`docker-compose.prod.yml` can run the server more than once on one machine:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.docker up -d --build --scale backend=3
```

- nginx spreads the requests, and a connection pooler (PgBouncer) shares the database connections.
- Sign-ins, limits and live updates go through Redis. Do not run more than one server without it.
- Every job still runs once: the server that first writes the run into the table `job_runs` does it.
- A server that is stopped finishes its requests first.

With more machines, start some servers with `NIVAS_ROLE=api` (requests only) and at least one with `NIVAS_ROLE=worker` (jobs only) or `all`.

## 12. When something does not work

`nivas ps` shows what runs, `nivas logs platform` what it says. With `docker-compose.prod.yml` the server is called `backend`.

`curl http://localhost:8080/health` (or the port you chose) should answer `{"status":"ok","db":"up","migrations":"up","redis":"up",…}`. **System** shows the same, and also asks the file storage and the mail server.

| What you see | What to do |
|--------------|------------|
| Docker names a variable that is missing | Fill it in in `.env.docker`. Every command needs `--env-file .env.docker` |
| `password authentication failed` | The database was started with another `POSTGRES_PASSWORD` before. Put that one back, or change it as in [part 2](#2-install) |
| Port 80 is already in use | Set `FRONTEND_PORT` |
| The connection is closed without a page | The address is not the one in `APP_URL` |
| The sign-in page comes back after signing in | The address has no https |
| No code arrives for the super admin | Correct the `DEFAULT_SMTP_` settings. The log has the mail server's answer |
| Pictures do not show | Open one in a new tab. Its address should start with `APP_URL` and `/assets/`. If not, remove `MINIO_PUBLIC_URL` |
| Live updates do not arrive | A proxy in front must pass on WebSocket connections at `/ws`. Caddy does |
| Print Bridge does not connect | Copy the address and the key again from **Settings > Printers**. Making a new key stops the old one |
