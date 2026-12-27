#!/usr/bin/env bash
# Run as root on the server from a checkout of this repo. Safe to re-run to update.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in /etc/disco/env /etc/disco/fleet.json; do
  [ -f "$f" ] || { echo "missing $f (see .env.example and fleet.example.json)" >&2; exit 1; }
done
chmod 640 /etc/disco/env && chown root:disco /etc/disco/env
docker build -t disco-pi -f deploy/Dockerfile.pi deploy
rsync -a --delete --exclude node_modules --exclude .git --exclude data ./ /opt/disco/
chown -R disco:disco /opt/disco
cd /opt/disco
sudo -u disco -H env HOME=/opt/disco CI=true pnpm install --frozen-lockfile
sudo -u disco -H env HOME=/opt/disco pnpm build
sudo -u disco -H env HOME=/opt/disco CI=true pnpm prune --prod -r
install -m 644 deploy/disco.service /etc/systemd/system/disco.service
systemctl daemon-reload
systemctl enable disco
systemctl restart disco
systemctl --no-pager status disco | head -5
