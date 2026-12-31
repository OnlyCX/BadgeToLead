#!/usr/bin/env bash
# BadgeToLead installer for a fresh Debian or Ubuntu server. Can be run again at any time.
# Unattended: set BADGETOLEAD_LANG, BADGETOLEAD_DOMAIN, BADGETOLEAD_EMAIL, BADGETOLEAD_WHISPER=y|n, BADGETOLEAD_FIREWALL=y|n
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

ui=${BADGETOLEAD_LANG:-}
t() { if [ "$ui" = en ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say() { t "$1" "$2"; echo; }
step() { printf '\n\033[1m%s\033[0m\n' "$(t "$1" "$2")"; }
die() { printf '\n\033[31m%s\033[0m\n' "$(t "$1" "$2")" >&2; exit 1; }

# ask <variable> <question> <default>: an already set variable is not asked for.
ask() {
  local answer
  if [ -n "${!1:-}" ]; then return; fi
  { : </dev/tty; } 2>/dev/null || die "Kein Terminal. Bitte $1 setzen." "No terminal. Please set $1."
  read -rp "$2${3:+ [$3]}: " answer </dev/tty
  printf -v "$1" '%s' "${answer:-$3}"
}
yes_no() { case "${1,,}" in j | ja | y | yes) return 0 ;; *) return 1 ;; esac; }
setting() { [ -f .env ] && sed -n "s/^$1=//p" .env || true; }

if [ -z "$ui" ]; then ask ui 'Sprache / Language (de/en)' de; fi

# ---- 1. Does this server fit? ----
[ "$(id -u)" = 0 ] || die "Bitte als root starten: sudo ./install.sh" "Please run as root: sudo ./install.sh"
# shellcheck disable=SC1091
. /etc/os-release
case "$ID" in debian | ubuntu) ;; *) die "BadgeToLead unterstützt Debian und Ubuntu. Gefunden: $PRETTY_NAME" "BadgeToLead supports Debian and Ubuntu. Found: $PRETTY_NAME" ;; esac
memory=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
disk=$(df -Pm . | awk 'NR == 2 {print $4}')
[ "$memory" -ge 900 ] || die "Mindestens 1 GB Arbeitsspeicher nötig, gefunden: $memory MB." "At least 1 GB of memory is needed, found: $memory MB."
[ "$disk" -ge 6000 ] || die "Mindestens 6 GB freier Speicherplatz nötig, gefunden: $disk MB." "At least 6 GB of free disk space is needed, found: $disk MB."
running=$(command -v docker >/dev/null && docker compose ps -q caddy 2>/dev/null || true)
if [ -z "$running" ]; then
  busy=$(ss -Hltnp '( sport = :80 or sport = :443 )' || true)
  [ -z "$busy" ] || die "Port 80 oder 443 ist schon belegt:"$'\n'"$busy" "Port 80 or 443 is already in use:"$'\n'"$busy"
fi

# ---- 2. Questions ----
step "Willkommen bei BadgeToLead" "Welcome to BadgeToLead"
say "$PRETTY_NAME, $memory MB Arbeitsspeicher, $disk MB frei." "$PRETTY_NAME, $memory MB of memory, $disk MB free."
domain=${BADGETOLEAD_DOMAIN:-}
while :; do
  ask domain "$(t 'Domain, z. B. leads.example.com' 'Domain, e.g. leads.example.com')" "$(setting DOMAIN)"
  domain=${domain,,}
  [[ $domain =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$ ]] && break
  [ -z "${BADGETOLEAD_DOMAIN:-}" ] || die "Ungültige Domain." "Invalid domain."
  say "Bitte nur den Namen, ohne https:// und ohne Pfad." "Only the name please, without https:// or a path."
  domain=
done
old_domain=$(setting DOMAIN)
if [ -n "$old_domain" ] && [ "$old_domain" != "$domain" ]; then
  say "Achtung: Passkeys gelten nur für $old_domain. Mit der neuen Domain braucht jeder Nutzer einen neuen Link." "Note: passkeys only work for $old_domain. With the new domain every user needs a new link."
