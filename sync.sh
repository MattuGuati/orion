#!/bin/bash
# Sincroniza el repo con el código que está corriendo, SIN copiar secretos ni sesiones.
# Uso: bash sync.sh   (desde el directorio del repo)
set -e
REPO="$(cd "$(dirname "$0")" && pwd)"
AGENTE=/home/mpeirano/orion
WEB=/home/mpeirano/orion-web

EXCLUIR=(--exclude '.env' --exclude 'node_modules' --exclude 'wa-auth'
         --exclude '.venv-whisper' --exclude '__pycache__' --exclude '*.log' --exclude '.git')

rsync -a --delete "${EXCLUIR[@]}" "$AGENTE/agent/"  "$REPO/agent/"
rsync -a --delete "${EXCLUIR[@]}" "$AGENTE/brain/"  "$REPO/brain/"
rsync -a --delete "${EXCLUIR[@]}" "$AGENTE/db/"     "$REPO/db/"
rsync -a --delete "${EXCLUIR[@]}" "$AGENTE/assets/" "$REPO/assets/"
rsync -a --delete "${EXCLUIR[@]}" "$WEB/"           "$REPO/web/"

# Red de seguridad: si algún secreto se coló, cortamos antes de commitear
if grep -rlE "AAElERD[A-Za-z0-9]|sk-ant-[A-Za-z0-9]|GOCSPX-[A-Za-z0-9]" "$REPO" \
     --exclude-dir=.git --exclude-dir=node_modules 2>/dev/null | grep -q .; then
  echo "⛔ SE DETECTÓ UN SECRETO EN EL REPO — no commitear. Revisá:"
  grep -rlE "AAElERD[A-Za-z0-9]|sk-ant-[A-Za-z0-9]|GOCSPX-[A-Za-z0-9]" "$REPO" \
    --exclude-dir=.git --exclude-dir=node_modules
  exit 1
fi

echo "✅ Repo sincronizado y sin secretos."
