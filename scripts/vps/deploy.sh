#!/bin/bash
# Actualiza el VPS con lo último de GitHub (master) y reinicia la app.
#
#   bash /root/whatsapp-broadcast/scripts/vps/deploy.sh            # normal
#   bash /root/whatsapp-broadcast/scripts/vps/deploy.sh --forzar   # descarta cambios hechos a mano en el VPS
#
# Regla: el código se cambia SOLO en el PC y llega por git. Si alguien editó
# archivos directo en el servidor, este script NO los pierde: guarda una copia
# (.patch) en /root/backups-deploy-FECHA antes de tocar nada.
#  - Si esos cambios ya están en GitHub (lo normal: se arregló en caliente y
#    después se subió igual desde el PC), se descartan solos.
#  - Si son distintos, se detiene para que los revises; con --forzar sigue.
# No toca data.db, .env, uploads ni node_modules (están en .gitignore).
set -euo pipefail

APP=whatsapp-broadcast
RAMA=master
cd "$(dirname "$0")/../.."

FORZAR=0
[ "${1:-}" = "--forzar" ] && FORZAR=1

echo "==> Trayendo cambios de GitHub…"
git fetch --quiet origin "$RAMA"

if [ "$(git rev-parse HEAD)" = "$(git rev-parse "origin/$RAMA")" ] && git diff --quiet HEAD; then
  echo "Ya estás en la última versión ($(git log --oneline -1))."
  exit 0
fi

# ---- Cambios hechos a mano en el servidor ----
if ! git diff --quiet HEAD; then
  DEST="/root/backups-deploy-$(date +%F-%H%M%S)"
  mkdir -p "$DEST"
  git diff HEAD > "$DEST/cambios-locales.patch"
  git status --short > "$DEST/status.txt"
  ARCHIVOS=$(git diff --name-only HEAD)
  echo "⚠  Había archivos editados directo en el servidor:"
  echo "$ARCHIVOS" | sed 's/^/     /'
  echo "   Copia de seguridad: $DEST/cambios-locales.patch"

  # ¿Quedan iguales a como vienen de GitHub? Entonces no se pierde nada.
  if git diff --quiet "origin/$RAMA" -- $ARCHIVOS; then
    echo "   Son idénticos a la versión de GitHub: se descartan sin pérdida."
  elif [ "$FORZAR" = 1 ]; then
    echo "   Son DISTINTOS a GitHub, pero usaste --forzar: se descartan (quedan en el .patch)."
  else
    echo
    echo "✋ Son DISTINTOS a lo que hay en GitHub. No se actualizó nada."
    echo "   1) Revisa las diferencias:  git diff origin/$RAMA -- $(echo $ARCHIVOS)"
    echo "   2) Si algo sirve, pásalo al PC, haz commit y push."
    echo "   3) Luego corre de nuevo:     bash $0 --forzar"
    exit 1
  fi
fi

# ---- Actualizar ----
ANTES=$(git rev-parse HEAD)
git reset --quiet --hard "origin/$RAMA"
echo "==> Código actualizado: $(git log --oneline -1)"
git log --oneline "$ANTES..HEAD" | sed 's/^/     /'

if git diff --name-only "$ANTES" HEAD | grep -qE '^package(-lock)?\.json$'; then
  echo "==> Cambiaron las dependencias: npm ci…"
  npm ci --omit=dev
fi

echo "==> Reiniciando $APP…"
pm2 restart "$APP" --update-env >/dev/null
sleep 3
if curl -fsS -o /dev/null "http://localhost:${PORT:-4100}/login.html"; then
  echo "✅ Listo: la app responde."
else
  echo "❌ La app no responde. Revisa: pm2 logs $APP --lines 50"
  exit 1
fi
