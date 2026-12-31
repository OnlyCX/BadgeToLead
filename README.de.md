<img src="web/public/icon.svg" width="72" alt="">

# BadgeToLead

Leads auf der Messe erfassen: Namensschild fotografieren, einsprechen oder selbst eintragen, kurz notieren, fertig. BadgeToLead liest Name, Firma und Kontakt vom Foto und ergänzt Branche, Größe und Standort, jeweils mit Quelle oder als „geschätzt“ markiert.

[English version](README.md)

<p>
  <img src="docs/images/list.png" width="190" alt="Liste der Leads">
  <img src="docs/images/capture.png" width="190" alt="Lead erfassen">
  <img src="docs/images/lead.png" width="190" alt="Ein Lead mit Quellen">
</p>

![Übersicht am Laptop](docs/images/board.png)

- **Läuft auf dem eigenen Server.** Ein kleiner VPS reicht.
- **Funktioniert ohne Netz.** Leads bleiben auf dem Handy und werden hochgeladen, sobald wieder Netz da ist und die App offen ist.
- **Notizen einsprechen.** Whisper auf dem eigenen Server oder Deepgram.
- **KI nach Wahl.** Anthropic oder alles mit OpenAI-Schnittstelle, zum Beispiel OpenAI, Hetzner oder Ollama.
- **Anmeldung mit Passkey.** Keine Passwörter. Der Admin lädt per Einmal-Link ein.
- Mehrere Messen, CSV-Export, Deutsch und Englisch.

## Installieren

Du brauchst:

- einen frischen Server mit Debian oder Ubuntu. 2 GB Arbeitsspeicher reichen, mit Whisper 4 GB.
- eine Domain oder Subdomain, deren DNS-Eintrag (A, und falls vorhanden AAAA) auf den Server zeigt.
- einen API-Key bei einem KI-Anbieter.

Führe auf dem Server als root aus:

```bash
apt-get update && apt-get install -y git
git clone https://github.com/OnlyCX/BadgeToLead.git /opt/badgetolead
cd /opt/badgetolead
./install.sh
```

Das Skript fragt nach Domain und E-Mail, installiert Docker, richtet die Firewall ein und startet BadgeToLead. Caddy holt das Let's-Encrypt-Zertifikat und erneuert es selbst. Am Ende steht ein Einmal-Link. Damit legst du den Admin an und trägst den API-Key ein.

Nutzt du zusätzlich die Hetzner Cloud Firewall, öffne dort TCP 22, 80 und 443 sowie UDP 443.

**Aufs Handy:** Adresse öffnen, anmelden, dann im Teilen-Menü „Zum Home-Bildschirm“ (iPhone) oder im Browser-Menü „App installieren“ (Android). Auf dem iPhone hat die App vom Home-Bildschirm einen eigenen Speicher: Erfasse Leads immer dort und nicht mal so, mal so.

## Betrieb

| Befehl | Wirkung |
| --- | --- |
| `badgetolead status` | Was läuft, Adresse, Speicherplatz |
| `badgetolead update` | Backup, neue Version, Neustart |
| `badgetolead backup [Ordner]` | Alles in eine Datei |
| `badgetolead restore <Datei>` | Backup zurückspielen |
| `badgetolead admin-link [Name]` | Neuer Link, wenn ein Admin seinen Passkey verloren hat |
| `badgetolead logs [Dienst]` | Protokolle ansehen |

Ein Backup enthält alle Leads und den Schlüssel, mit dem die API-Keys verschlüsselt sind. Bewahre es entsprechend sicher auf, und zwar nicht nur auf demselben Server. `badgetolead update` legt seine Backups in `backups/auto` ab und löscht sie nach 30 Tagen. Alles andere (`backups`, `data-before-restore-…`) bleibt liegen: Lösche es selbst, sonst bleiben darin auch gelöschte Leads und Fotos erhalten.

Führe `badgetolead update` etwa einmal im Monat aus. Das Betriebssystem holt seine Sicherheitsupdates selbst, die Container nicht. Liegt der Ordner als Git-Kopie vor, holt der Befehl auch die neue BadgeToLead-Version. Sonst kopiere sie vorher über den alten Ordner, ohne `.env` und `data` anzufassen.

Eine andere Domain macht alle Passkeys ungültig. Danach braucht jeder Nutzer einen neuen Link.

## Datenschutz

Kein Rechtsrat, nur was technisch passiert:

- Fotos gehen an den gewählten KI-Anbieter. Für die Firmenrecherche gehen Firmenname und Domain hinaus. **Eine Notiz geht nur an die KI, wenn sie gebraucht wird:** wenn es kein Foto gibt oder darauf Name oder Firma fehlt. Dann geht die ganze Notiz an den Anbieter, der auch die Fotos liest. Mit Deepgram gehen Sprachaufnahmen an Deepgram, mit Whisper bleiben sie auf dem Server.
- Mit dem KI-Anbieter, gegebenenfalls Deepgram, und dem Hoster brauchst du einen Vertrag zur Auftragsverarbeitung (AVV).
- Sag den Leuten, dass du ihre Daten erfasst und wofür.
- Fotos werden nach 90 Tagen gelöscht (einstellbar), Sprachaufnahmen direkt nach der Umwandlung. Leads bleiben, bis jemand sie löscht.
- Die App lädt nichts von fremden Servern, auch keine Schriften.

## Entwickeln

Node 24 oder neuer.

```bash
npm install && npm run build && npm run demo
```

Das startet BadgeToLead mit erfundenen Leads und einer simulierten KI und zeigt den Einrichtungs-Link. `./scripts/check.sh` prüft Typen und Tests. Aufbau und Entscheidungen: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Lizenz

Copyright © 2026 OnlyCX GmbH. Lizenz: [AGPL-3.0](LICENSE). Wer BadgeToLead verändert und anderen über das Netz anbietet, muss ihnen den Quellcode anbieten. Fremdlizenzen: [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md).
