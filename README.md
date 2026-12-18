# TouchBar Layers

English · [Русский](README.ru.md)

### Your ChatGPT Codex and Claude limits, live on your MacBook's Touch Bar.

Finally a good use for the Touch Bar: see how much of your Codex and Claude subscription is left and when it resets, at a glance, without opening a single settings page.
Hold <kbd>Fn</kbd> to flip to a few more handy layers: a status strip, an app dock, or the stock macOS controls.

Free and open source. No paid tools, no Keychain access, no tokens touched.

![TouchBar Layers on a MacBook Pro: Codex and Claude limits on the Touch Bar](docs/screens/touchbar-photo-wide.jpg)

---

## Why

If you live in Codex and Claude Code, the question you ask most often is *"how much do I have left, and when does it reset?"* The answer is buried in settings pages. TouchBar Layers puts it on the one screen that is always visible and otherwise mostly idle.

## The main layer: AI limits

![Close-up of the AI layer on the Touch Bar](docs/screens/touchbar-photo-close.jpg)

![AI layer screenshot](docs/screens/ai.png)

- **Every window** each provider reports: Claude 5‑hour and weekly, Codex weekly (and 5‑hour on plans that have it).
- **Percent left**, never "used", with a bar and the time until the window resets.
- **Colour by state** and a **stale marker** when data is old, so the numbers never lie.
- Tap a logo to open ChatGPT or Claude; long‑press a tile to refresh now.

## More layers

| Fn button | What the Touch Bar shows |
|---|---|
| 🤖 **AI** | Remaining Codex and Claude limits per window: percent **left**, a bar, time until reset, colour by state |
| 📊 **Status** | Crypto and currency rates of your choice (BTC and EUR/USD by default) · VPN state, free disk space, battery (only when unplugged) · outside temperature, weather icon, clock |
| ⚙️ **System Controls** | The stock macOS Control Strip (brightness, volume, media) |
| 📱 **Native** | The stock buttons of the frontmost app |
| 📅 **Apps** | Large app icons, tap to launch |

![Status layer](docs/screens/status.png)
![Apps layer](docs/screens/apps.png)

### The AI tile, decoded

```
 [logo]  5h  83% ━━━━━━━░░  3h 20m     7d  80% ━━━━━━━░░  2d 14h
          │    │    │          └ time until this window resets
          │    │    └ remaining share of the window
          │    └ percent left (never "used")
          └ window length, taken from the provider
```

| Colour | Remaining |
|---|---|
| 🟢 green | > 60 % |
| 🟡 yellow | 30–60 % |
| 🟠 orange | 10–30 % |
| 🔴 red | < 10 % |
| ⚪ grey + `~` | data is stale; the last known value is kept |

If there has never been any data the tile says `N/A`. It never pretends you have 100 %.

## Requirements

- MacBook Pro with a Touch Bar and Apple Silicon (the build targets arm64), macOS 15 (developed and tested on 15.8 / M1).
- Command Line Tools for Xcode (`xcode-select --install`): they provide `/usr/bin/python3`, and `swiftc` when you build from source.
- Node.js 18+ (from nodejs.org, Homebrew, or anywhere on your `PATH`; or set `TBL_NODE=/path/to/node`).
- For Codex limits: the ChatGPT desktop app or the `codex` CLI, signed in.
- For Claude limits: the Claude desktop app (it ships Claude Code) and a one‑time sign‑in to Claude Code in Terminal.

## Install

**From the latest release** (prebuilt app, no Swift build):

```bash
cd ~/Downloads
curl -fLO https://github.com/Genesius001/touchbar-layers/releases/latest/download/touchbar-layers.zip
unzip -oq touchbar-layers.zip && cd touchbar-layers && ./scripts/install.sh
```

The prebuilt app is ad‑hoc signed but not notarized by Apple. Downloading with `curl` as above works as is; if you download the zip in a browser instead, macOS may refuse to start the app, so use the commands above or build from source.

**From source:**

```bash
git clone https://github.com/Genesius001/touchbar-layers.git
cd touchbar-layers
./scripts/install.sh
```

Then, once:

1. **Enable the Fn buttons.** System Settings → General → Login Items & Extensions → Extensions → Quick Actions → **Touch Bar**, tick the five buttons. macOS does not allow apps to do this for you.
   The installer registers the buttons itself, but macOS still requires this one manual tick for buttons it has not seen before. If a button is missing from the Fn menu, this is the place to check.
