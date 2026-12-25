# disco-
The official Wetware Discord fleet.

One daemon holds a Discord Gateway connection per bot, queues every message it should answer, attaches only the relevant specbase and Linear context, and runs [Pi](https://docs.earendil.com/pi/latest) on it.

```
Discord Gateway -> Envelope -> rule router -> SQLite queue -> context gate -> Pi (sandboxed) -> chunked reply
```

## How it routes

- **Rules first.** `fleet.json` binds a channel to a bot, its specbases and a working folder. A thread gets its own Pi session. Outside `always` channels a bot answers only when mentioned or in DMs.
- **Queue.** One job at a time per bot + channel + thread, with a fleet-wide `concurrency` cap. A run interrupted by a restart is reported and dropped, not re-run. An interrupted reply resumes at the next chunk.
- **Context.** For each bound specbase the daemon reads `ooc/<repo>.og`, `docs/read-repository.md` (or `SPEC.md`). The router and index rows form a stable prompt prefix; only the nodes that match the message are added. Open Linear issues are added only when the message names one or shares title words. If keywords match nothing and `CLASSIFIER_MODEL` is set, that model picks the nodes.
- **Prompt safety.** Discord text is only ever the user turn. Pi's process receives the model key and nothing else.

## Run locally

Needs Node >= 22.19 and pnpm.

```bash
pnpm install
cp .env.example .env && cp fleet.example.json fleet.json   # then fill both in
pnpm add -g @earendil-works/pi-coding-agent@1.11.0         # or set PI_SANDBOX_IMAGE and build deploy/Dockerfile.pi
node --env-file=.env --import tsx src/index.ts
```

Each bot needs the **Message Content** privileged intent enabled in the Discord Developer Portal.

```bash
pnpm typecheck && pnpm test
```

## Deploy (Hetzner Cloud)

1. Create an Ubuntu 24.04 server (2 vCPU, 4 GB) with `deploy/cloud-init.yaml` as user data.
2. On the server, clone this repo, then create `/etc/disco/env` (from `.env.example`) and `/etc/disco/fleet.json`.
3. Run `sudo deploy/install.sh`. Re-run it after `git pull` to update.

Logs: `journalctl -u disco -f`. State (queue, sessions, working folders) lives in `/var/lib/disco`.

## Not built yet

Slash commands over an HTTP Interactions Worker, Discord Activities (Apps, Worlds, Videos), WebRTC, Composio tools, and bot-to-bot handoff triggers (the envelope and hop limit exist; nothing emits a handoff yet).