fi
email=${BADGETOLEAD_EMAIL:-}
while :; do
  ask email "$(t "E-Mail für Let's Encrypt (nur für Zertifikatswarnungen)" "Email for Let's Encrypt (certificate warnings only)")" "$(setting ACME_EMAIL)"
  [[ $email =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] && break
  [ -z "${BADGETOLEAD_EMAIL:-}" ] || die "Ungültige E-Mail-Adresse." "Invalid email address."
  say "Das ist keine E-Mail-Adresse." "That is not an email address."
  email=
done
suggest=n
[ "$memory" -lt 3500 ] || suggest=$(t j y)
case "$(setting COMPOSE_PROFILES)" in whisper) suggest=$(t j y) ;; *) [ ! -f .env ] || suggest=n ;; esac
whisper=${BADGETOLEAD_WHISPER:-}
ask whisper "$(t 'Spracherkennung (Whisper) auf diesem Server? Braucht 4 GB Arbeitsspeicher (j/n)' 'Speech recognition (Whisper) on this server? Needs 4 GB of memory (y/n)')" "$suggest"
firewall=${BADGETOLEAD_FIREWALL:-}
ask firewall "$(t 'Firewall einrichten (nur SSH, 80 und 443 offen)? (j/n)' 'Set up the firewall (only SSH, 80 and 443 open)? (y/n)')" "$(t j y)"

# ---- 3. Does the domain point here? ----
step "Domain prüfen" "Checking the domain"
while :; do
  own=$(ip -o addr show scope global | awk '$2 !~ /^(docker|br-|veth)/ {split($4, a, "/"); print a[1]}')
  found=$(getent ahosts "$domain" | awk '{print $1}' | sort -u || true)
  wrong=$(grep -vxF "$own" <<<"$found" || true)
  if [ -n "$found" ] && [ -z "$wrong" ]; then
    say "$domain zeigt auf diesen Server." "$domain points to this server."
    break
  fi
  say "Adressen dieses Servers: $(xargs <<<"$own")" "Addresses of this server: $(xargs <<<"$own")"
  if [ -z "$found" ]; then say "$domain hat noch keinen DNS-Eintrag." "$domain has no DNS record yet."
  else say "$domain zeigt (auch) woandershin: $(xargs <<<"$wrong")" "$domain (also) points elsewhere: $(xargs <<<"$wrong")"; fi
  say "Lege beim Domain-Anbieter einen A-Eintrag (IPv4) auf diesen Server an. Ein AAAA-Eintrag (IPv6) muss ebenfalls hierher zeigen oder weg." "Create an A record (IPv4) for this server at your domain provider. An AAAA record (IPv6) must point here too, or be removed."
  next=${BADGETOLEAD_SKIP_DNS:+w}
  ask next "$(t 'Enter = noch einmal prüfen, w = trotzdem weiter, q = abbrechen' 'Enter = check again, w = continue anyway, q = quit')" ""
  case "$next" in w) break ;; q) exit 1 ;; esac
done

# ---- 4. Software ----
step "Docker und Sicherheitsupdates" "Docker and security updates"
export DEBIAN_FRONTEND=noninteractive
quiet() { local log; log=$(mktemp); if ! "$@" >"$log" 2>&1; then tail -30 "$log" >&2; rm -f "$log"; die "Fehlgeschlagen: $*" "Failed: $*"; fi; rm -f "$log"; }
packages=(ca-certificates curl openssl unattended-upgrades)
if yes_no "$firewall"; then packages+=(ufw); fi
quiet apt-get update
quiet apt-get install -y --no-install-recommends "${packages[@]}"
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' >/etc/apt/apt.conf.d/20auto-upgrades
if ! docker compose version >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  quiet curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID ${VERSION_CODENAME} stable" >/etc/apt/sources.list.d/docker.list
  quiet apt-get update
  quiet apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
quiet systemctl enable --now docker
say "Bereit." "Ready."

