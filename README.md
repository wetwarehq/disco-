# disco 🪩
The official Wetware Discord fleet.

One daemon holds a Discord Gateway connection per bot, queues every message it should answer, attaches only the relevant specbase and Linear context, and runs the selected agent harness on it.

```
Discord Gateway -> Envelope -> rule router -> SQLite queue -> context gate -> Pi or Antigravity -> chunked reply
```

## How it routes

- **Rules first.** `fleet.json` binds a channel to a bot, its specbases and a working folder. A thread gets its own agent session. Outside `always` channels a bot answers only when mentioned or in DMs.
- **Models.** `defaults.models` supplies a model for each task, with missing keys filled independently. Bot `models` override fleet defaults per key. Model precedence is channel `model`, bot `model`, bot `models[task]`, `defaults.models[task]`, then `defaults.model` when no task model is configured.

  | Task | Default model | Deterministic gate |
  | --- | --- | --- |
  | Simulation | `openrouter/~openai/gpt-astra-latest` | Explicit `/simulate` slash command (or a persona with `task: "simulation"`) |
  | Representation | `openrouter/~anthropic/claude-opus-latest` | Whole words `poster`, `slides`, `diagram`, `illustration`, `video(s)`, `animation`, `anime`, `photoreal`, `pseudoreal`, `film(s)`, `clip(s)` |
  | Planning | `openrouter/~google/gemini-neon-latest` (fallback: `openrouter/~x-ai/grok-latest`) | Whole words `plan(s)`, `planning`, `roadmap(s)`, `strategy`, `strategize`, `strategise`, `architecture`, `architect`, `spec(s)`, `specification`, `proposal(s)`, `propose`, `trade-offs`/`tradeoffs`, `prioritize`, `prioritise`, `priorities`, `milestone(s)`, `RFC`, `decide`, `decision` |
  | Engineering | `openrouter/~moonshotai/kimi-latest` | Fenced or inline code, code filenames (`ts`, `tsx`, `js`, `mjs`, `py`, `rs`, `go`, `sh`, `html`, `css`, `json`, `toml`, `yaml`, `yml`, `sql`), or whole words `code`, `coding`, `build`, `implement`, `refactor`, `debug`, `bug`, `fix`, `function`, `class`, `script`, `compile`, `test(s)`, `deploy`, `typescript`, `javascript`, `python`, `rust`, `api`, `endpoint`, `repo`, `commit`, `PR`, `stack trace`, `error`, `regex` |
  | Conversation | `openrouter/~google/gemini-helium-latest` | Default when no higher-priority gate matches |

  Simulation is boxed to the `/simulate` slash command (or a persona with `task: "simulation"`) and is not triggered by message keywords. For regular messages, the case-insensitive task-gate precedence is representation, planning, engineering, then conversation. Planning uses Gemini Neon first and retries with Grok on failure; this fallback is not applied when a channel or bot model is pinned. `models.research` remains accepted as a legacy key and is loaded as `models.conversation` when `conversation` is not set.
- **Queue.** One job at a time per bot + persona + channel + thread, with a fleet-wide `concurrency` cap. A run interrupted by a restart is reported and dropped, not re-run. An interrupted reply resumes at the next chunk.
- **Formatting.** Every outgoing message is post-processed by `src/discord/prettify.ts`: display math and unfenced DSL source (Mermaid, DOT, JSON, SQL, XML, diffs, Datalog, `VERB ( ... ){ ... }`) goes in a fenced code block. Inline math stays in inline code unless it is long or uses fractions, sums, integrals, limits, matrices or cases, in which case it gets its own `latex` block. A message whose formatting isn't stable on a second pass or would exceed Discord's length limit is sent unchanged.
- **Context.** For each bound specbase the daemon reads `ooc/<repo>.og`, `docs/read-repository.md` (or `SPEC.md`). The router and index rows form a stable prompt prefix; only the nodes that match the message are added. Open Linear issues are added only when the message names one or shares title words. If keywords match nothing and `CLASSIFIER_MODEL` is set, that model picks the nodes.
- **Specbase fallback and refresh.** If both `docs/read-repository.md` and `SPEC.md` are missing, `README.md` is used as the router. A read-only `GITHUB_TOKEN` for public repositories shortens the specbase refresh interval from 60 to 10 minutes.
- **Runtime specs.** `integrations.specOwners` defaults to `["wetwarehq", "wetwareorg"]`. Owner repository lists are cached for one hour and stale lists remain available if GitHub is unavailable. When a message names a repository from those owners as a case-insensitive whole word, up to three matching specs are loaded into that turn's context only; static channel specbases are not duplicated and the system prompt remains stable.
- **Prompt and context cache.** The system prompt is a frozen, thread-stable prefix containing the fleet contract, role, personas and specbase route indexes. Selected nodes, relevant Linear issues, voice guidance and other per-turn context go in a leading `<turn-context>` block in the user prompt before the Discord message. Specbase and Linear snapshots are stored under `${DATA_DIR}/cache` and refreshed stale-while-revalidate, so warm values can be used immediately, including after restart. Discord-authored text is untrusted, and the selected harness receives the model API key, not Discord, GitHub, or Linear credentials.

## Reasoning effort

Effort starts from the task: conversation uses `low`, engineering and representation use `medium`, and planning and simulation use `high`. Voice turns always use `low`. Explicit requests to think hard, go deep, be rigorous, or prove something select `max`; quick or brief requests select `low`. Requests over 600 characters, code fences, and stack traces add one level up to `xhigh`; conversation also bumps over 280 characters or at least two question marks. Automatic bumps never reach `max`.

