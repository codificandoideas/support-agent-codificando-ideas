#!/usr/bin/env bash
# Agente falso: el agente real sobre una copia de tests/fixtures/sitio con un Ollama simulado (tests/fakeOllama.js).
# Para probar el portal de soporte y su puente sin gemma. Marcas: ver la tabla de abajo o deploy/api-tickets.md.
# Uso: AGENT_NOTIFY_URL=http://127.0.0.1:8787/avisos deploy/agente-falso.sh   (Ctrl+C para cerrar y borrar todo)
# Variables opcionales: AGENT_PORT (3100), FAKE_OLLAMA_PORT (11435), AGENT_TOKEN, AGENT_NOTIFY_SECRET,
# AGENT_NOTIFY_URL, AGENT_PENDING_TTL_MS (600000), FAKE_SLOW_MS (90000),
# AGENT_PUBLISH_CMD (vacía: modo piloto como el real, "Aprobar" y no publica; AGENT_PUBLISH_CMD=true simula publicar).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${AGENT_PORT:-3100}"
FAKE_PORT="${FAKE_OLLAMA_PORT:-11435}"
rand() { node -e 'console.log(require("node:crypto").randomBytes(18).toString("base64url"))'; }
TOKEN="${AGENT_TOKEN:-$(rand)}"
SECRET="${AGENT_NOTIFY_SECRET:-$(rand)}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/agente-falso-XXXXXX")"
PIDS=()
cleanup() { kill "${PIDS[@]}" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$TMP"; }
trap cleanup EXIT
trap 'exit 130' INT TERM

cp -r "$REPO/tests/fixtures/sitio" "$TMP/site"
git -C "$TMP/site" init -q -b main
git -C "$TMP/site" add -A
git -C "$TMP/site" -c user.name=falso -c user.email=falso@localhost commit -qm base

FAKE_SLOW_MS="${FAKE_SLOW_MS:-90000}" node "$REPO/tests/fakeOllama.js" "$FAKE_PORT" & PIDS+=($!)
AGENT_SITE_DIR="$TMP/site" AGENT_PREVIEW_DIR="$TMP/previews" AGENT_BACKUP_DIR="$TMP/backups" \
AGENT_SCREENSHOT_DIR="$TMP/screenshots" \
OLLAMA_URL="http://127.0.0.1:$FAKE_PORT/api/chat" OLLAMA_MODEL=fake \
AGENT_PORT="$PORT" AGENT_PUBLIC_URL="http://localhost:$PORT" AGENT_TOKEN="$TOKEN" \
AGENT_NOTIFY_URL="${AGENT_NOTIFY_URL:-}" AGENT_NOTIFY_SECRET="$SECRET" \
AGENT_PENDING_TTL_MS="${AGENT_PENDING_TTL_MS:-600000}" AGENT_MIN_FREE_BYTES=1 AGENT_PUBLISH_CMD="${AGENT_PUBLISH_CMD:-}" \
  node "$REPO/agente/server.js" & PIDS+=($!)

cat <<INFO

  Agente falso: http://localhost:$PORT   (sitio en $TMP/site)
  Token (Bearer):        $TOKEN
  Secreto de los avisos: $SECRET
  Avisos a:              ${AGENT_NOTIFY_URL:-(ninguno: exporta AGENT_NOTIFY_URL)}
  Publicar:              ${AGENT_PUBLISH_CMD:-(no: modo piloto, como el real; AGENT_PUBLISH_CMD=true simula publicar)}

  Pedido (sin comillas)                                         Resultado
  Cambia el título a Bienvenidos                                change.pending (vista previa; se puede aprobar)
  Cambia el título a Hola ZZYA                                  change.finished already_satisfied
  Cambia el título a Hola ZZIMPOSIBLE                           change.not_possible not_satisfied
  Cambia el título a Hola ZZROMPE                               change.failed
  Cambia el título a Hola ZZLENTO                               tarda FAKE_SLOW_MS; un segundo POST da 409 + Retry-After (luego change.pending)
  Mejora el sitio                                               change.needs_details
  Necesito cambiar una palabra                                  change.needs_details
  Change the title on the home page to Hello                    change.not_possible not_spanish
  Cambia el título a Hola y agrega una sección de testimonios   change.pending con limitations del pedido mixto

  Prueba: curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \\
            -d '{"instruction":"Cambia el título a Bienvenidos","ref":"T-1#1"}' http://localhost:$PORT/api/change

INFO
# Si cae cualquiera de los dos, el trap cierra el otro.
wait -n