2. **Set up Claude Code** (only for Claude limits). In Terminal run

   ```bash
   cd ~/Library/Application\ Support/touchbar-layers/probe && ~/.local/bin/claude
   ```

   sign in with your Claude subscription if asked, answer **Yes, I trust this folder** (it is an empty folder used only for the limit checks), then type `/exit`. TouchBar Layers never answers that prompt for you. Claude Code reports limits only for Claude Pro / Max subscriptions, and only after its first reply, so the Claude tile shows `N/A` until the first background check completes.
3. **Allow location** when macOS asks (only for local weather). Coordinates are rounded to 0.1° (about 11 km), saved locally, and sent in that rounded form to Open‑Meteo to fetch the forecast. Setting `"location": {"auto": false}` turns off location detection; the coordinates of the city you set in `settings.json` are then sent instead. To send nothing at all, remove the temperature and weather tiles from the Status layer.

Running `install.sh` again updates everything in place. It keeps your own `profiles.json` and `settings.json` and your Fn checkboxes (as long as the button titles stay the same). Use `./scripts/install.sh --reset-profiles` to go back to the default layout.

## Uninstall

```bash
./scripts/uninstall.sh --dry-run   # show what would be removed
./scripts/uninstall.sh             # remove everything
```

Rollback restores your original Touch Bar and Fn settings (saved on first install), removes only the Fn buttons this project created (tracked in `quick-actions.json`), background agents, the app, its settings, cache and logs, the Claude Code status line hook and the `claude` shim. It does not touch Node.js, your Claude Code sign‑in, or the location permission (System Settings → Privacy & Security → Location Services).

## How it works

```
                 ┌──────────────── Fn menu (Quick Actions) ───────────────┐
                 │  🤖 AI   📊 Status   ⚙️ System   📱 Native   📅 Apps  │
                 └───────────────────────┬────────────────────────────────┘
                                         │ tbl-switch.sh <id> → state.json + Darwin notification
                                         ▼
   ai-quota.mjs (Node, every 5 min) ──► ~/Library/Caches/touchbar-layers/*.json ──► TouchBarLayers.app (Swift)
     • Codex: codex app-server                    ▲                                  draws the layer with the
     • BTC / FX / weather                         │                                  private Touch Bar API
   claude-probe.py (every 10 min) ──► Claude Code ─┘ status line → rate_limits only
```

- **Profile switching.** Each layer is an Automator Quick Action shown in the Fn menu. It writes the active profile to `state.json` and posts a Darwin notification; the app redraws instantly. System Controls and Native switch the stock Touch Bar presentation mode instead of drawing anything.
- **Codex.** `ai-quota.mjs` talks to the local `codex app-server` over JSON‑RPC (`account/rateLimits/read`). The account id in the response is discarded.
- **Claude.** Claude Code passes `rate_limits` (5‑hour and 7‑day, percent used and reset time) to its status line command. Every 10 minutes `claude-probe.py` opens Claude Code in a pseudo‑terminal, asks the smallest model for a one‑letter reply, and the status line script saves **only** those numbers. No tokens are read, stored or refreshed.
- **Status data.** Crypto prices from Coinbase, exchange rates from open.er-api.com, weather from Open‑Meteo. All free, no API keys. Only the pairs that appear as tiles in your layout are requested.
- **No flicker.** Tiles update in place; during a refresh the previous values stay until new ones arrive.

### Customize your layers

Your own copies live in `~/Library/Application Support/touchbar-layers/`. Updates never overwrite them (`install.sh --reset-profiles` restores the defaults). After editing, switch to another layer and back with <kbd>Fn</kbd> to apply; new market tiles get their first value within five minutes.

**`profiles.json`** lists the layers and the tiles on each. Tile types: `quota`, `cliproxy` (see below), `appIcon`, `value`, `clock`, `vpn`, `disk`, `battery`, `weatherIcon`, `flexibleSpace`, `text`. Every tile can have `onTap` and `onLongPress` actions (`launchApp`, `openURL`, `refreshQuota`, `switchProfile`).

Rates and prices are `value` tiles. Put any pair in `source`:

```json
{ "type": "value", "label": "ETH",     "source": "crypto:ETH",  "format": "usd"  },
{ "type": "value", "label": "EUR/USD", "source": "fx:EUR/USD",  "format": "rate" },
{ "type": "value", "label": "USD/JPY", "source": "fx:USD/JPY",  "format": "rate" }
```

- `crypto:<SYMBOL>` is the USD price of any coin Coinbase lists, `fx:<BASE>/<QUOTE>` any pair of ISO currency codes.
- `format`: `usd` shows `$48.5K`, `rate` shows `1.09`, `temp` shows `30°`.
- Add apps to the Apps layer with `{ "type": "appIcon", "app": "/Applications/Slack.app", "width": 64, "onTap": { "action": "launchApp", "app": "/Applications/Slack.app" } }`. Apps that are not installed are skipped.
- `flexibleSpace` pushes the tiles around it apart, which is how the Status layer gets its left, centre and right groups.

