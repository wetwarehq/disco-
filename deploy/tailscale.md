# Tailscale host join (optional)

Lets the disco host join a Tailnet on deploy. Off by default: when
`TAILSCALE_AUTH_KEY` is unset, nothing is installed and nothing changes.

## What the deploy step does

`deploy/install.sh` installs and enables `disco-tailscale.service` (oneshot)
**only when** `/etc/disco/tailscale.env` exists or `/etc/disco/env` already
contains a non-empty `TAILSCALE_AUTH_KEY`. The unit runs
`/opt/disco/deploy/tailscale-up.sh`, which:

1. exits 0 immediately when `TAILSCALE_AUTH_KEY` is unset (gate);
2. enables and starts `tailscaled`;
3. exits 0 when the node is already connected (idempotent re-runs);
4. otherwise runs `tailscale up --authkey=$TAILSCALE_AUTH_KEY --ssh --reset`
   (plus `--hostname=$TAILSCALE_HOSTNAME` and `$TAILSCALE_EXTRA_ARGS` when set;
   set `TAILSCALE_SSH=0` to skip `--ssh`).

After rotating the auth key, re-join with `sudo systemctl start disco-tailscale`.

## What the operator must set

1. Install tailscale on the host (once): `curl -fsSL https://tailscale.com/install.sh | sh`
2. Create `/etc/disco/tailscale.env` (mode `600`, owner `root:root`):
   ```sh
   TAILSCALE_AUTH_KEY=tskey-auth-...
   # TAILSCALE_HOSTNAME=disco-node0
   ```
   `/etc/disco/env` with the same variable also works; `tailscale.env` wins.
3. Re-run `deploy/install.sh` (or let `disco-autodeploy.timer` pick up the next revision).

## Auth key via the OpenBao Agent Keys flow

The name `TAILSCALE_AUTH_KEY` matches the Discord Activity 🔑 credential rule
(`^[A-Z][A-Z0-9_]{0,59}_(KEY|TOKEN|SECRET|PASSWORD)$`), so the same key can be
stored through the Agent Keys form (PR #129/#133) for agent use. Note that the
🔑 flow seals keys into OpenBao for the **daemon's** environment; the host-level
join runs outside the daemon (as root, before it), so the key must also be
present in `/etc/disco/tailscale.env` or `/etc/disco/env` for the unit to see it.
`TAILSCALE_AUTHKEY` (no underscore) is rejected by the Activity form — use
`TAILSCALE_AUTH_KEY`.

## Privileges

- The unit runs as **root** on the host and needs `/dev/net/tun` plus
  `CAP_NET_ADMIN` (both implied by running on the host outside any container).
- On a bare VM (the Hetzner/cloud-init layout) nothing extra is required.
- If the host itself is a container, it must be started with
  `--device /dev/net/tun --cap-add NET_ADMIN` (and no `no-new-privileges` on the
  unit's view of `tailscaled`), or tailscale falls back to userspace networking
  (`TAILSCALE_EXTRA_ARGS=--tun=userspace-networking` works unprivileged but
  without subnet routing).
- The Pi **sandbox** container (`Dockerfile.pi`) deliberately stays
  unprivileged and does **not** join the tailnet; only the host does.

No secrets are committed; the auth key lives only in `/etc/disco/tailscale.env`
(or the sealed OpenBao store for the daemon side).
