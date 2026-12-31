#!/usr/bin/env bash
# Run as root on the server from a checkout of this repo. Safe to re-run to update.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in /etc/disco/env /etc/disco/fleet.json; do
  [ -f "$f" ] || { echo "missing $f (see .env.example and fleet.example.json)" >&2; exit 1; }
done
chmod 640 /etc/disco/env && chown root:disco /etc/disco/env
docker build -t disco-pi -f deploy/Dockerfile.pi deploy
# Provision matching bore and sshx binaries onto the daemon host from the sandbox image.
_cid=$(docker create disco-pi)
docker cp "$_cid:/usr/local/bin/bore" /usr/local/bin/bore
docker cp "$_cid:/usr/local/bin/sshx" /usr/local/bin/sshx
docker rm "$_cid" >/dev/null
chmod 755 /usr/local/bin/bore /usr/local/bin/sshx
rsync -a --delete --exclude node_modules --exclude .git --exclude data --exclude vendor/ ./ /opt/disco/
chown -R disco:disco /opt/disco
WATER_SHA=f62ba697e7c4e2341e2cab87ca614f99a6f9ff2a971a68090655d5158e6bcde8
WATER_DIR=/opt/disco/vendor/water
mkdir -p /opt/disco/vendor
if [ -d "$WATER_DIR/.git" ]; then
  if [ "$(git -c safe.directory="$WATER_DIR" -C "$WATER_DIR" rev-parse HEAD)" != "$WATER_SHA" ]; then
    [ -z "$(git -c safe.directory="$WATER_DIR" -C "$WATER_DIR" status --porcelain --untracked-files=all)" ] || {
      echo "water checkout has local changes: $WATER_DIR" >&2
      exit 1
    }
    git -c safe.directory="$WATER_DIR" -C "$WATER_DIR" fetch --depth 1 origin "$WATER_SHA"
    git -c safe.directory="$WATER_DIR" -C "$WATER_DIR" checkout --detach "$WATER_SHA"
  fi
elif [ -e "$WATER_DIR" ]; then
  echo "water path exists but is not a Git checkout: $WATER_DIR" >&2
  exit 1
else
  git -c safe.directory="$WATER_DIR" clone --no-checkout https://github.com/wetwareorg/water.git "$WATER_DIR"
  git -c safe.directory="$WATER_DIR" -C "$WATER_DIR" checkout --detach "$WATER_SHA"
fi
chown -R root:root /opt/disco/vendor
chmod -R a-w /opt/disco/vendor
cd /opt/disco
sudo -u disco -H env HOME=/opt/disco CI=true pnpm install --frozen-lockfile
sudo -u disco -H env HOME=/opt/disco pnpm build
sudo -u disco -H env HOME=/opt/disco CI=true pnpm prune --prod
install -m 644 deploy/disco.service /etc/systemd/system/disco.service
if [ -f /etc/disco/deploy_key ]; then
  install -m 644 deploy/disco-autodeploy.service /etc/systemd/system/disco-autodeploy.service
  install -m 644 deploy/disco-autodeploy.timer /etc/systemd/system/disco-autodeploy.timer
  install -m 644 deploy/github_known_hosts /etc/disco/github_known_hosts
fi
if [ -f /etc/openbao/openbao.hcl ] && [ -x /usr/local/bin/bao ]; then
  install -m 644 deploy/disco-openbao.service /etc/systemd/system/disco-openbao.service
  systemctl daemon-reload
  systemctl enable disco-openbao
  systemctl restart disco-openbao
else
  systemctl daemon-reload
fi
if [ -f /etc/disco/deploy_key ]; then
  if [ -n "${DISCO_DEPLOY_REV:-}" ] && [ ! -f /var/lib/disco-autodeploy/deployed ]; then
    mkdir -p /var/lib/disco-autodeploy
    printf '%s\n' "$DISCO_DEPLOY_REV" > /var/lib/disco-autodeploy/deployed
  fi
  systemctl enable --now disco-autodeploy.timer
fi
# Optional Tailscale host join (deploy/tailscale.md): installs a gated oneshot unit only
# when the operator has provided TAILSCALE_AUTH_KEY. Nothing changes when unset.
if [ -f /etc/disco/tailscale.env ] || grep -qs '^TAILSCALE_AUTH_KEY=.' /etc/disco/env; then
  install -m 644 deploy/disco-tailscale.service /etc/systemd/system/disco-tailscale.service
  systemctl daemon-reload
  systemctl enable disco-tailscale
  systemctl start disco-tailscale || echo "tailscale join deferred; see journalctl -u disco-tailscale"
fi
if node -e "const c = JSON.parse(require('node:fs').readFileSync('/etc/disco/fleet.json', 'utf8')); process.exit(c.integrations?.host ? 0 : 1)" 2>/dev/null; then
  install -d -o root -g root -m 755 /usr/local/lib/disco-host
  install -o root -g root -m 644 deploy/host-runner.mjs /usr/local/lib/disco-host/host-runner.mjs
  install -m 644 deploy/disco-host.service /etc/systemd/system/disco-host.service
  systemctl daemon-reload
  systemctl enable --now disco-host
  systemctl restart disco-host
elif [ -f /etc/systemd/system/disco-host.service ]; then
  systemctl disable --now disco-host
  rm -f /etc/systemd/system/disco-host.service
  rm -rf /usr/local/lib/disco-host
  systemctl daemon-reload
fi
systemctl enable disco
systemctl restart disco
systemctl --no-pager status disco | head -5
