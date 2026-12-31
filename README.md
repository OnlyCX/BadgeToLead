<img src="web/public/icon.svg" width="72" alt="">

# BadgeToLead

Lead capture for trade fairs: photograph the badge, say who it was or type it in, add a short note, done. BadgeToLead reads name, company and contact details from the photo and adds industry, size and location, each with its source or marked as "estimated".

[Deutsche Version](README.de.md)

<p>
  <img src="docs/images/list.png" width="190" alt="List of leads">
  <img src="docs/images/capture.png" width="190" alt="Capturing a lead">
  <img src="docs/images/lead.png" width="190" alt="A lead with its sources">
</p>

![Overview on a laptop](docs/images/board.png)

- **Runs on your own server.** A small VPS is enough.
- **Works offline.** Leads stay on the phone and are uploaded once there is a connection and the app is open.
- **Spoken notes.** Whisper on your own server, or Deepgram.
- **Your choice of AI.** Anthropic, or anything that speaks the OpenAI API, such as OpenAI, Hetzner or Ollama.
- **Passkey login.** No passwords. The admin invites people with one-time links.
- Several events, CSV export, German and English.

## Install

You need:

- a fresh Debian or Ubuntu server. 2 GB of memory is enough, 4 GB with Whisper.
- a domain or subdomain whose DNS record (A, and AAAA if there is one) points to the server.
- an API key from an AI provider.

Run on the server as root:

```bash
apt-get update && apt-get install -y git
git clone https://github.com/OnlyCX/BadgeToLead.git /opt/badgetolead
cd /opt/badgetolead
./install.sh
```

The script asks for the domain and an email address, installs Docker, sets up the firewall and starts BadgeToLead. Caddy gets the Let's Encrypt certificate and renews it. At the end you get a one-time link to create the admin and enter the API key.

If you also use a firewall at your provider, open TCP 22, 80 and 443 and UDP 443 there.

**On the phone:** open the address, sign in, then choose "Add to Home Screen" (iPhone) or "Install app" (Android). On iPhones the Home Screen app has its own storage, so always capture leads there.

## Operate

| Command | What it does |
| --- | --- |
| `badgetolead status` | What is running, address, disk use |
| `badgetolead update` | Backup, new version, restart |
| `badgetolead backup [folder]` | Everything in one file |
| `badgetolead restore <file>` | Bring a backup back |
| `badgetolead admin-link [name]` | New link for an admin who lost their passkey |
| `badgetolead logs [service]` | Follow the logs |

A backup contains all leads and the key that encrypts the API keys. Keep it safe, and not only on the same server. `badgetolead update` keeps its backups in `backups/auto` and deletes them after 30 days. Everything else (`backups`, `data-before-restore-…`) stays until you delete it, including leads and photos that were deleted since.

Run `badgetolead update` about once a month. The operating system installs its security updates by itself, the containers do not. In a git checkout the command also fetches the new BadgeToLead version. Otherwise copy it over the old folder first, leaving `.env` and `data` alone.

Changing the domain invalidates all passkeys. Every user then needs a new link.

## Privacy

Not legal advice, just what happens technically:

- Photos go to the AI provider you choose. Company research sends the company name and domain. **A note only goes to the AI when it is needed:** when there is no photo, or the photo lacks the name or the company. Then the whole note is sent to the provider that also reads the photos. With Deepgram, recordings go to Deepgram. With Whisper they stay on the server.
- You need a data processing agreement with the AI provider, the hoster and, if used, Deepgram.
- Tell people that you record their data and why.
- Photos are deleted after 90 days (adjustable), recordings right after transcription. Leads stay until someone deletes them.
- The app loads nothing from other servers, not even fonts.

## Develop

Node 24 or newer.

```bash
npm install && npm run build && npm run demo
```

This starts BadgeToLead with made-up leads and a simulated AI and prints the setup link. `./scripts/check.sh` runs type checks and tests. Structure and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

Copyright © 2026 OnlyCX GmbH. License: [AGPL-3.0](LICENSE). If you change BadgeToLead and offer it to others over a network, you have to offer them the source. Third-party licenses: [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md).
