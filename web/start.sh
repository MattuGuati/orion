#!/bin/bash
# Arranca la web de Orion desacoplada de la sesión SSH.
cd /home/mpeirano/orion-web || exit 1
for p in $(pgrep -f "node server.js"); do
  [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "/home/mpeirano/orion-web" ] && kill "$p" 2>/dev/null
done
sleep 2
setsid node server.js > /tmp/orion-web.log 2>&1 < /dev/null &
disown
sleep 4
echo "--- log ---"; tail -8 /tmp/orion-web.log
echo "--- health ---"; curl -s --max-time 5 localhost:3002/api/health || echo "(no responde)"