**`settings.json`** controls weather: `"location": {"auto": true}` to follow your Mac's location, or `"auto": false` with a fixed `"weather": {"name": "Berlin", "lat": 52.52, "lon": 13.41}`.

### CLIProxyAPI usage and cost (optional)

If you route your AI tools through [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), a `cliproxy` tile shows how many tokens went through it, and an estimated cost. You can show one total, or one row per account (OAuth login or API key the proxy uses), model, provider or client key. Nothing changes until you add a `cliproxy` tile to a layer.

```json
{ "type": "cliproxy", "label": "Today", "period": "today", "groupBy": "total", "show": ["tokens", "cost", "requests"] },
{ "type": "cliproxy", "label": "5h", "period": "5h", "groupBy": "account", "limit": 3 }
```

| Field | Values | Default |
|---|---|---|
| `period` | `1h`, `5h`, `24h`, `today`, `7d`, `30d`, `month`, `all` (everything kept: `retainDays`, 35 by default) | `today` |
| `groupBy` | `total`, `account`, `model`, `provider`, `key` (the client API key used to call the proxy) | `total` |
| `match` | keep only rows whose name contains this text, e.g. one account | none |
| `limit` | rows shown, largest first | `3` |
| `show` | any of `tokens`, `cost`, `requests` | `tokens`, `cost` |

A row reads `● work 1.2M $3.40`. The dot is the account state the proxy reports: green ready, orange cooling down after a limit, red error, grey disabled. `+` after a cost means some requests had no price. Numbers older than 10 minutes turn grey with `~`. When there is no data, or the data is old and the collector knows why, the tile shows the reason: `no key`, `key?` (key rejected), `chmod 600` (key file readable by others), `bad URL`, `offline`, `stats off`, `API off` (management API disabled), `remote off` (the proxy refuses remote management) or `banned` (too many failed key checks; the collector waits before trying again).

**Claude limits through the proxy.** When Claude Code reports no limits (for example it runs through CLIProxyAPI, or the status line is not set up), the Claude tile falls back to the limits the proxy saw in Anthropic's rate-limit response headers. The collector reads them from `auth-files` every 5 minutes, so this needs a `cliproxy` tile and a working key. It shows the weekly window, and the 5-hour window when Anthropic sends it. With several Claude accounts the fullest window is shown. Limits from the Claude Code status line win when they exist.

**Set up the proxy** (in its `config.yaml`):

1. Set a management key: `management.secret-key` (`remote-management.secret-key` in older configs). The management API is off without one. If the proxy runs on another machine, also set `allow-remote: true` in the same section.
2. Turn on usage statistics: `observability.usage.usage-statistics-enabled: true` (top-level `usage-statistics-enabled` in older configs).
3. Optional: raise `observability.usage.redis-usage-queue-retention-seconds` (default 60, max 3600) so no usage is lost while the Mac sleeps or the collector restarts.

**Set up TouchBar Layers:** save the management key in a file only you can read. This command asks for the key, so it stays out of your shell history and is never shown on screen:

```bash
(umask 077; read -rs -p 'CLIProxyAPI management key: ' K && printf '%s' "$K" > ~/Library/Application\ Support/touchbar-layers/cliproxy.key); echo
```

The collector refuses a key file that other users can read (the tile says `chmod 600`). Then point `settings.json` at the proxy if it is not on `http://127.0.0.1:8317`. Plain `http` is accepted only for this Mac (`127.0.0.1`, `localhost`, `::1`), because the key would cross the network unencrypted; use `https` for a proxy on another machine, or set `"allowInsecureHttp": true` if you accept that risk on a network you trust.

```json
"cliproxy": {
  "baseUrl": "http://127.0.0.1:8317",
  "managementKeyFile": "~/Library/Application Support/touchbar-layers/cliproxy.key",
  "retainDays": 35,
  "pricing": {
    "claude-sonnet-*": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 },
    "gpt-5*":          { "input": 1.25, "output": 10, "cacheRead": 0.125 }
  }
}
```