if yes_no "$firewall"; then
  step "Firewall" "Firewall"
  # Never lock out the person who is installing: every port SSH listens on and the one in use now stay open.
  config=$(sshd -T 2>/dev/null || /usr/sbin/sshd -T 2>/dev/null || true)
  ports=$(
    awk '$1 == "port" {print $2} $1 == "listenaddress" {n = split($2, a, ":"); print a[n]}' <<<"$config"
    systemctl show ssh.socket -p Listen 2>/dev/null | grep -oE ':[0-9]+ ' | tr -d ': ' || true
    ss -Htlnp 2>/dev/null | awk '/"sshd/ {n = split($4, a, ":"); print a[n]}' || true
    # sudo hides SSH_CONNECTION, the open connection itself is still visible.
    ss -Htnp state established 2>/dev/null | awk '/"sshd/ {n = split($3, a, ":"); print a[n]}' || true
    awk '{print $4}' <<<"${SSH_CONNECTION:-}"
  )
  ports=$(grep -xE '[0-9]+' <<<"$ports" | sort -un | xargs || true)
  if [ -z "$ports" ]; then ports=22; fi
  for port in $ports; do quiet ufw allow "$port/tcp"; done
  for rule in 80/tcp 443/tcp 443/udp; do quiet ufw allow "$rule"; done
  quiet ufw --force enable
  say "Offen: SSH ($ports), 80, 443." "Open: SSH ($ports), 80, 443."
fi

# ---- 5. Settings. The key is created once and never changed. ----
umask 077
key=$(setting BADGETOLEAD_SECRET_KEY)
if [ -z "$key" ]; then
  [ ! -e data/badgetolead.db ] || die "Es gibt Daten, aber die Datei .env mit dem Schlüssel fehlt. Bitte aus der Sicherung zurückholen." "There is data, but the .env file with its key is missing. Please bring it back from a backup."
  key=$(openssl rand -base64 32)
fi
{
  echo "DOMAIN=$domain"
  echo "ACME_EMAIL=$email"
  echo "BADGETOLEAD_SECRET_KEY=$key"
  if yes_no "$whisper"; then
    echo "COMPOSE_PROFILES=whisper"
    echo "BADGETOLEAD_WHISPER_URL=http://whisper:8000/v1"
  fi
} >.env.new
mv .env.new .env
install -d -m 700 -o 10001 -g 10001 data
chmod 644 deploy/Caddyfile
chmod 755 scripts/badgetolead
ln -sf "$PWD/scripts/badgetolead" /usr/local/bin/badgetolead

# ---- 6. Build and start ----
step "BadgeToLead bauen und starten" "Building and starting BadgeToLead"
if yes_no "$whisper"; then say "Das dauert ein paar Minuten, vor allem die Spracherkennung." "This takes a few minutes, mostly for speech recognition."; else say "Das dauert ein bis drei Minuten." "This takes one to three minutes."; fi
yes_no "$whisper" || docker compose --profile whisper rm -sf whisper >/dev/null 2>&1 || true
quiet docker compose build
quiet docker compose up -d --wait --remove-orphans

step "Zertifikat holen" "Getting the certificate"
ready=
for _ in $(seq "${BADGETOLEAD_CERT_TRIES:-45}"); do
  if curl -fsS -m 5 -o /dev/null --resolve "$domain:443:127.0.0.1" "https://$domain/api/health" 2>/dev/null; then ready=1; break; fi
  sleep 2
done
if [ -n "$ready" ]; then say "https://$domain ist verschlüsselt erreichbar." "https://$domain is up and encrypted."
else
  say "Noch kein gültiges Zertifikat. Meist zeigt die Domain noch nicht hierher, oder eine Firewall beim Anbieter sperrt Port 80/443." "No valid certificate yet. Usually the domain does not point here yet, or a firewall at the provider blocks port 80/443."
  say "Caddy versucht es von selbst weiter. Details: badgetolead logs caddy" "Caddy keeps trying by itself. Details: badgetolead logs caddy"
fi

if link=$(scripts/badgetolead setup-link 2>/dev/null); then
  step "Fertig. Öffne diesen Link und lege den Admin an:" "Done. Open this link and create the admin:"
  echo "$link"
  say "Er gilt 30 Minuten und nur einmal. Einen neuen gibt es mit: badgetolead setup-link" "It works once, for 30 minutes. For a new one run: badgetolead setup-link"
else
  step "Fertig. BadgeToLead läuft unter https://$domain" "Done. BadgeToLead is running at https://$domain"
fi
say "Weitere Befehle: badgetolead help" "More commands: badgetolead help"
