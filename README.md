# OpenCode Usage Panel

A GUI plugin for OpenCode that shows quota usage in the left-sidebar footer:
Claude, GPT, AGY, OpenCode Go, and Muse.

Each row shows the remaining quota for its 5-hour and 7-day windows, with
markers for the next reset time. Unexpected quota resets (for example,
holiday resets that refill a window early) are taken into account when
estimating the next reset.

## Layout

- `gui/init.js` — plugin entry point
- `gui/plugin.toml` — plugin manifest
- `gui/icons/` — provider icons
- `package.json` — package metadata

## Notes

The plugin reads existing local login state on your own machine to query
each provider's usage endpoint. No credentials are bundled with this
repository.