**How it works.** CLIProxyAPI publishes one usage record per request on `GET /v0/management/usage-queue`. Reading the queue removes the records, and the proxy keeps them for only `redis-usage-queue-retention-seconds`. So the collector drains the queue every 15 seconds. It appends each page at once to a journal, and every 5 minutes folds the journal into a ledger of 15-minute totals (`~/Library/Caches/touchbar-layers/cliproxy-ledger.json`, kept for `retainDays`, 1 to 400). A restart therefore loses at most the page being read, and nothing is counted twice. Periods longer than `retainDays` show only what is kept. Every 5 minutes it also reads `/v0/management/auth-files` for account names and states. Rolling periods (`5h`, `24h`, …) are accurate to one 15-minute bucket; `today` and `month` follow your Mac's time zone. The ledger starts empty: usage from before the tile was added is not shown.

**Cost is an estimate.** It is tokens × the `pricing` you set, in USD per million tokens. Each model is matched by exact name first, then by the longest pattern with `*`. `cacheRead` and `cacheWrite` default to the `input` price. If the upstream reports its own cost (OpenRouter does), that cost is used instead. Models without a price show no cost. No prices are built in, and the example values above may be out of date, so copy current prices from your provider. A request is priced when it is recorded, so a later price change does not reprice the past. On a subscription login (Claude or ChatGPT through the proxy), the cost is what the same tokens would cost at API prices, not what you pay.

**One reader per queue.** Each record reaches only one client. If another tool also drains `usage-queue`, each one sees only part of the usage. While a client is subscribed to the proxy's Redis-compatible usage stream, records go to that subscriber and none reach the queue.

**The management key is powerful.** It can read and change the proxy's whole configuration, so keep it in the key file only (not in a LaunchAgent plist, which other users can read). If it leaks, change `secret-key` in the proxy and save the new key with the command above; the collector notices the new file at once.

## Privacy and costs, honestly

- **Keychain is never touched.** Earlier designs read the Claude OAuth token; this project deliberately does not.
- **Claude checks use your subscription.** Every check is a real one‑letter request to the smallest model, about 144 a day, which costs a tiny part of your Claude limit. Change `StartInterval` in `com.touchbarlayers.claude-probe.plist` to check less often, or remove that agent to turn Claude checks off.
- **Only official endpoints and local CLIs** for Codex and Claude.
- **Weather needs a location.** With automatic location on (the default), your coordinates rounded to 0.1° are sent to Open‑Meteo; with it off, the coordinates of the city in `settings.json` are sent. Remove the weather tiles to send none. Market data requests (Coinbase, open.er-api.com) contain no personal data.
- **Claude checks run only when the status line is ours.** If your Claude Code already has its own status line, the installer leaves it alone and does not start the background checks, so no limit is spent for nothing.
- **CLIProxyAPI stays local and off by default.** Only when a `cliproxy` tile is in your layout does the collector call your proxy, at the address you set. It sends the management key (use `https` if the proxy is on another machine) and never logs or caches it. The ledger keeps token counts per account, model and client key. Client keys are stored as a short hash with their last 4 characters; accounts without an e-mail (upstream API keys) as `…` and their last 4 characters. Account names (the proxy's label, e-mail or file name) are cut to the part before `@` wherever an e-mail appears, so full addresses are not stored or shown.
- Caches are written with mode `0600` and contain only percentages, reset times, public prices and, with a `cliproxy` tile, token totals.

## Caveats

- **Private API.** Custom layers use Apple's private `DFRFoundation` framework (the same approach as MTMR and Pock). It works on macOS 15 but may break in a future release. No SIP changes, no code injection.
- **Fn button order** is decided by macOS (it sorts by title) and cannot be set by the app.
- **Quick Action latency.** macOS takes about a second to run a Quick Action, so very fast consecutive switches can be dropped.
- **Ad‑hoc signing.** The app is built locally and signed ad hoc. After a rebuild macOS may ask for the location permission again.
- Code comments and installer messages are partly in Russian. Translations are welcome.

## Development

```bash
~/.local/node/bin/node --test test/*.test.mjs   # unit tests for the data layer (Node 18+)
./scripts/build-app.sh                       # build the Swift app into build/
~/.local/node/bin/node ai-quota.mjs --once   # one collection pass, prints a summary
```

Project layout:

```
app/Sources/        Swift app: private Touch Bar wrapper, layers, tiles
ai-quota.mjs        collector daemon (Codex, Claude status line file, CLIProxyAPI usage, market data, weather)
lib/                pure functions, covered by tests
scripts/            install, uninstall, Quick Action generator, Claude probe and status line
config/             default profiles and settings
```

## Contributing

Issues and pull requests are welcome, especially new tile types, other AI providers, English translations of comments and messages, and testing on other Touch Bar Macs.

## License

[MIT](LICENSE)

*Not affiliated with Apple, OpenAI or Anthropic. ChatGPT, Codex, Claude and Touch Bar are trademarks of their respective owners.*
