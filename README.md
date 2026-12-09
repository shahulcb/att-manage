# Attendance (Face + Location Punch)

- `backend/` – Node + Express + TypeScript + Prisma (SQLite for dev, switch provider to PostgreSQL for production)
- `mobile/`  – Flutter Android app (employee + owner), on-device face recognition (ML Kit + MobileFaceNet TFLite)

## Run the backend
```bash
cd backend
cp .env.example .env        # set DATABASE_URL, JWT_SECRET, ERP_BASE_URL, ERP_API_KEY
npm install
npx prisma db push
npm run dev                 # http://localhost:4000
npm test                    # end-to-end smoke tests (own in-memory database and a stand-in ERP; touches nothing real)
```
There are no local accounts or demo data. Everyone signs in through the main ERP; employees appear in the app the first time they sign in.

## Run the app
```bash
cd mobile
flutter run                 # emulator: server defaults to http://10.0.2.2:4000/api
```
The server address is fixed when the app is built: `flutter run --dart-define=API_BASE=http://<your-computer-LAN-IP>:4000/api` (over USB: `adb reverse tcp:4000 tcp:4000` and `http://localhost:4000/api`).
Use HTTPS in production (cleartext is enabled only for development).

## Sign-in: main ERP only
`ERP_BASE_URL` and `ERP_API_KEY` must be set on the server. Users sign in through the ERP (`POST /api/external/v1/auth/login`,
`GET /api/external/v1/auth/validate`, header `X-API-Key`). The ERP token is kept encrypted on the server, checked on every request
(remembered for 60 s), and sessions last as long as the ERP token (1 hour). `admin`/`owner` become the Owner; `manager`/`staff` are employees.
The ERP must allow this server's IP address. If the ERP is unreachable nobody can sign in (there is no backup account).

## Copying attendance into the ERP's MySQL table
Attendance is always saved first in this app's MongoDB (`Attendance`). If `ERP_DB_HOST` is set, a job (once a night at 00:10 organisation time by default, change with `ERP_SYNC_CRON`, or `POST /api/owner/erp-sync/run`)
copies each **finished** day (yesterday and earlier, at 00:10 org time) into the ERP table `ERP_DB_TABLE`, one row per employee per day. Changed days are updated
(version number), failed rows are retried (max 10 attempts); `GET /api/owner/erp-sync` shows the status. The ERP employee id must be numeric.
Set `ERP_DB_HOST/PORT/NAME/USER/PASSWORD/TABLE` (and `ERP_DB_SSL=true`, `ERP_DATETIME_TZ`) in the server environment.

## App download page and in-app updates
Push a tag `vX.Y.Z` (same as `version:` in `mobile/pubspec.yaml`) and the GitHub Action publishes a signed APK as a Release.
With `GITHUB_REPO` (and `GITHUB_TOKEN` if private) set on the server, `/download` lists the two newest versions for users, and the app offers the update itself.

## Rules implemented
- One office location + radius (default 100 m, adjustable); GPS verified on the server too
- Mock GPS blocked; weak GPS (> max error) asks to retry
- Face: on-device match + liveness (blink), server re-verifies the embedding; face change -> request owner reset
- Late = punch in after start + grace; Early exit = punch out before end; no punch in on a working day = ABSENT (nightly 23:55 job)
- Punch out is never auto-closed; missing punch-outs show in reports
- Offline punches are queued on the phone and synced later (idempotent, rejects shown to the user)
- Owner can add/correct attendance (reason required, audit logged); CSV export per month
