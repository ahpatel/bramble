#!/usr/bin/env bash
# Starts the image tagged smoke:test and waits for it to answer on $PORT at $HEALTH, as the server
# images workflow does before publishing (.github/workflows/server-images.yml).
set -euo pipefail
: "${PORT:?}" "${HEALTH:?}"
docker run -d --name smoke -p "$PORT:$PORT" smoke:test >/dev/null
trap 'docker rm -f smoke >/dev/null' EXIT
for _ in $(seq 1 30); do
	if curl -fs "http://127.0.0.1:$PORT$HEALTH" >/dev/null; then
		echo "answered on $HEALTH"
		exit 0
	fi
	sleep 1
done
docker logs smoke
echo "::error::the image never answered on $HEALTH"
exit 1