Set `effort` on a channel, persona, bot, or in `defaults`; the first non-`auto` value wins in that order. `auto` uses the per-turn rules. `defaults.maxEffort` caps the selected effort and defaults to `max`. Pi receives the selected value as `--thinking`; agy maps `off` and `minimal` to `low`.

## Agent harness

- Set `harness` to `pi` or `agy` in `defaults`, a bot, or a channel binding; precedence is channel, then bot, then defaults, then `pi`.
- `agy` runs Google's Antigravity CLI against OpenRouter's Gemini-compatible API. `AGY_BIN` defaults to `agy`; `AGY_BASE_URL` defaults to `https://openrouter.ai/api`. Telemetry is disabled in each agy session's settings.
- With `PI_SANDBOX_IMAGE` set, either harness runs in the Docker sandbox image.
- Pi engineering turns include a `tmux` tool for starting and driving terminal sessions. Sessions and shared links persist across turns, except in temporary runs. The default engineering model is OpenRouter Kimi latest (`openrouter/~moonshotai/kimi-latest`). Agents can use `tmux share` to create read-only sshx links; humans steer through normal Discord messages.
- Deleting a thread stops its running reply, drops its queued messages, removes its sandboxes (with tmux and sshx) and denies its pending host commands; files stay on disk.
- Per-channel sandbox containers are labelled `disco.terminal=1`, recreated when the image changes, and can be cleared with `docker rm -f $(docker ps -aq --filter label=disco.terminal=1)`.
- Simulation and representation turns use `FRONTEND_SANDBOX_IMAGE`, which defaults to `PI_SANDBOX_IMAGE`. If neither is set, frontend generation fails closed without running a harness. Each frontend turn gets a fresh environment under `DATA_DIR/tmp`; only `public-app/` is saved as a snapshot in `DATA_DIR/frontends/<workdir>` and seeded into the next frontend turn. All other files are discarded.

## Temp mode

Prefix a guild message with `.` (for example, `. hi`) to run one isolated turn; DMs and voice utterances use temp mode automatically. The job and in-progress reply stay only in memory, not SQLite, and the temporary agent session and workspace under `DATA_DIR/tmp` are removed after the run. No persistent session, workspace, app snapshot, or persona delegation is created. A daemon crash loses the turn and any reply not yet delivered.

## HTTP API

Set `HTTP_TOKEN` to enable the daemon's token-protected `POST /ask` endpoint (`HTTP_PORT` defaults to `8787`; `HTTP_HOST` defaults to `127.0.0.1`). `GET /health` is unauthenticated. The request body takes `text` and optional `bot` and `session` fields; `bot` defaults to the first fleet bot and `session` defaults to `default`. Overlapping requests for the same bot and session receive `409 busy`; different sessions can run concurrently.

```bash
curl -s https://disco.getwetware.xyz/ask -H "Authorization: Bearer $HTTP_TOKEN" -H 'content-type: application/json' -d '{"text":"what is WET-198?"}'
```

Configure `integrations.linear.eventsChannelId` in `fleet.json` and set `LINEAR_WEBHOOK_SECRET` to Linear's webhook signing secret to receive supported issue and comment events at `POST /webhooks/linear`. The HTTP listener must be enabled with `HTTP_TOKEN`. Store `LINEAR_API_KEY` and `LINEAR_WEBHOOK_SECRET` in the sealed keystore, and remove their entries from plaintext environment files so they are not shadowed. When `LINEAR_API_KEY` is configured, non-ephemeral Discord agent turns also have read-write Linear access via host-executed fenced `linear` JSON directives (comment/reply, create issue, update fields, edit comment, archive/unarchive) while keeping `LINEAR_API_KEY` host-only and out of Pi/agy sandboxes.

Configure `integrations.github.eventsChannelId` and set `GITHUB_WEBHOOK_SECRET` to receive supported GitHub events at `POST /webhooks/github`; the HTTP listener also requires `HTTP_TOKEN`. `/build` and background recurse runs are limited to `integrations.github.repos`, or `defaults.specbases` when that allowlist is omitted. They require a sealed `GITHUB_TOKEN` and `FRONTEND_SANDBOX_IMAGE` (which falls back to `PI_SANDBOX_IMAGE`) and never run an agent outside the sandbox. Use a fine-grained token scoped to the allowed public repositories with **Contents: Read and write**, **Pull requests: Read and write**, and **Metadata: Read-only**; do not grant **Workflows**. The token is used only by the daemon host for GitHub API and Git operations, never by Pi/agy or their sandbox. `GITHUB_TOKEN` can be entered through `/setup`; keep `GITHUB_WEBHOOK_SECRET` in the sealed keystore and remove both values from plaintext environment files so the sealed values are not shadowed.

Configure `integrations.luma` (`eventsChannelId`, optional `calendarId` for org keys, optional `defaultTimezone`) and seal `LUMA_API_KEY` (and optional `LUMA_WEBHOOK_SECRET`) to enable `/events` (`context` natural language with auto-retrieve from channel history/memory/URLs, `people` social handles/URLs/emails scraped and joined into event details, `location` venue/address/meeting URL, and `time` e.g. `"now"` or `"tomorrow 6pm"`), in-thread conversational Luma creation via host-executed `events` directives, `/hook` `events` (and legacy `event`), `disco events`, and `POST /webhooks/luma`. `LUMA_API_KEY` is host-only and never passed to Pi/agy sandboxes.

