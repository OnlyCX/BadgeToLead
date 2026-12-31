# Architecture

```
phone / laptop ── HTTPS ──> Caddy ──> app (Node, SQLite, photos) ──> AI provider, company websites
                                       └──> whisper (optional, no internet)
```

| Folder | Content |
| --- | --- |
| `server/` | API, login, background jobs. Node runs the TypeScript directly, without a build step. |
| `server/ai/` | One file per provider, plus the prompts (`tasks.ts`) and the website reader (`website.ts`) |
| `web/` | The app (React), its offline store (`store.ts`) and texts in both languages (`i18n.ts`) |
| `deploy/`, `install.sh`, `scripts/badgetolead` | Server setup and operation |
| `test/` | Tests with a simulated AI and a software passkey |

## A lead's way

1. The phone shrinks the photo and stores photo, note and recording in IndexedDB. This always happens first, also online.
2. The queue uploads while the app is open. The phone creates the lead's ID, so a repeated upload creates no duplicate.
3. The server queues jobs in SQLite: `extract` (read the photo, and the note if the photo leaves the name or the company open), `transcribe`, then `research`. They survive restarts and are retried with growing pauses. A lead that cannot be read stays usable and has a "try again" button.
4. Phones and laptops ask `/api/sync` regularly. It answers with the full state only when something changed.

A value someone typed is marked as manual, and the AI never overwrites it.

## More websites on the same server

Caddy decides by the name in the address, so other websites can share ports 80 and 443 with the app. Put a file such as `sites/example.caddy` next to `docker-compose.yml`:

```
www.example.com {
	root * /etc/caddy/sites/example
	file_server
}
```

The files go into `sites/example/`. Caddy can only read them and gets a certificate for the name. Then check and restart it: `docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile && docker compose restart caddy`.

## Decisions

- **SQLite instead of a database server:** one process, one file, simple backup. Enough for a team at a fair.
- **No background upload on iPhones:** iOS does not offer it to web apps. The upload runs when the app is opened or comes back online.
- **Contact details only from the photo or the note.** The note is sent to the AI only when the photo does not give a name and a company. What it adds is marked, because dictated names are easily misspelled. Research fills company fields only. Every value has a source link or is marked as estimated.
- **Two ways of research:** the provider's web search, or BadgeToLead reads the company website and imprint itself, for providers without a search.
- **Whisper is built from source,** because the official image does not run on Arm servers.

## Security

- **Login:** passkeys only. Every route is closed unless it is explicitly marked as public. One-time links are stored as hashes; the token is in the part after `#`, which browsers do not send, so it is in no log.
- **Sessions:** `__Host-` cookie, HttpOnly, SameSite; only a hash is in the database. Writing requests need the right `Origin`. Inviting people and changing passkeys needs a recent login.
- **API keys:** AES-256-GCM with the key from `.env`. The browser only learns whether a key exists. Changing a provider's address to another host drops the key, so it cannot be sent somewhere else.
- **Photos and recordings:** behind the login, `no-store`, never in the offline cache. Every photo is decoded and written again, which removes location data and anything hidden in the file.
- **Hostile badges and websites:** the prompts treat their text as data, the answers have to fit a fixed schema, and the AI has no tools except web search. The website reader only contacts public addresses on the standard ports, checks every redirect and connects to exactly the address it checked.
- **Browser:** the content security policy allows only the app's own files. CSV cells that look like formulas are defused.
- **Containers:** not root, read-only, without Linux capabilities (Caddy has one, for ports 80 and 443). Only Caddy is reachable. Whisper has no internet.

Known limits: all users see all leads. Leads waiting on a phone are only as safe as the phone's lock. Whoever is root on the server can read everything.
