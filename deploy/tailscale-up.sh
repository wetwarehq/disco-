#!/usr/bin/env bash
# Join this host to a Tailscale tailnet. Run by disco-tailscale.service (oneshot, as root).
# No-op unless TAILSCALE_AUTH_KEY is set, so a host that has not opted in is unchanged.
# Safe to re-run: exits early once tailscale reports BackendState=Running.
set -euo pipefail

KEY="${TAILSCALE_AUTH_KEY:-}"
if [ -z "$KEY" ]; then
  echo "disco-tailscale: TAILSCALE_AUTH_KEY unset; skipping (set it in /etc/disco/tailscale.env to join a tailnet)"
  exit 0
fi
if ! command -v tailscale >/dev/null 2>&1; then
  echo "disco-tailscale: tailscale is not installed; see deploy/tailscale.md" >&2
  exit 1
fi

systemctl enable --now tailscaled

if tailscale status --json 2>/dev/null | grep -q '"BackendState": *"Running"'; then
  echo "disco-tailscale: already connected; nothing to do"
  exit 0
fi

args=(up "--authkey=${KEY}" --reset)
if [ -n "${TAILSCALE_HOSTNAME:-}" ]; then
  args+=("--hostname=${TAILSCALE_HOSTNAME}")
fi
if [ "${TAILSCALE_SSH:-1}" != "0" ]; then
  args+=(--ssh)
fi
# TAILSCALE_EXTRA_ARGS is intentionally word-split for extra operator flags (e.g. --advertise-tags=tag:server).
# shellcheck disable=SC2086
tailscale "${args[@]}" ${TAILSCALE_EXTRA_ARGS:-}