`/news` privately returns the latest updates from followed feeds as one reply: a short summary (one digest per feed, combined into one) followed by a dated list of linked titles. A background loop reads each feed in `integrations.updates.feeds` (`url`, optional `id` and `topics`; `id` defaults to `owner/repo` for GitHub release feeds and the hostname otherwise, and must be unique) every `pollMinutes` (default 30) with conditional requests and per-feed backoff; `/news` only reads what is stored in `DATA_DIR/updates.db`. Without `feeds`, the release feed of every `integrations.github.repos` entry is followed. A feed with `topics` keeps only items whose lattice kernel against them (exact nomenclature overlap plus prose similarity, as in the thread sheaf) reaches `minScore` (default 0.15); kept items are joined into a git/1 DAH. Changing a feed's `topics` or `minScore` re-scores its stored items at the next start. Items expire after `retentionDays` (default 30). Operators can run `disco news`, `disco news poll` and `disco news status`; set `integrations.updates.enabled` to `false` to turn the loop off.

`deploy/Caddyfile` configures Caddy to terminate TLS and proxy to the local daemon. Open UFW ports 80 and 443 for Caddy.

## Central webhook

Set `HOOK_TOKEN` to enable the token-protected `POST /hook` endpoint. It is separate from `HTTP_TOKEN`; store it in the sealed keystore, not a plaintext environment file. When `HOOK_TOKEN` is unset, `/hook` returns 404. `GET /cli` serves the secret-free shell client.

| Command | Arguments |
| --- | --- |
| `ask` | `text`, optional `session` and `bot` |
| `research` | `subject`, optional `depth` (`quick` or `deep`) and Linear `issue` |
| `investigate` | `subject`, optional `depth` (`quick` or `deep`) and Linear `issue` |
| `rubric` | rubric `name` and a text, Linear issue ID, GitHub PR, or repository URL |
| `rubrics` | list configured rubric callsigns |
| `issue` | `op` (`create`, `comment`, `view`, `search`, `update`, `edit-comment`, `archive`, `unarchive`, `projects`, `cycles`, `docs`; defaults to `create`) and operation args (`title`, `description`, `issue`, `text`, etc.) |
| `build` | allowed `repo` and `task`; posts to `channel` or `integrations.github.eventsChannelId` |
| `recurse` | `feature`, `source` (`antigravity`, `prime-intellect`, or `agora`), optional allowed `repo` |
| `event` | `op` (`list`, `view`, `create`, `update`, `guests`, `invite`, `add-guest`, `guest-status`, `calendar`), `event`, `name`, `start`, `end`, `timezone`, `location`, `meetingUrl`, `description`, `visibility`, `capacity`, `filter`, `status`, `emails`, `email`, `guest`, `message` |
| `image` | `prompt`, optional `style`; returns `set` and `options[]` |
| `video` | `prompt`, optional `style`; returns `set` and `options[]` |
| `choose` | `set`, `option` (`1`-`4` or `none`) |
| `emote` | `op` (`list`, `create`, `rename`, `delete`, `react`, `unreact`, `reactions`), `guild`, `name`, `emoji`, `url`, `message`, `channel` |

Requests use `{"cmd":"ask","args":{"text":"..."}}` and `Authorization: Bearer $DISCO_HOOK_TOKEN`. Add an optional top-level `channel` to echo successful non-build results into Discord. Text replies default to JSON; `Accept: text/plain` returns the primary reply, report, or link. Image and video requests can use `Accept: application/octet-stream` to receive the attachment bytes with a filename and content type. Echo delivery failures are reported as `echo: "failed"` without failing the command. `HOOK_TOKEN` is host-only and is not passed to Pi, agy, or their sandboxes.

Install the CLI:

```bash
curl -fsSL https://disco.getwetware.xyz/cli -o ~/.local/bin/disco && chmod +x ~/.local/bin/disco
```

Set `DISCO_HOOK_TOKEN`, then run commands such as `disco ask "what is WET-198?"`, `disco research "agentic model routing" --depth quick`, `disco recurse "skills" --source antigravity --repo wetwareorg/web`, `disco rubric from-core "https://github.com/wetwarehq/disco-/pull/27"`, or `disco image "a blue bird" --out bird.png`. In Discord, use `:from-core <target>` to score a target or `:rubrics` to list callsigns. Use `--channel ID` to echo the result and `--json` for JSON output on text commands. `disco video` saves every option (`--out clip.mp4` gives `clip.mp4`, `clip-2.mp4` and so on); `disco image` prints the prompts and saves previews only with `--out`. Record the pick with `disco choose SET 1-4|none`. Run `disco help` for the full usage.

## Discord Activities

When `APPS_PUBLISH_TOKEN` is set, the daemon publishes a changed `./public-app/` directory after an agent run if it contains a root `index.html`. The app is uploaded as static files; the agent contract requires local dependencies and forbids CDN or other external URLs. `APPS_URL` defaults to `https://apps.getwetware.xyz`. Use the same token value for the daemon's `APPS_PUBLISH_TOKEN` and the Worker secret `PUBLISH_TOKEN`; publishing is disabled when the daemon token is unset.

The “Launch in Discord” button appears only after Activities is enabled for the application.

