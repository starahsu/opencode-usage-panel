# OpenCode Usage Panel

See every AI subscription quota you own, in one glance, without leaving OpenCode.

![Usage Panel screenshot](docs/screenshot.png)

Usage Panel is a GUI plugin for [OpenCode](https://opencode.ai) that pins a
quota dashboard to the left-sidebar footer. If you juggle Claude, ChatGPT,
Antigravity, OpenCode Go and Muse subscriptions, you know the ritual:
open five websites, check five reset timers, guess which window to burn
first. This panel replaces all of that.

## What it shows

- **Five providers in one list** — Claude, GPT (ChatGPT/Codex), AGY
  (Antigravity), OpenCode Go, and Muse.
- **Both windows per provider** — remaining quota for the 5-hour window and
  the 7-day window, as bars you can read at a glance.
- **Reset markers** — a tick on each bar shows where the next reset falls,
  so you can tell whether a window refills before you run dry.
- **Surprise-reset aware** — when a provider refills a window early
  (holiday resets, unannounced top-ups), the panel detects the jump and
  recomputes the expected next reset instead of showing a stale timer.
- **Auto-refresh** — quota data updates in the background, with a manual
  refresh button when you want the number *now*.
- **Snapshot export** — writes a machine-readable usage snapshot to
  `~/.agent-kit/usage/usage.json` every 30 minutes, so your other agents
  and scripts can plan around the same numbers.

## Requirements

- OpenCode with GUI plugin support (developed against the 2.6.x GUI)
- Windows (the data collectors run through PowerShell)
- Existing local logins for the providers you want to see — the panel reads
  the login state already on your machine. No API keys to paste, and no
  credentials are bundled with or sent anywhere by this plugin beyond each
  provider's own usage endpoint.

Providers you don't subscribe to simply show as unavailable.

## Install

Clone this repository into your OpenCode config directory:

```powershell
cd $env:USERPROFILE\.config\opencode
git clone https://github.com/starahsu/opencode-usage-panel.git usage-panel
```

Then add the folder to the `plugin` array in `opencode.json`:

```jsonc
{
  "plugin": [
    "C:/Users/<you>/.config/opencode/usage-panel"
  ]
}
```

Restart OpenCode. The Usage panel appears in the left-sidebar footer.

## Layout

- `gui/init.js` — plugin entry point and quota collectors
- `gui/plugin.toml` — plugin manifest
- `gui/icons/` — provider icons
- `package.json` — package metadata

## License

MIT
