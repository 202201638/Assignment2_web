# Hybrid Ephemeral Messenger (Assignment #2)

Stack: **Next.js**, **Express**, **MongoDB**, **Redis**, **Firebase Auth**, **Socket.io**. Optional: **Twilio Verify** (MFA bonus).

## Quick start

1. Start databases (Redis must publish keyspace events — included in `docker-compose.yml`):

   ```bash
   docker compose up -d
   ```

2. **Server**
   - Copy `server/env.sample` to `server/.env` and set `FIREBASE_SERVICE_ACCOUNT_JSON` (full service account JSON as a single line) or use `GOOGLE_APPLICATION_CREDENTIALS` pointing to a file.
   - `CHAT_TTL_SECONDS` controls conversation TTL (default 120). After this many seconds **without new messages**, Redis expires the list; the UI receives a wipe event when keyspace notifications are enabled.

   Default **PORT** is `4000` in code; your `server/.env` may use `5000`. Match **`NEXT_PUBLIC_API_URL`** in the web app to the same host/port (e.g. `http://localhost:5000`).

   ```bash
   cd server && npm install && npm run dev
   ```

3. **Web**
   - Copy `web/env.example` (or `web/env.sample`) to `web/.env.local` and adjust `NEXT_PUBLIC_API_URL` / `NEXT_PUBLIC_CHAT_SECRET` if needed. Firebase web keys are already filled in `web/env.example`.

   ```bash
   cd web && npm install && npm run dev
   ```

4. Open `http://localhost:3000`, sign in with Google (`signInWithPopup`), pick another user in the directory, chat in the left pane, watch **System pulse** on the right.

## Bonuses implemented

- **Read-once:** `POST /api/chat/:peerUid/read-once` uses Redis `MULTI` / `EXEC` (`LINDEX` + `LPOP`). Button **read-once** in the UI.
- **Burn-on-disconnect:** `presence:{uid}` is deleted on socket disconnect; others see **offline** immediately.
- **Encrypted payloads:** Optional checkbox; AES-GCM on the client; Redis stores ciphertext.
- **Twilio MFA:** Set `MFA_ENABLED=true` and Twilio env vars; after Google login the app prompts for SMS code. Use a [Twilio Verify](https://www.twilio.com/docs/verify) service and a trial-verified number.

## Compliance

- Do not commit real Twilio or Firebase secrets; use `.env` / `.env.local` only.