The Worker lives in `apps/worker/` and uses the R2 bucket `disco-apps`. Create that bucket in Cloudflare, then set the Worker secret and deploy from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --dir apps/worker exec wrangler secret put PUBLISH_TOKEN
pnpm --dir apps/worker run deploy
```

The deploy script bundles the local Activity shell before running Wrangler. Its custom domain is `apps.getwetware.xyz`. In the Discord Developer Portal, enable Activities and add the URL Mapping `/` → `apps.getwetware.xyz`. The Activity shell uses the public client ID and does not require a Discord client secret.

### Add agent keys from the Activity

The 🔑 button in the Activity opens a form that adds a key to the OpenBao store. The browser encrypts the key to the store's public key before sending it, so Discord and the Worker only see the sealed record. The person logs in with Discord, and only IDs in `allowedUsers` can save:

```json
"integrations": { "keys": { "clientId": "<Discord application ID>", "allowedUsers": ["<your ID>"] } }
```

It needs `APPS_PUBLISH_TOKEN`, OpenBao, and the application's client secret stored as `DISCORD_CLIENT_SECRET_DISCO`; without them the endpoints return 404. Names must end in `_KEY`, `_TOKEN`, `_SECRET` or `_PASSWORD`. Protected names and names set by the service environment are refused; check “Replace the key if it already exists” to rotate an unprotected stored key. Under systemd, Disco schedules a graceful restart after no replies are running; otherwise restart `disco` manually to load the saved key.

The Activity iframe allows autoplay, fullscreen, camera and microphone, display capture, clipboard write, gamepad, XR spatial tracking, screen wake lock, accelerometer and gyroscope; build generated apps mobile-first with safe-area-aware `100dvh` layouts, Pointer Events, 44px tap targets, WebGL2 by default and reduced-motion support.

## Personas

Add a `personas` array to a bot in `fleet.json`. Each persona needs a unique lowercase `name` (1–32 letters, digits, or hyphens) and a `role`; optional unique `displayName` and `avatarUrl` customize its webhook identity, while `task`, `model`, `harness`, and `specbases` override that persona's routing. See `fleet.example.json` for the planner, engineer, and designer examples.

```json
{
  "personas": [
    { "name": "planner", "displayName": "Planner", "role": "Turn goals into concrete plans.", "task": "planning" }
  ]
}
```

The coordinator delegates separable operations by ending its reply with fenced `delegate <name>` blocks containing self-contained instructions:

```delegate engineer
Write and run a palindrome checker in Python.
```

Up to four known persona blocks are queued, and the coordinator's visible message is replaced with a short status line for each. The bot needs **Manage Webhooks** in the parent channel to create/reuse a persona webhook. If webhook access is unavailable (or the channel does not support webhooks), the reply is sent by the normal bot with a `**Display Name:**` prefix; the failure is cached for five minutes per channel. Reply to a persona's webhook message to address that persona directly.

## One-time secret setup

When `HTTP_TOKEN` is configured, `GET /setup` serves a TLS-protected form for `VERCEL_TOKEN` and `DISCORD_CLIENT_SECRET_DISCO`. From `/opt/disco` on the server, issue a 30-minute setup code as the `disco` service user:

```bash
sudo -u disco -H env HOME=/opt/disco DATA_DIR=/var/lib/disco node dist/setup-code.js
```

The command prints the code and setup URL. Submit the code and secrets at that URL; the code is single-use, and five incorrect attempts invalidate it. The code file stores only its hash, expiry, and failed-attempt count. Submitted values are sealed into `keystore.sealed` when that store exists; otherwise they are trimmed and saved with mode `0600` to `${DATA_DIR}/secrets.env`, which the deployed systemd unit loads on restart. Plaintext environment-file values take precedence over the store, so `/setup` values only take effect for names not already set in a plaintext environment file. `SETUP_CODE_FILE` and `SECRETS_FILE` can override the plaintext fallback paths.

## Keystore

The sealed keystore protects secrets in copies or backups of the data and configuration directories, including values saved by `/setup`; it does not protect against root on the host and does not use a TPM. Without a `keystore.sealed` file, the legacy plaintext environment files continue to work.

For migration, create the key as root so it remains root-owned and readable only by root, initialize the store, import both plaintext files, then transfer the store to the service user:

```sh
sudo install -d -m 0700 /etc/credstore
sudo node dist/keystore/cli.js init --key /etc/credstore/disco.keystore.key --store /var/lib/disco/keystore.sealed
sudo node dist/keystore/cli.js import --store /var/lib/disco/keystore.sealed /etc/disco/env /var/lib/disco/secrets.env
sudo chown disco:disco /var/lib/disco/keystore.sealed
sudo chmod 0600 /var/lib/disco/keystore.sealed
sudo systemctl restart disco
journalctl -u disco -n 50 --no-pager  # verify "keystore loaded"
```

Provision the `/recurse` Git1 signing key into the sealed store as the service user:

```sh
sudo -u disco -H env HOME=/opt/disco node dist/ledger-key.js --store /var/lib/disco/keystore.sealed
```

The command prints the public-key fingerprint and PEM, then seals the private key as `LEDGER_SIGNING_KEY`. It refuses to replace an existing key unless `--rotate` is provided. New ledger records use separate `.git1.sig` files and publish the matching public key under `ledger/recurse/keys/`.

Provision Disco's host-sealed Local Agent Wallet keys (EVM + Solana):

```sh
sudo -u disco -H env HOME=/opt/disco node dist/wallet-key.js --store /var/lib/disco/keystore.sealed
```

This prints only the public EVM (`0x...`) and Solana (base58) addresses and seals `DISCO_WALLET_EVM_KEY` and `DISCO_WALLET_SOLANA_KEY` into `keystore.sealed`.

`/wallet pay url:` pays an [x402](https://www.x402.org) link in USDC on Base from Disco's wallet. It shows the price and payee, and pays only after an allowed person presses **Approve and pay**. If the price or payee changes in between, nothing is signed. A payment that was signed but not confirmed is reported as unconfirmed, counts towards the cap, and is never retried. Purchased files are kept in `${DATA_DIR}/wallet-downloads`.

`disco wallet pay URL --channel ID` lets Disco itself request a payment, posting the same buttons in that channel. It works only when the bot's own user ID is listed in `allowedUsers`:

```json
"integrations": { "wallet": { "allowedUsers": ["<disco bot ID>", "<your ID>"], "maxPaymentUsd": 50, "maxDailyUsd": 50 } }
```

`/wallet invest ticker: usd:` buys a ticker with USDC from Disco's wallet. It finds a route of market hops (USDC → … → ticker) that runs as one transaction: KyberSwap on Base, Polygon, Ethereum and BNB Chain (`chain`: `base`, `polygon`, `ethereum`, `bsc`), Jupiter on Solana (`solana`). It shows the route, the expected amount and the minimum, and buys only after an allowed person presses **Approve and buy**. Only tickers listed in `integrations.wallet.autoinvest.targets` can be bought; with no targets, nothing can. Each run counts towards the same `maxPaymentUsd` and `maxDailyUsd` caps as payments. Nothing is signed if the price moved past the shown minimum, if the route has more than `maxHops` swaps, or if it would lose more than `maxPriceImpactBps`. A swap that was signed but not confirmed is reported as unconfirmed, counts towards the cap, and is never retried.

```json
"integrations": { "wallet": { "allowedUsers": ["<your ID>"], "autoinvest": {
  "targets": {
    "WETH": { "chain": "base", "address": "0x4200000000000000000000000000000000000006", "decimals": 18 },
    "LINK": { "chain": "polygon", "address": "0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39", "decimals": 18 },
    "JUP": { "chain": "solana", "address": "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "decimals": 6,
             "auto": { "budgetUsd": 5, "everyHours": 24 } }
  },
  "channel": "<channel ID for scheduled runs>",
  "maxHops": 3, "maxSlippageBps": 100, "maxPriceImpactBps": 200,
  "rpcUrls": { "base": "https://…", "polygon": "https://…", "solana": "https://…" }
} } }
```

A target with `auto` is bought on that schedule without asking, within the same caps, and each run is reported in `channel`. `/wallet invest` with no ticker shows the targets, the schedule and recent runs, with a button that pauses or resumes all scheduled buying; an unconfirmed swap pauses its ticker until someone resumes. The ticker field suggests the allowed tickers. `disco wallet invest TICKER --usd USD --channel ID` lets Disco itself propose a purchase with the same buttons. Fund Disco's wallet with USDC and a little of the chain's own coin (ETH, POL, BNB or SOL) for network fees on each chain it buys on. `rpcUrls` is optional; set it if the public endpoints rate-limit.

`/wallet retrieve ticker: [address:]` sells everything Disco holds of a ticker back to USDC by the same kind of route and pays the USDC straight to the main wallet (`MAIN_PAYOUT` in `src/tools/wallet/autoinvest/index.ts`), after an allowed person presses **Approve and sell**. `address` may only be the main wallet or one listed in `integrations.wallet.autoinvest.payoutAddresses`; any other address is refused. It works on the KyberSwap chains, not on Solana yet, and does not count towards the spend caps.

`/wallet balance [chain:]` shows what Disco's wallet holds, and `/wallet receive [chain:]` shows the address to fund. Without `chain` they cover every chain Disco has a key for. Base, Polygon, Ethereum, BNB Chain (`bsc`) and Solana are built in; add any other EVM or Solana-type chain in `fleet.json`:

```json
"integrations": { "wallet": { "allowedUsers": ["<your ID>"], "chains": {
  "arbitrum": { "kind": "evm", "rpcUrl": "https://arb1.arbitrum.io/rpc", "coin": "ETH",
                "tokens": { "USDC": { "address": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", "decimals": 6 } } }
} } }
```

A chain of another family needs an adapter in `src/tools/wallet/chains.ts`. Payments and `/wallet invest` still use only their own chains.

`/wallet connect`, `/wallet status` and `/wallet disconnect` link your own wallet over WalletConnect v2. List the Discord user IDs that may use it in `integrations.wallet.allowedUsers`; nobody can link a wallet while it is empty. Replies are visible only to the person who ran the command. Session keys stay on the host in `${DATA_DIR}/wallet.db` (mode `0600`). Disco asks for one account on Base and message signing only, not permission to send transactions. Portions © 2025 Reown, Inc. All Rights Reserved.

## Host commands

`disco host run "command" --channel ID [--key NAME]...` posts a root host command request; it runs only after a user approves it with a WebAuthn passkey at the Activity site. `disco host status ID` shows its result. Configure `integrations.host` in `fleet.json`:

Allowlisted users can also use `/host run command:<cmd> [keys:A_KEY,B_KEY]` to post the approval card and `/host status id:<id>` to show status; only users listed in `integrations.host.allowedUsers` can use these slash commands.

```json
"host": {
  "allowedUsers": ["<discord id>"],
  "passkey": { "origin": "https://host.getwetware.xyz", "rpId": "host.getwetware.xyz" }
}
```

In Discord, a user in `allowedUsers` can also ask the bot for a host command: the agent emits a fenced `host` block (`{"op":"run","command":"uptime"}` or `{"op":"status","id":"…"}`), and Disco posts the same approval card in that channel. Blocks in turns started by anyone else are dropped, and `status` only reports requests made in the same channel.

Use the Discord card's **Set up passkey** button to get a one-time enrollment link. The first passkey is trust-on-first-use, so set it up right after deploying. The root runner verifies the passkey itself before executing any command. Command output is posted in the channel, so printing secrets exposes them to everyone who can read it. The runner is root, and the `disco` user can reach its socket; `disco` is already in the Docker group and therefore root-equivalent on the host. A compromised `disco` process cannot run an unapproved command, but it can change saved-key values passed to an approved command.

After verifying the `keystore loaded` log and service behavior, remove the secret lines from `/etc/disco/env` and delete `/var/lib/disco/secrets.env`, then restart `disco` again so the sealed values take effect. The systemd unit imports `/etc/credstore/disco.keystore.key` into `CREDENTIALS_DIRECTORY`; for other launchers, set `KEYSTORE_KEY_FILE`. `KEYSTORE_FILE` overrides the default `${DATA_DIR}/keystore.sealed` path.

### OpenBao secret store (`P==BQP` lattice envelopes)

Set `OPENBAO_ADDR` (for example `http://127.0.0.1:8200`) to store secrets in [OpenBao](https://github.com/openbao/openbao) KV v2 (`<OPENBAO_MOUNT>/data/<OPENBAO_PATH>/<NAME>`) instead of the local `keystore.sealed` file. Every secret value is still sealed client-side with hybrid lattice encryption (`X25519MLKEM1024` by default, or `X25519MLKEM768` for migrated keys) + AES-256-GCM before being written to OpenBao, so OpenBao never sees plaintext secrets and an OpenBao token leak cannot decrypt them without `/etc/credstore/disco.keystore.key`.

`deploy/openbao.hcl` and `deploy/disco-openbao.service` configure a loopback OpenBao v2.7+ sidecar with `seal "static"` auto-unseal from `/etc/credstore/openbao.seal.key` (injected via systemd `ImportCredential`). Authenticate `disco.service` via `ImportCredential=openbao.token` (from `/etc/credstore/openbao.token`), `OPENBAO_TOKEN_FILE`, or AppRole (`OPENBAO_ROLE_ID` + `OPENBAO_SECRET_ID_FILE` / `openbao.secret_id`). When `OPENBAO_ADDR` is set, startup shares one `OPENBAO_HEALTH_TIMEOUT_MS` deadline (default 5000 ms) across unseal readiness, authentication, and KV reads. It fails closed if OpenBao is unavailable or the deadline expires.

```sh
# Initialize a new X25519MLKEM1024 OpenBao keystore:
sudo OPENBAO_ADDR=http://127.0.0.1:8200 OPENBAO_TOKEN_FILE=/etc/credstore/openbao.token \
  node dist/keystore/cli.js init --key /etc/credstore/disco.keystore.key

# Or migrate an existing keystore.sealed into OpenBao (keeps keystore.sealed intact):
sudo OPENBAO_ADDR=http://127.0.0.1:8200 OPENBAO_TOKEN_FILE=/etc/credstore/openbao.token \
  DATA_DIR=/var/lib/disco node dist/keystore/cli.js migrate --key /etc/credstore/disco.keystore.key
```

### Master key

The separate X25519/ML-KEM-1024 master key seals individual secrets into armored `DISCO SEALED v1` blocks. The armor contains encrypted data and is safe to post publicly, including in Linear; the master private key defaults to `/etc/credstore/disco.master.key` and must never leave the server. `MASTER_KEY_FILE` can override its path.

```sh
sudo node dist/keystore/cli.js master-init
sudo node dist/keystore/cli.js master-pub
sudo DATA_DIR=/var/lib/disco node dist/keystore/cli.js seal OPENROUTER_API_KEY --from-store --store-key /etc/credstore/disco.keystore.key
sudo DATA_DIR=/var/lib/disco node dist/keystore/cli.js unseal --into-store < sealed-block.txt
```

## Voice

Join a voice channel, then send `@bot join` in any channel the bot can read. The bot joins your channel, transcribes each utterance (it ends after 0.9 s of silence), runs it through the same queue and context as a text message, reads the reply aloud, and posts it in the voice channel's chat. `@bot leave` disconnects it; it also leaves when the last person does.

- Alone with one person it answers everything. With more people in the call it answers only speech that contains its name.
- Each voice channel has its own Pi session. Bind the voice channel ID in `fleet.json` to give it specbases.
- Speech runs through OpenRouter: `STT_MODEL` (default `cohere/transcribe-2-nano`), `TTS_MODEL` (default `elevenlabs/eleven-v3`), `TTS_VOICE` (default `Jessica`; any ElevenLabs preset voice name or ID).
- Optional self-hosted Sesame CSM TTS: set `TTS_URL`, `TTS_KEY` and `TTS_URL_VOICE` (default `conversational_a`); deploy with `modal deploy modal/tts.py`. OpenRouter TTS is used if the Modal endpoint fails.
- The bot needs the Connect and Speak permissions. It does not interrupt itself when someone talks over it.

## Commands

| Command | Description |
| --- | --- |
| `/ask prompt image?` | Queue a request, optionally with an image attachment. |
| `/join` | Join your current voice channel. |
| `/leave` | Leave the voice channel. |
| `/roll scene` | Read a natural-language physics scene into an interactive branching story and screenplay. |
| `/video prompt style?` | Generate short videos that each tell a different story, then pick one: Anime uses Kling 4.5, Pseudoreal uses HappyWan, and Photoreal uses Muse. |
| `/image prompt style?` | Show image options in Anime or Real (photoreal) style; the pick returns its Midjourney prompt. |
| `/issue create|comment|view|search|update|edit-comment|archive|unarchive|projects|cycles|docs` | Create, comment on, read, and update Linear issues, projects, cycles and documents. |
| `/build repo task` | Build a change in an allowed repository and open a pull request. |
| `/research subject issue?` | Research a subject with frontier papers and web sources; optionally comment on a Linear issue. |
| `/investigate subject issue?` | Academic review of a dual-use technology (mechanisms, misuse potential, defences) written by Abliteration from arXiv and alphaXiv sources. |
| `/explain question, URL or ID` | Explain any URL, a Linear issue ID, or a question in your own words, including a sentence with a link. X posts use the X API when `X_BEARER_TOKEN` is configured. |
| `/check target` | Check a target for concrete engineering defects. |
| `/confirm claim depth?` | Check a claim against arXiv, alphaXiv, and web sources (quick by default). |
| `/analyse subject target? data?` | Germinate an interactive collaborative notebook Activity with reactive cells, Tables, Graphs, and Diagrams (Marimo DAG + Rustpad OT room). |

These analysis commands are also available through the CLI (`disco explain "question, URL or ID"`, `disco check "target"`, `disco confirm "claim" [--depth quick|deep]`) and the authenticated `/hook` commands `explain {target}`, `check {target}`, and `confirm {claim, depth?}`.

### Parsed URLs

`/explain`, `/check`, `/confirm`, `/research`, `/ask`, and rubric scoring can include a URL. Disco parses eligible pages into bounded Markdown context; explain retains the full request and uses web search when a page cannot be read. Discord sends parsed Markdown as a file when possible, and hook JSON responses include it as `context_md`. Use `disco explain "question, URL or ID" --md context.md` to save that context from the CLI.

Research threads use three kebab-case slug words followed by one emoji, for example `swarms-from-ensemble-🐝`.

You can also mention `@disco join` or `@disco leave` for voice, `@disco roll <scene>` for a screenplay-style narrative roll, or `@disco video <text>` / `@disco image <text>` to create media. `/roll` is text-only: it ignores attachments, produces a branching story without image prompts, and attaches Markdown and Fountain screenplays when the story closes. It uses the pinned Water checkout at `/opt/disco/vendor/water` by default (`WATER_PATH` can override it); if Water cannot read a moving body, Disco replies with a plain message asking for motion. Prefix video text with `photoreal:`, `pseudoreal:` or `anime:` to select a style; image text accepts `real:` or `anime:` (and `photoreal:` as an alias for `real:`).

`/issue` requires `LINEAR_API_KEY`; `/issue create` also requires `defaults.linearTeam`. `/issue update` resolves status, assignee, labels, projects, cycles and parent issues by name, and `none` clears nullable fields. Archive is the strongest available action; Disco has no delete operation.

When a mentioned request clearly asks to change a named Linear issue, Disco can plan up to five update, archive, unarchive or comment operations. Questions and ambiguous requests continue through ordinary chat. Writes are attributed with `— <actor> via disco`; update/archive actions also add an audit comment, and the Linear webhook echoes its events. To map Discord accounts for the `"me"` assignee, configure `integrations.linear.users` as Discord user IDs to Linear names or email addresses. Hook actors use the Linear viewer as `"me"` when no mapping exists.

The same operations are available from the authenticated hook as `{"cmd":"issue","args":{"op":"view","issue":"WET-1"}}` (with legacy `comment` and `linear` aliases retained) and from the CLI, for example `disco issue update WET-1 --status "In Review" --add-label bug`. The CLI accepts repeatable `--add-label` and `--remove-label` flags; hook label arguments accept arrays or comma-separated strings. Optional hook channel echo is available with `--channel ID`.

Ensemble rooms run automatically in the background (no explicit `/ensemble` Discord slash command): when a coordinator delegates to personas in a non-ephemeral turn, Disco provisions or reuses a channel/thread room, mirrors handoffs to the shared Rustpad when `RUSTPAD_URL` is configured, injects room context into delegated turns, and periodically prunes expired rooms and resources.

`/build` accepts an `owner/repo` from the configured GitHub allowlist and a task of up to 4000 characters. The build runs in an isolated clone with the frontend sandbox image; after it finishes, Disco opens a pull request and posts its link in the originating channel.

### Background autoimprove

Autoimprove runs in the daemon by default. Each configured repository is snapshotted on a sequential interval; the lattice computes symbol-scoped CEGAR refinements and FCA implications, and velocity gates whether an apply or recurse action is eligible. Truncated lowering or an unconverged effect fixpoint blocks either action. High loss can trigger continued refinement; after CEGAR converges, loss is advisory. Automatic applies are also gated by repository preflight, cooldown, daily limits, and source-root deduplication.

Configure `integrations.improve` with `enabled` (default `true`), `repos` (GitHub `owner/repo` values; defaults to `defaultRepo`), `intervalMinutes` (`60`), `autoApply` (`true`), `lossThreshold` (`0.25`), `maxRefinementRounds` (`4`), `velocityWindowTicks` (`6`), `stallTicks` (`3`), `cooldownMinutes` (`360`), and `maxPrsPerDay` (`1`). `integrations.recurse` controls stalled-work research (`enabled: true`, `source: "agora"`). `disco improve status [--repo owner/repo]` and `disco improve loss [--repo owner/repo]` report the persisted background state; they are also available through the authenticated hook as `{"cmd":"improve","args":{"op":"status"}}` or `{"cmd":"improve","args":{"op":"loss"}}`.

For lattice-native RSI, `runLatticeRsi` (exported from `src/tools/recurse.ts`) takes a finite candidate lattice, branch proposals, and a caller-supplied pinned critic. It judges the step with Z3, extracts equivalent forms with egglog, and returns the admitted joins as a Git1 trace without writing to a repository. If a solver is missing, the runner uses the deterministic TypeScript implementation.

`/investigate` needs `ABLITERATION_API_KEY` (an `ak_...` key from [Abliteration](https://docs.abliteration.ai/)); `ABLITERATION_MODEL` defaults to `arlen-1`. The call is made by the daemon, so the key never reaches Pi or agy, and the model gets no tools or web search. Its prompt is academic-only: it reviews published mechanisms, threat models and defences and leaves out operational instructions. No domain allowlist or Abliteration policy is applied.

With `ALPHAXIV_API_KEY` set, `/research` sources also include alphaXiv `discover_papers` (arXiv, bioRxiv, medRxiv); it fails soft to arXiv only.

`/image`, `/video` and `/emote` make 4 options (or 2, see `integrations.taste.options`) with a numbered button for each. The pick returns its prompt, and for `/emote` only the pick becomes a server emoji. `/image` previews are rendered with Recraft; the pick returns a ready-to-paste Midjourney prompt.

`integrations.taste` in `fleet.json` sets `critics` (Discord user IDs whose picks train the taste; nobody by default), `options` (`image`, `video`, `emote`: 2 or 4) and `maxDailyRenders` per server (default 100). Sets and picks are kept for 180 days in `taste.db`. DMs, voice channels and private threads are kept in memory only.

Each stored set is also labelled against 16 fixed attributes (`src/taste/lattice.ts`) with one extra model call, and Disco logs a `taste shadow` line with the loss and whether it would have made 2 or 4 options. This is log-only: it does not change what anyone gets. The image producer needs `OPENROUTER_API_KEY`. Video generation uses `defaults.video` when configured; its defaults are Claude Opus for the producer, `["openart/muse-video-2", "openrouter/meta/muse-video-2"]` for photoreal, `["openart/happywan", "openrouter/alibaba/happywan"]` for pseudoreal, and `["openart/kling-4-5-preview", "kling/kling-4.5-preview"]` for anime. Pseudoreal prompts are written at temperature 1 and photoreal at 0.2. Providers are tried in array order, so direct providers are fallbacks. Set `OPENART_TOKEN` and optionally `OPENART_BIN` (default `openart`) to use OpenArt; otherwise the CLI may use OAuth credentials at `$OPENART_HOME/.openart/cli-credentials.json`. `OPENART_HOME` defaults to `${DATA_DIR}/openart`, isolating CLI credentials from a systemd service's protected home directory. To use OpenArt, install the CLI on the server: `curl -fsSL https://raw.githubusercontent.com/OpenArt-AI/cli/main/install.sh | sh`. Video allows two fleet-wide generations, one in flight per user and a 60-second cooldown after completion. Videos up to 10 MiB are attached directly; larger results are published as a mobile-friendly app when app publishing is enabled.

Slash commands are registered one at a time with `commands.create`, never with a bulk `commands.set`, so Discord's Activities Entry Point `launch` command survives. Published apps retain their Launch in Discord and Open in browser buttons. Reply to a persona webhook message to send your next request directly to that persona.

## Run locally

Needs Node >= 24.7 and pnpm. The queue uses Node's built-in `node:sqlite`; `opusscript` remains installed as the Opus encoder loaded by `@discordjs/voice`.

```bash
pnpm install
cp .env.example .env && cp fleet.example.json fleet.json   # then fill both in
npm i -g @earendil-works/pi-coding-agent@1.11.0            # local non-Docker runs; PI_BIN defaults to pi on PATH
# or set PI_SANDBOX_IMAGE and build deploy/Dockerfile.pi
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

## Auto-deploy

Install a read-only GitHub deploy key for `wetwarehq/disco-` at `/etc/disco/deploy_key` (owned by root, mode `600`), then run `sudo deploy/install.sh`. When the key exists, install enables a root systemd timer that polls `main` every two minutes. The bare mirror and deployment state are kept in `/var/lib/disco-autodeploy`; `deployed` records the active revision and `failed` suppresses automatic retries of the last failed revision. To retry it after fixing the cause, remove the marker with `sudo rm /var/lib/disco-autodeploy/failed`. View runs with `journalctl -u disco-autodeploy.service`. For a manual install, pass `DISCO_DEPLOY_REV=<full sha>` (e.g. `sudo DISCO_DEPLOY_REV=$(git rev-parse HEAD) deploy/install.sh`) so the first automatic deploy has a revision to roll back to; it is only recorded when `deployed` does not exist yet. GitHub's SSH host key is pinned in `deploy/github_known_hosts`.

## Not built yet

Slash commands over an HTTP Interactions Worker, Discord-native Worlds and Video Activities, WebRTC, and Composio tools.
