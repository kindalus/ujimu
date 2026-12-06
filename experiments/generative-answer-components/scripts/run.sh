#!/usr/bin/env bash
set -euo pipefail
trap 'podman rm -f ujimu-genui >/dev/null 2>&1 || true; rm -rf /root/genui.w.*' EXIT
for arm in base A B; do
  W=$(mktemp -d /root/genui.w.XXXX); chmod 700 $W
  mkdir -p $W/data $W/config
  cp -a /srv/ujimu/data/specialties /srv/ujimu/data/models $W/data/; mkdir -p $W/data/db $W/data/logs $W/data/pi
  sqlite3 /srv/ujimu/data/db/ujimu.sqlite ".backup '$W/data/db/ujimu.sqlite'"
  cp -a /srv/ujimu/config/. $W/config/; rm -f $W/config/*.bak.*
  if [ "$arm" != base ]; then for a in $W/data/specialties/*/AGENTS.md; do cat /root/genui-rules$arm.md >> $a; done; fi
  chown -R 999:999 $W/data $W/config
  grep -vE '^UJIMU_(TWILIO|OTP|PI_INGESTION_ENABLED|PI_CONVERSION_ENABLED)' /srv/ujimu/.env > $W/env
  printf 'UJIMU_PI_INGESTION_ENABLED=false\nUJIMU_PI_CONVERSION_ENABLED=false\n' >> $W/env; chmod 600 $W/env
  podman rm -f ujimu-genui >/dev/null 2>&1 || true
  podman run -d --name ujimu-genui --network ujimu --env-file $W/env -p 127.0.0.1:3098:3000 \
    -v $W/config:/home/ujimu/.config/ujimu:Z -v $W/data:/home/ujimu/.local/share/ujimu:Z localhost/ujimu:latest >/dev/null
  for i in $(seq 1 30); do curl -sf http://127.0.0.1:3098/healthz >/dev/null && break; sleep 2; done
  python3 /root/genui-bench.py http://127.0.0.1:3098 $arm /root/genui-results.jsonl $W/data
  podman logs ujimu-genui 2>&1 | grep -iE '"level":"error"|\berror\b' | cut -c1-200 | sort | uniq -c | head -5 || true
  podman rm -f ujimu-genui >/dev/null; rm -rf $W
done
echo cleaned
