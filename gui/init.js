// Usage: a right-side Panel tab showing quota for Claude, GPT, AGY,
// OC-Go and Muse. Quota data is fetched by a short PowerShell child
// process (process capability); tokens/keys never reach this plugin.
// Sessions tree lives in the separate subagent-model-panel plugin.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// PowerShell scripts go through -EncodedCommand (base64 UTF-16LE), never
// -Command: the host's process-arg quoting strips embedded double quotes,
// which turned the quota script into a parse error (exit 1, empty stderr,
// whole panel "quota error: exit 1") on 2026-12-29.
function encodePowerShellCommand(script) {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  let i = 0;
  const byteAt = (idx) => {
    const code = script.charCodeAt(idx >> 1);
    return idx % 2 === 0 ? code & 0xff : (code >> 8) & 0xff;
  };
  const total = script.length * 2;
  while (i < total) {
    const b0 = byteAt(i++);
    const b1 = i < total ? byteAt(i++) : null;
    const b2 = i < total ? byteAt(i++) : null;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 === null ? 0 : b1 >> 4)];
    out += b1 === null ? "=" : alphabet[((b1 & 15) << 2) | (b2 === null ? 0 : b2 >> 6)];
    out += b2 === null ? "=" : alphabet[b2 & 63];
  }
  return out;
}
function psArgs(script) {
  return ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShellCommand(script)];
}

// Damage segment (fighting-game HP bar): recent usage drawn dark red
// right after the remaining fill. 5h bar shows last 1h usage, 7d bar
// last 1d, 30d bar last 7d. Usage APIs only report current
// utilization, so the panel snapshots every fetch into
// %TEMP%\opencode\usage-history.jsonl and diffs against the snapshot
// nearest the lookback target. No history yet = no damage segment;
// it grows in as snapshots accumulate. Never fabricated.
const DAMAGE_COLOR = "#7a1f1f";
const HISTORY_KEEP_MS = 8 * 24 * 60 * 60 * 1000;
const HISTORY_MIN_GAP_MS = 4 * 60 * 1000;
const HISTORY_WINDOWS = {
  claude: ["five_hour", "seven_day"],
  gpt: ["five_hour", "seven_day"],
  agy: ["gemini_5h", "gemini_7d"],
  go: ["five_hour", "seven_day", "monthly"],
  muse: ["seven_day"],
};
function damageLookbackMs(hours) {
  if (hours <= 5) return 60 * 60 * 1000;
  if (hours <= 168) return 24 * 60 * 60 * 1000;
  return 7 * 24 * 60 * 60 * 1000;
}
function snapshotFromQuota(data, now) {
  const v = {};
  const a = {};
  for (const provider of Object.keys(HISTORY_WINDOWS)) {
    const section = data && data[provider];
    if (!section || section.error || section.hidden) continue;
    for (const key of HISTORY_WINDOWS[provider]) {
      const w = section[key];
      if (w && typeof w.utilization === "number") {
        v[provider + "." + key] = w.utilization;
        // Anchor (resets_at) rides along so sneaky-reset detection can
        // tell an unscheduled refill from a scheduled reset and can
        // back-calculate the event time from the new anchor.
        if (typeof w.resets_at === "string") a[provider + "." + key] = w.resets_at;
      }
    }
  }
  return Object.keys(v).length ? { t: now, v: v, a: a } : null;
}

// Sneaky (unscheduled) resets: remaining jumps up >5pts while the
// previous reset anchor is still in the future, or the anchor moves
// >1h on a started window. Same rules as the quota-sneaky-reset
// monitor (~/workspace/quota-watch/check.py). Event time is
// back-calculated from the new anchor minus the window length
// (anchor = event + window), never the detection time; when the
// anchor did not move the event time is unknown and stays null.
const RESET_WINDOW_HOURS = {
  "claude.five_hour": 5, "claude.seven_day": 168,
  "gpt.five_hour": 5, "gpt.seven_day": 168,
  "agy.gemini_5h": 5, "agy.gemini_7d": 168,
  "go.five_hour": 5, "go.seven_day": 168, "go.monthly": 720,
  "muse.seven_day": 168,
};
const RESET_EVENT_LABELS = {
  claude: "Claude", gpt: "GPT", agy: "AGY", go: "OC-Go", muse: "Muse",
};
function detectResetEvents(prev, cur) {
  const events = [];
  if (!prev || !cur || !prev.v || !cur.v) return events;
  for (const key of Object.keys(cur.v)) {
    if (typeof prev.v[key] !== "number") continue;
    const prevAnchor = prev.a && prev.a[key] ? new Date(prev.a[key]).getTime() : NaN;
    const curAnchor = cur.a && cur.a[key] ? new Date(cur.a[key]).getTime() : NaN;
    // No previous anchor (pre-2026-12-29 snapshots): cannot tell a
    // sneaky refill from a scheduled reset, so do not guess.
    if (isNaN(prevAnchor)) continue;
    const expectedReset = prevAnchor <= cur.t + 10 * 60 * 1000;
    const remainingJump = prev.v[key] - cur.v[key];
    const anchorMoved =
      !isNaN(curAnchor) && Math.abs(curAnchor - prevAnchor) > 60 * 60 * 1000;
    const sneaky =
      !expectedReset &&
      (remainingJump > 5 ||
        (anchorMoved && prev.v[key] > 0 && cur.v[key] > 0));
    if (!sneaky) continue;
    const hours = RESET_WINDOW_HOURS[key];
    let at = null;
    if (hours && !isNaN(curAnchor) && curAnchor !== prevAnchor) {
      const candidate = curAnchor - hours * 60 * 60 * 1000;
      // Only trust the back-calculation when it lands inside the
      // observation bracket (with slack for anchor rounding).
      if (candidate >= prev.t - 60 * 60 * 1000 && candidate <= cur.t + 5 * 60 * 1000) {
        at = candidate;
      }
    }
    events.push({
      key: key,
      at: at,
      detectedAt: cur.t,
      remainingOld: Math.round((100 - prev.v[key]) * 10) / 10,
      remainingNew: Math.round((100 - cur.v[key]) * 10) / 10,
      anchorOld: prev.a[key],
      anchorNew: cur.a && cur.a[key] ? cur.a[key] : null,
    });
  }
  return events;
}
function resetEventId(ev) {
  return (
    ev.key + "|" + (ev.anchorOld || "") + "|" + (ev.anchorNew || "") +
    "|" + (ev.at || "")
  );
}
function formatResetEvent(ev) {
  const dot = ev.key.indexOf(".");
  const provider = RESET_EVENT_LABELS[ev.key.slice(0, dot)] || ev.key.slice(0, dot);
  const win = ev.key.slice(dot + 1);
  const winLabel = win === "seven_day" || win === "gemini_7d" ? "7d"
    : win === "five_hour" || win === "gemini_5h" ? "5h"
    : win === "monthly" ? "mo" : win;
  const when = ev.at
    ? formatDate(new Date(ev.at).toISOString())
    : formatDate(new Date(ev.detectedAt).toISOString()).slice(0, 5) + " 偵測";
  return (
    provider + " " + winLabel + " " + when + " " +
    Math.round(ev.remainingOld) + "→" + Math.round(ev.remainingNew) + "%"
  );
}
// Recent usage in percentage points for one window. Baseline is the
// snapshot closest to (now - lookback) at or before it; if the oldest
// snapshot is well after the target there is not enough history yet
// and the answer is 0. A utilization drop versus the baseline means
// the window reset inside the lookback, so everything currently used
// was spent after the reset (inside the lookback): delta = current.
// (If usage re-climbed past the baseline after a reset this
// undercounts; the pre-reset part is unknowable from snapshots.)
function damageDelta(history, key, lookbackMs, now, currentUtil) {
  if (typeof currentUtil !== "number" || !Array.isArray(history)) return 0;
  const target = now - lookbackMs;
  let baseline = null;
  let oldest = null;
  for (const snap of history) {
    if (!snap || typeof snap.t !== "number" || !snap.v) continue;
    if (typeof snap.v[key] !== "number") continue;
    if (!oldest || snap.t < oldest.t) oldest = snap;
    if (snap.t <= target && (!baseline || snap.t > baseline.t)) baseline = snap;
  }
  if (!baseline) {
    // History does not cover the full lookback yet: draw the partial
    // damage since the oldest snapshot rather than nothing.
    if (!oldest) return 0;
    baseline = oldest;
  }
  const base = baseline.v[key];
  const delta = currentUtil >= base ? currentUtil - base : currentUtil;
  return Math.max(0, Math.min(Math.round(currentUtil), Math.round(delta)));
}
// Sneaky-reset events persist in their own jsonl (seeded from the
// monitor's records for 2026-12-26..29, appended by detection after
// that) so they survive panel reloads and history trimming.
const RESET_EVENTS_READ_SCRIPT = [
  "$evPath = Join-Path $env:TEMP 'opencode\\quota-reset-events.jsonl'",
  "if (-not (Test-Path $evPath)) { exit 0 }",
  "try { Get-Content $evPath -Raw } catch {}",
].join("\n");
function resetEventsAppendScript(line) {
  const q = "'" + String(line).replace(/'/g, "''") + "'";
  return [
    "$evDir = Join-Path $env:TEMP 'opencode'",
    "if (-not (Test-Path $evDir)) { New-Item -ItemType Directory -Force $evDir | Out-Null }",
    "$evPath = Join-Path $evDir 'quota-reset-events.jsonl'",
    "Add-Content -Path $evPath -Value " + q + " -Encoding UTF8",
  ].join("\n");
}
const HISTORY_READ_SCRIPT = [
  "$histPath = Join-Path $env:TEMP 'opencode\\usage-history.jsonl'",
  "if (-not (Test-Path $histPath)) { exit 0 }",
  "try { Get-Content $histPath -Raw } catch {}",
].join("\n");
function historyAppendScript(line) {
  const q = "'" + String(line).replace(/'/g, "''") + "'";
  return [
    "$histDir = Join-Path $env:TEMP 'opencode'",
    "if (-not (Test-Path $histDir)) { New-Item -ItemType Directory -Force $histDir | Out-Null }",
    "$histPath = Join-Path $histDir 'usage-history.jsonl'",
    "$cutoff = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - " + HISTORY_KEEP_MS,
    "$lines = @()",
    "if (Test-Path $histPath) {",
    "  foreach ($l in (Get-Content $histPath)) {",
    "    try { $o = $l | ConvertFrom-Json } catch { continue }",
    "    if ([long]$o.t -ge $cutoff) { $lines += $l }",
    "  }",
    "}",
    "$lines += " + q,
    "if ($lines.Count -gt 3000) { $lines = $lines[($lines.Count - 3000)..($lines.Count - 1)] }",
    "[IO.File]::WriteAllLines($histPath, [string[]]$lines, (New-Object Text.UTF8Encoding $false))",
  ].join("\n");
}

// Root-row icon by agent. Subagents opened as roots (reviewer/general/

// ---- Usage (quota) data + rendering, moved from claude-quota-panel ----
const QUOTA_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$result = [ordered]@{}",
  "try {",
  "  $cred = Get-Content \"$env:USERPROFILE\\.claude\\.credentials.json\" -Raw | ConvertFrom-Json",
  "  $token = $cred.claudeAiOauth.accessToken",
  "  if (-not $token) { throw 'No Claude Code login found' }",
  "  $headers = @{ Authorization = \"Bearer $token\"; 'anthropic-beta' = 'oauth-2025-04-20' }",
  "  $knownExpiry = [DateTimeOffset]::Parse('2026-12-19T15:46:02Z')",
  "  $profCache = $null",
  "  try { $profCache = Get-Content \"$env:TEMP\\claude-quota-profile.json\" -Raw | ConvertFrom-Json } catch {}",
  "  $nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()",
  "  $probe = $true",
  "  if ($profCache) {",
  "    $age = $nowUnix - [long]$profCache.checked_at",
  "    $interval = 86400",
  "    if (-not $profCache.subscribed) { $interval = 3600 }",
  "    if ($profCache.subscribed -and [DateTimeOffset]::UtcNow -ge $knownExpiry) { $interval = 3600 }",
  "    $crossedExpiry = ([long]$profCache.checked_at -lt $knownExpiry.ToUnixTimeSeconds()) -and ([DateTimeOffset]::UtcNow -ge $knownExpiry)",
  "    $credNewer = $false",
  "    try { $credNewer = ([DateTimeOffset](Get-Item \"$env:USERPROFILE\\.claude\\.credentials.json\").LastWriteTimeUtc).ToUnixTimeSeconds() -gt [long]$profCache.checked_at } catch {}",
  "    if ($age -lt $interval -and -not $crossedExpiry -and -not $credNewer) { $probe = $false }",
  "  }",
  "  if ($probe) {",
  "    try {",
  "      $prof = Invoke-RestMethod -Uri 'https://api.anthropic.com/api/oauth/profile' -Headers $headers -TimeoutSec 20",
  "      $org = $prof.organization",
  "      $subscribed = ($org.organization_type -in @('claude_pro','claude_max','claude_team','claude_enterprise')) -and ((-not $org.subscription_status) -or $org.subscription_status -eq 'active')",
  "      $profCache = @{ checked_at = $nowUnix; subscribed = [bool]$subscribed }",
  "      try { [IO.File]::WriteAllText(\"$env:TEMP\\claude-quota-profile.json\", ($profCache | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false)) } catch {}",
  "    } catch {}",
  "  }",
  "  if ($profCache -and -not $profCache.subscribed) { $result.claude = @{ hidden = $true } } else {",
  "  $r = Invoke-RestMethod -Uri 'https://api.anthropic.com/api/oauth/usage' -Headers $headers -TimeoutSec 20",
  "  $result.claude = [ordered]@{",
  "    five_hour = @{ utilization = $r.five_hour.utilization; resets_at = $r.five_hour.resets_at }",
  "    seven_day = @{ utilization = $r.seven_day.utilization; resets_at = $r.seven_day.resets_at }",
  "    contract_expires_at = $(if ([DateTimeOffset]::UtcNow -lt $knownExpiry) { '2026-12-19T15:46:02Z' } else { $null })",
  "  }",
  "  try { [IO.File]::WriteAllText(\"$env:TEMP\\claude-quota-cache.json\", ($result.claude | ConvertTo-Json -Compress -Depth 6), [Text.UTF8Encoding]::new($false)) } catch {}",
  "  }",
  "} catch {",
  "  $cached = $null",
  "  try { $cached = Get-Content \"$env:TEMP\\claude-quota-cache.json\" -Raw | ConvertFrom-Json } catch {}",
  "  if ($cached) { $result.claude = $cached }",
  "  elseif ([int]$_.Exception.Response.StatusCode -eq 429) { $result.claude = @{ error = 'rate limited, retrying' } }",
  "  else { $result.claude = @{ error = 'fetch failed' } }",
  "}",
  "try {",
  "  $authPath = \"$env:USERPROFILE\\.codex\\auth.json\"",
  "  $auth = Get-Content $authPath -Raw | ConvertFrom-Json",
  "  function Get-GptUsage($accessToken) {",
  "    $h = @{ Authorization = \"Bearer $accessToken\"; 'ChatGPT-Account-Id' = $auth.tokens.account_id }",
  "    Invoke-RestMethod -Uri 'https://chatgpt.com/backend-api/wham/usage' -Headers $h -TimeoutSec 20",
  "  }",
  "  $gptToken = $auth.tokens.access_token",
  "  try { $u = Get-GptUsage $gptToken }",
  "  catch {",
  "    $body = @{ grant_type = 'refresh_token'; client_id = 'app_EMoamEEZ73f0CkXaXp7hrann'; refresh_token = $auth.tokens.refresh_token; scope = 'openid profile email' }",
  "    $tok = Invoke-RestMethod -Uri 'https://auth.openai.com/oauth/token' -Method Post -Body $body -ContentType 'application/x-www-form-urlencoded' -TimeoutSec 20",
  "    $auth.tokens.access_token = $tok.access_token",
  "    if ($tok.refresh_token) { $auth.tokens.refresh_token = $tok.refresh_token }",
  "    if ($tok.id_token) { $auth.tokens.id_token = $tok.id_token }",
  "    $auth.last_refresh = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')",
  "    [IO.File]::WriteAllText($authPath, ($auth | ConvertTo-Json -Depth 10), [Text.UTF8Encoding]::new($false))",
  "    $gptToken = $tok.access_token",
  "    $u = Get-GptUsage $gptToken",
  "  }",
  "  $contractExpiresAt = $null",
  "  try {",
  "    $h = @{ Authorization = \"Bearer $gptToken\"; 'ChatGPT-Account-Id' = $auth.tokens.account_id }",
  "    $sub = Invoke-RestMethod -Uri ('https://chatgpt.com/backend-api/subscriptions?account_id=' + $auth.tokens.account_id) -Headers $h -TimeoutSec 20",
  "    $contractExpiresAt = $sub.active_until",
  "    if (-not $contractExpiresAt) { $contractExpiresAt = $sub.entitlement.renews_at }",
  "  } catch {}",
  "  function Convert-Window($w) {",
  "    if (-not $w) { return $null }",
  "    @{ utilization = $w.used_percent; resets_at = [DateTimeOffset]::FromUnixTimeSeconds([long]$w.reset_at).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ') }",
  "  }",
  "  $result.gpt = [ordered]@{",
  "    five_hour = Convert-Window $u.rate_limit.primary_window",
  "    seven_day = Convert-Window $u.rate_limit.secondary_window",
  "    contract_expires_at = $contractExpiresAt",
  "  }",
  "} catch { $result.gpt = @{ error = $_.Exception.Message } }",
  "try {",
  "  $py = @'",
  "import sqlite3, os, json, urllib.request",
  "p = os.path.expandvars(r'%USERPROFILE%\\.local\\share\\opencode\\opencode.db')",
  "con = sqlite3.connect('file:' + p + '?mode=ro', uri=True, timeout=10)",
  "row = con.execute(\"select value from credential where integration_id='opencode-go' and active=1\").fetchone()",
  "key = json.loads(row[0])['key']",
  "req = urllib.request.Request('https://opencode.ai/zen/go/v1/usage', headers={'Authorization': 'Bearer ' + key, 'User-Agent': 'opencode/2.6.0', 'Accept': 'application/json'})",
  "print(urllib.request.urlopen(req, timeout=20).read().decode())",
  "'@",
  "  $goRaw = $py | python - 2>$null",
  "  if (-not $goRaw) { throw 'OpenCode Go usage fetch failed' }",
  "  $go = ($goRaw -join \"`n\") | ConvertFrom-Json",
  "  function Convert-GoWindow($w) {",
  "    if (-not $w) { return $null }",
  "    @{ utilization = $w.percent; resets_at = $w.resetsAt }",
  "  }",
  "  $result.go = [ordered]@{",
  "    five_hour = Convert-GoWindow $go.usage.rolling",
  "    seven_day = Convert-GoWindow $go.usage.weekly",
  "    monthly = Convert-GoWindow $go.usage.monthly",
  "  }",
  "} catch { $result.go = @{ error = $_.Exception.Message } }",
  "try {",
  "  $agyExe = \"$env:LOCALAPPDATA\\agy\\bin\\agy.exe\"",
  "  $agyRaw = & $agyExe usage --json 2>$null",
  "  if ($LASTEXITCODE -ne 0 -or -not $agyRaw) { throw 'agy not signed in (run agy once to sign in)' }",
  "  $agy = ($agyRaw -join \"`n\") | ConvertFrom-Json",
  "  $buckets = @{}",
  "  foreach ($g in $agy.command.data.groups) { foreach ($b in $g.buckets) { $buckets[$b.id] = $b } }",
  "  function Convert-AgyBucket($id) {",
  "    $b = $buckets[$id]",
  "    if (-not $b) { return $null }",
  "    $reset = $null",
  "    if ($b.reset_time -and ([DateTime]$b.reset_time).Year -gt 1970) { $reset = ([DateTimeOffset]$b.reset_time).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ') }",
  "    if ($b.disabled) { return @{ utilization = $null; resets_at = $reset } }",
  "    @{ utilization = [math]::Round((1 - [double]$b.remaining_fraction) * 100, 1); resets_at = $reset }",
  "  }",
  "  $result.agy = [ordered]@{",
  "    gemini_5h = Convert-AgyBucket 'gemini-5h'",
  "    gemini_7d = Convert-AgyBucket 'gemini-weekly'",
  "    claude_5h = Convert-AgyBucket '3p-5h'",
  "    claude_7d = Convert-AgyBucket '3p-weekly'",
  "  }",
  "} catch { $result.agy = @{ error = $_.Exception.Message } }",
  // Muse has no quota API reachable from the PC; a Muse-side hook
  // queries subscription status every 30m and writes this file.
  "try {",
  "  $musePath = Join-Path $env:TEMP 'opencode\\muse-usage.json'",
  "  if (-not (Test-Path $musePath)) { throw 'no data yet' }",
  "  $result.muse = Get-Content $musePath -Raw | ConvertFrom-Json",
  "} catch { $result.muse = @{ error = $_.Exception.Message } }",
  "$result | ConvertTo-Json -Compress -Depth 6",
].join("\n");

const QUOTA_REFRESH_SECONDS = 300;

function pad(n) {
  return n < 10 ? "0" + n : "" + n;
}

function formatReset(iso, hours) {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (isNaN(parsed.getTime())) return "";
  // Time remaining until reset.
  const ms = Math.max(0, parsed.getTime() - Date.now());
  const fmt = (v) => (v < 10 ? v.toFixed(1) : v.toFixed(0));
  if (ms <= 0) return "0m";
  if (ms < 60 * 60 * 1000) return Math.max(1, Math.ceil(ms / 60000)) + "m";
  if (ms >= 24 * 60 * 60 * 1000) return fmt(ms / 86400000) + "d";
  return fmt(ms / 3600000) + "h";
}

function formatDate(iso) {
  if (!iso) return "";
  const parsed = new Date(iso);
  if (isNaN(parsed.getTime())) return "";
  const d = new Date(parsed.getTime() + 8 * 60 * 60 * 1000);
  return (
    pad(d.getUTCMonth() + 1) + "/" + pad(d.getUTCDate()) + " " +
    pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes())
  );
}

function remainingPct(w) {
  if (!w || typeof w.utilization !== "number") return null;
  return Math.max(0, 100 - Math.round(w.utilization));
}

// pct is remaining quota: red when empty, yellow when nearly empty or
// when the fill ends left of the remaining-time tick (burning too fast).
function toneColor(pct, behind) {
  const used = 100 - pct;
  if (used >= 95) return "#EC5650";
  if (used >= 85) return "#DB6D28";
  if (used >= 70) return "#D29922";
  return "#41B253";
}

// Fraction of the window length still remaining until a timestamp.
// Same direction as the remaining-quota fill, so a tick can be compared
// directly against the fill end. Used for the reset tick (white) and
// the contract-expiry tick (red).
function pctUntil(iso, hours) {
  if (!iso || !hours) return null;
  const at = new Date(iso).getTime();
  if (isNaN(at)) return null;
  const total = hours * 60 * 60 * 1000;
  const pct = ((at - Date.now()) / total) * 100;
  // Whole percents only: fractional tick positions land between physical
  // pixels and anti-alias into lines that look thicker than the rest.
  return Math.round(Math.max(0, Math.min(100, pct)));
}

function timeLeftPct(w, hours) {
  return w ? pctUntil(w.resets_at, hours) : null;
}

// GPT 7d only: the next sneaky reset is expected a day after the latest
// one. An estimate, so it is dropped once it passes (or if the official
// reset comes first) and the official resets_at applies again.
function expectedResetIso(ev, w, now) {
  if (!ev || ev.key !== "gpt.seven_day" || !ev.at || !w || !w.resets_at) return null;
  const expected = ev.at + 24 * 60 * 60 * 1000;
  return expected > now && expected < new Date(w.resets_at).getTime()
    ? new Date(expected).toISOString()
    : null;
}

// events is sorted oldest first, so the last match is the latest.
function latestResetEvent(events, key) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].key === key) return events[i];
  }
  return null;
}

// Bar segment of widthPct% of the bar, filled fillPct% with color.
// bg is the unfilled track color behind the fill.
function segment(key, widthPct, fillPct, color, grow, bg) {
  const props = { key: key, h: 5, clip: true, fill: bg || "#454545" };
  if (grow) props.grow = 1;
  else props.w = widthPct + "%";
  return ui.box(props, [
    ui.box({
      key: "fill",
      w: Math.max(0, Math.min(100, fillPct)) + "%",
      h: 5,
      fill: color || "text-base",
    }),
  ]);
}

function windowCell(label, w, hours, grayed, contractExpiresAt, barScale, damage, ageInfo, resetEvent) {
  const scale = barScale || 1;
  const barWidth = scale === 1 ? "full" : scale * 100 + "%";
  const pct = remainingPct(w);
  const expected = expectedResetIso(resetEvent, w, Date.now());
  const expectedHelp = expected
    ? "預期明早偷偷 reset（估計，非確定）；官方 reset " + formatDate(w.resets_at)
    : undefined;
  const elapsed =
    pct === null ? null : expected ? pctUntil(expected, hours) : timeLeftPct(w, hours);
  const behind = elapsed !== null && pct < elapsed;
  // A longer window at 0% makes this shorter window unusable, so the
  // whole cell goes gray instead of showing its own remaining quota.
  // Otherwise the bar fill and the percentage share one color.
  const color = grayed
    ? "text-weak"
    : pct === null
      ? undefined
      : toneColor(pct, behind);
  const resetColor = grayed ? "text-weak" : "#E5E5E5";
  const labelColor = grayed ? "text-weak" : "#A0A0A0";
  // A 0%-used short window can still be running (the auto-ping opens it
  // with a tiny request that rounds to 0%). Inactive windows report a
  // sliding resets_at a full window away; an active one has a fixed
  // reset sooner than that. Only hide the countdown for the sliding
  // case, otherwise the panel looks like the ping never happened.
  const resetMsLeft = w && w.resets_at ? new Date(w.resets_at).getTime() - Date.now() : NaN;
  const windowInactive =
    hours <= 5 &&
    w &&
    w.utilization === 0 &&
    (isNaN(resetMsLeft) || resetMsLeft >= hours * 60 * 60 * 1000 - 120000);
  const reset = expected
    ? "~" + formatReset(expected, hours)
    : w && !windowInactive ? formatReset(w.resets_at, hours) : "--";
  // Damage segment: recent usage (percentage points) drawn dark red
  // immediately right of the remaining fill, clamped to the used part.
  const damagePct =
    grayed || pct === null || !damage
      ? 0
      : Math.max(0, Math.min(100 - pct, Math.round(damage)));
  const damageEnd = pct === null ? 0 : pct + damagePct;
  let bar;
  if (elapsed === null) {
    const parts = [0, pct || 0, damageEnd, 100]
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => a - b);
    bar = ui.row(
      { key: "bar", w: barWidth, minW: 40 * scale, h: 5, radius: 3, clip: true, gap: 0 },
      parts.slice(0, -1).map((start, i) => {
        const width = parts[i + 1] - start;
        return ui.box({
          key: "seg-" + i,
          w: width + "%",
          h: 5,
          fill:
            start < (pct || 0)
              ? color || "text-base"
              : start < damageEnd
                ? DAMAGE_COLOR
                : "#454545",
        });
      })
    );
  } else {
    // Remaining fill, with a white tick at the remaining-time position:
    // fill ahead of the tick means quota is burning slower than time.
    // The track left of the white tick is dark red, so any shortfall
    // against the remaining time shows as red instead of gray. A red
    // tick marks contract expiry interpolated on the window timeline
    // in the bar's remaining direction:
    // 100% - (expiry - window start) / window length
    //      = (reset - expiry) / window length,
    // where the window start is reset time minus the window length.
    // Shown only when expiry falls inside this window.
    const resetMs = w && w.resets_at ? new Date(w.resets_at).getTime() : NaN;
    const contractMs = contractExpiresAt
      ? new Date(contractExpiresAt).getTime()
      : NaN;
    const windowMs = hours * 60 * 60 * 1000;
    const contractRaw =
      isNaN(resetMs) || isNaN(contractMs)
        ? null
        : Math.round(((resetMs - contractMs) / windowMs) * 100);
    const contractPct =
      contractRaw !== null && contractRaw > 0 && contractRaw < 100
        ? contractRaw
        : null;
    const points = [0, elapsed, 100];
    if (contractPct !== null && contractPct !== elapsed) {
      points.push(contractPct);
    }
    // Split at the fill end and damage end so the dark-red segment
    // aligns exactly; ticks stay as dividers above it.
    if (damagePct > 0) {
      if (pct > 0 && pct < 100) points.push(pct);
      if (damageEnd > 0 && damageEnd < 100) points.push(damageEnd);
    }
    points.sort((a, b) => a - b);
    const children = [];
    for (let i = 0; i < points.length - 1; i++) {
      const start = points[i];
      const end = points[i + 1];
      const width = end - start;
      if (width <= 0) continue;
      const fillPct = Math.max(
        0,
        Math.min(100, ((Math.min(pct, end) - start) / width) * 100)
      );
      children.push(
        segment(
          "seg-" + i,
          width,
          fillPct,
          color,
          i === points.length - 2,
          damagePct > 0 && start >= pct && start < damageEnd
            ? DAMAGE_COLOR
            : "#454545"
        )
      );
      if (end >= 100) continue;
      // Dividers are snapped to device pixels by the host, unlike a
      // 2pt box, whose fractional position anti-aliases unevenly.
      // Two of them: one device pixel disappears inside the green fill.
      // Ticks sharing a position get one pixel each.
      const ticks = [];
      if (end === contractPct) {
        ticks.push(["contract", "#e5484d", "合約到期 " + formatDate(contractExpiresAt)]);
      }
      if (end === elapsed) ticks.push(["tick", "#ffffff", expectedHelp]);
      for (const [name, tickColor, help] of ticks) {
        for (let n = 1; n <= (ticks.length === 1 ? 2 : 1); n++) {
          const props = {
            key: name + "-" + n,
            vertical: true,
            h: 5,
            color: grayed ? "text-weak" : tickColor,
          };
          if (help) props.help = help;
          children.push(ui.divider(props));
        }
      }
    }
    bar = ui.row(
      { key: "bar", w: barWidth, minW: 40 * scale, h: 5, radius: 3, clip: true, gap: 0 },
      children
    );
  }
  return ui.col({ key: "window-" + label, grow: 1, minW: 0, gap: 2 }, [
    ui.row({ key: "head", w: barWidth, gap: 4, align: "center" }, [
      ui.text(pct === null ? "--" : pct + "%", {
        key: "pct",
        size: 12,
        weight: "semibold",
        lineHeight: 11,
        tabular: true,
        grow: 1,
        color: color,
      }),
      ...(ageInfo && ageInfo.stale
        ? [
            ui.text(ageInfo.label, {
              key: "age",
              size: 10,
              lineHeight: 11,
              tabular: true,
              color: "#D29922",
            }),
          ]
        : []),
      ui.row({ key: "reset-period", gap: 0, align: "center" }, [
        ui.text(reset || "--", {
          key: "reset",
          size: 10,
          lineHeight: 11,
          tabular: true,
          color: resetColor,
          ...(expected ? { help: expectedHelp } : {}),
        }),
        ui.text("/" + label, {
          key: "label",
          size: 10,
          lineHeight: 11,
          tabular: true,
          color: labelColor,
        }),
      ]),
    ]),
    bar,
  ]);
}

// Muse usage arrives as a file written by a Muse-side hook every
// 30 minutes (no quota API on the PC). Normalize the raw file shape
// into the same window shape the other providers use, keeping
// updatedAt so the row can honestly show data age / staleness.
const MUSE_STALE_MS = 75 * 60 * 1000;
function normalizeMuse(raw) {
  if (!raw || raw.error) return raw || { error: "no data yet" };
  if (typeof raw.usedPercent !== "number" || !isFinite(raw.usedPercent)) {
    return { error: "no data yet" };
  }
  return {
    seven_day: {
      utilization: Math.max(0, Math.min(100, raw.usedPercent)),
      resets_at: typeof raw.resetAt === "string" ? raw.resetAt : null,
    },
    extra_used_percent:
      typeof raw.extraUsedPercent === "number" ? raw.extraUsedPercent : null,
    extra_tokens_remaining:
      typeof raw.extraTokensRemaining === "number"
        ? raw.extraTokensRemaining
        : null,
    updated_at: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
  };
}
function museAgeInfo(updatedAt, now) {
  const at = updatedAt ? new Date(updatedAt).getTime() : NaN;
  if (isNaN(at)) return { stale: true, label: "stale" };
  const ageMs = Math.max(0, (now || Date.now()) - at);
  const ageMin = Math.floor(ageMs / 60000);
  const age =
    ageMin < 60 ? ageMin + "m" : Math.floor(ageMin / 60) + "h" + pad(ageMin % 60) + "m";
  return ageMs > MUSE_STALE_MS
    ? { stale: true, label: "stale " + age }
    : { stale: false, label: age + " ago" };
}
function formatExtraTokens(n) {
  if (typeof n !== "number" || !isFinite(n)) return "--";
  if (n >= 100000000) {
    const v = n / 100000000;
    return (Number.isInteger(v) ? v : v.toFixed(1)) + "億";
  }
  if (n >= 10000) return Math.round(n / 10000) + "萬";
  return String(Math.round(n));
}

// One row per provider: name on the left, quota windows side by side
// (5h left, 7d right), reset time under each bar.
const QUOTA_SECTION_ACCENTS = {
  Claude: "#D97757",
  GPT: "#14B88A",
  "AGY": "#60A5FA",
  "AGY-C": "#A78BFA",
  "OC-Go": "#c8c8ce",
  Muse: "#0082FB",
};

// Section title -> provider prefix of reset-event keys.
const QUOTA_SECTION_PROVIDERS = {
  Claude: "claude",
  GPT: "gpt",
  AGY: "agy",
  "OC-Go": "go",
};

function quotaSection(title, data, windows, accent, barScale, damageByKey, events) {
  const iconName = {
    Claude: "claude",
    GPT: "gpt",
    AGY: "agy",
    "AGY-C": "agy",
    "OC-Go": "oc-go",
    Muse: "muse",
  }[title];
  const labelCol = ui.col({ key: "name", w: 18, gap: 2, align: "center" }, [
    ui.icon(iconName, {
      key: "title",
      size: title === "Claude" || title === "OC-Go" ? 18 : title === "GPT" ? 20 : 22,
      color: QUOTA_SECTION_ACCENTS[title],
      label: title,
      help: title,
    }),
  ]);
  let body;
  if (!data) {
    body = ui.text("loading…", {
      key: "loading",
      size: 12,
      color: "text-weak",
      grow: 1,
    });
  } else if (data.error) {
    body = ui.text("quota error: " + String(data.error).slice(0, 160), {
      key: "error",
      size: 11,
      color: "status-danger",
      grow: 1,
    });
  } else {
    body = ui.row(
      { key: "windows", grow: 1, minW: 0, gap: 12, align: "start" },
      windows.map(([label, key, hours]) => {
        // 30d at 0% grays out 7d/5h; 7d at 0% grays out 5h.
        const grayed = windows.some(
          ([, otherKey, otherHours]) =>
            otherHours > hours && remainingPct(data[otherKey]) === 0
        );
        return windowCell(
          label,
          data[key],
          hours,
          grayed,
          data.contract_expires_at,
          barScale,
          damageByKey ? damageByKey[key] : 0,
          undefined,
          latestResetEvent(events || [], QUOTA_SECTION_PROVIDERS[title] + "." + key)
        );
      })
    );
  }
  return ui.col(
    {
      key: "section-" + title,
      w: "full",
      pad: 8,
      radius: 8,
      fill: "surface-1",
    },
    [
      ui.row({ key: "row", w: "full", gap: 8, align: "center" }, [
        labelCol,
        body,
      ]),
    ]
  );
}

// Muse row: only the weekly window cell (same remaining-bar
// semantics as the other providers), in the right half. Stale data
// (>75m, i.e. two missed 30m hook writes) flags yellow in the cell
// head instead of posing as live.
function museSection(data, damage, events) {
  const labelCol = ui.col({ key: "name", w: 18, gap: 2, align: "center" }, [
    ui.icon("muse", {
      key: "title",
      size: 18,
      color: QUOTA_SECTION_ACCENTS.Muse,
      label: "Muse",
      help: "Muse",
    }),
  ]);
  let body;
  if (!data) {
    body = ui.text("loading…", { key: "loading", size: 12, color: "text-weak", grow: 1 });
  } else if (data.error) {
    body = ui.text("quota error: " + String(data.error).slice(0, 160), {
      key: "error",
      size: 11,
      color: "status-danger",
      grow: 1,
    });
  } else {
    const age = museAgeInfo(data.updated_at);
    // Only the 7d window shows, in the right half so it lines up with
    // the other providers' 7d cell; the left half is an empty spacer
    // of equal grow. Stale data (>75m) still flags yellow in the head.
    body = ui.row({ key: "windows", grow: 1, minW: 0, gap: 12, align: "start" }, [
      ui.col({ key: "spacer", grow: 1, minW: 0 }, []),
      windowCell("7d", data.seven_day, 168, false, null, undefined, damage, age,
        latestResetEvent(events || [], "muse.seven_day")),
    ]);
  }
  return ui.col(
    { key: "section-Muse", w: "full", pad: 8, radius: 8, fill: "surface-1" },
    [ui.row({ key: "row", w: "full", gap: 8, align: "center" }, [labelCol, body])]
  );
}


module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  const quotaChanged = ctx.CreateSignal();
  let Process = null;
  try {
    Process = ctx.GetService("Process");
  } catch (e) {
    Process = null;
  }
  let panel = null;
  let quotaState = { status: "loading", at: 0 };
  let usageHistory = [];
  let resetEvents = [];
  async function loadResetEvents() {
    if (!Process) return;
    try {
      const out = await Process.RunAsync({
        program: "powershell.exe",
        args: psArgs(RESET_EVENTS_READ_SCRIPT),
        timeout: 20,
      });
      if (!out.ok || !out.stdout) return;
      const seen = new Set(resetEvents.map(resetEventId));
      for (const line of out.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev && typeof ev.key === "string" && !seen.has(resetEventId(ev))) {
            seen.add(resetEventId(ev));
            resetEvents.push(ev);
          }
        } catch (e) {}
      }
      resetEvents.sort(
        (x, y) => (x.at || x.detectedAt || 0) - (y.at || y.detectedAt || 0)
      );
      quotaChanged.Fire();
    } catch (e) {
      // No events file yet: nothing to draw.
    }
  }
  function recordResetEvents(prev, cur) {
    const seen = new Set(resetEvents.map(resetEventId));
    for (const ev of detectResetEvents(prev, cur)) {
      if (seen.has(resetEventId(ev))) continue;
      seen.add(resetEventId(ev));
      resetEvents.push(ev);
      if (Process) {
        Process.RunAsync({
          program: "powershell.exe",
          args: psArgs(resetEventsAppendScript(JSON.stringify(ev))),
          timeout: 20,
        }).catch(() => {});
      }
    }
    resetEvents.sort(
      (x, y) => (x.at || x.detectedAt || 0) - (y.at || y.detectedAt || 0)
    );
  }
  async function loadHistory() {
    if (!Process) return;
    try {
      const out = await Process.RunAsync({
        program: "powershell.exe",
        args: psArgs(HISTORY_READ_SCRIPT),
        timeout: 20,
      });
      if (!out.ok || !out.stdout) return;
      const cutoff = Date.now() - HISTORY_KEEP_MS;
      const loaded = [];
      for (const line of out.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const snap = JSON.parse(line);
          if (snap && typeof snap.t === "number" && snap.t >= cutoff && snap.v) {
            loaded.push(snap);
          }
        } catch (e) {}
      }
      loaded.sort((a, b) => a.t - b.t);
      // Keep any snapshots taken while the file was loading.
      const seen = new Set(loaded.map((s) => s.t));
      usageHistory = loaded.concat(usageHistory.filter((s) => !seen.has(s.t)));
      usageHistory.sort((a, b) => a.t - b.t);
      quotaChanged.Fire();
    } catch (e) {
      // No history file yet: damage segments start at 0.
    }
  }
  function recordHistory(data) {
    const now = Date.now();
    const snap = snapshotFromQuota(data, now);
    if (!snap) return;
    const last = usageHistory[usageHistory.length - 1];
    if (last) recordResetEvents(last, snap);
    const changed =
      !last ||
      Object.keys(snap.v).some((k) => snap.v[k] !== last.v[k]);
    if (last && now - last.t < HISTORY_MIN_GAP_MS && !changed) return;
    usageHistory.push(snap);
    const cutoff = now - HISTORY_KEEP_MS;
    usageHistory = usageHistory.filter((s) => s.t >= cutoff);
    if (!Process) return;
    // Fire and forget: a failed append only loses one snapshot.
    Process.RunAsync({
      program: "powershell.exe",
      args: psArgs(historyAppendScript(JSON.stringify(snap))),
      timeout: 20,
    }).catch(() => {});
  }
  function damageMap(provider, data, windows) {
    const map = {};
    if (!data || data.error) return map;
    const now = Date.now();
    for (const [, key, hours] of windows) {
      const w = data[key];
      map[key] = damageDelta(
        usageHistory,
        provider + "." + key,
        damageLookbackMs(hours),
        now,
        w && typeof w.utilization === "number" ? w.utilization : null
      );
    }
    return map;
  }
  let quotaRefreshing = false;
  let quotaLastFetchStartedAt = 0;
  let quotaScheduleGeneration = 0;
  const QUOTA_MANUAL_COOLDOWN_MS = 60000;
  async function refreshQuota(manual) {
    if (quotaRefreshing) return;
    if (
      manual &&
      Date.now() - quotaLastFetchStartedAt < QUOTA_MANUAL_COOLDOWN_MS
    ) {
      return;
    }
    if (!Process) {
      quotaState = {
        status: "error",
        error: "process permission not granted",
        at: Date.now(),
      };
      quotaChanged.Fire();
      return;
    }
    quotaRefreshing = true;
    quotaLastFetchStartedAt = Date.now();
    quotaChanged.Fire();
    task.delay(QUOTA_MANUAL_COOLDOWN_MS / 1000, () => quotaChanged.Fire());
    if (manual) scheduleQuota();
    try {
      const out = await Process.RunAsync({
        program: "powershell.exe",
        args: psArgs(QUOTA_SCRIPT),
        timeout: 45,
      });
      if (!out.ok) {
        throw new Error(
          (out.stderr || out.error || "exit " + out.code || "fetch failed")
            .toString()
            .trim()
            .slice(0, 200)
        );
      }
      const data = JSON.parse(out.stdout.trim());
      data.muse = normalizeMuse(data.muse);
      quotaState = { status: "ready", data: data, at: Date.now() };
      recordHistory(data);
      scheduleResetRefresh(data);
    } catch (e) {
      quotaState = {
        status: "error",
        error: String((e && e.message) || e).slice(0, 200),
        at: Date.now(),
      };
    }
    quotaRefreshing = false;
    quotaChanged.Fire();
  }

  // If any window resets before the next regular poll, refresh right
  // after the reset so the bar does not sit at 0m with stale numbers.
  let resetRefreshGeneration = 0;
  function scheduleResetRefresh(data) {
    const generation = ++resetRefreshGeneration;
    let earliest = Infinity;
    const walk = (v) => {
      if (!v || typeof v !== "object") return;
      if (typeof v.resets_at === "string") {
        const at = new Date(v.resets_at).getTime();
        if (!isNaN(at) && at > Date.now()) earliest = Math.min(earliest, at);
      }
      for (const k of Object.keys(v)) walk(v[k]);
    };
    walk(data);
    if (!isFinite(earliest)) return;
    const delaySeconds = (earliest - Date.now()) / 1000 + 5;
    if (delaySeconds >= QUOTA_REFRESH_SECONDS) return;
    task.delay(Math.max(1, delaySeconds), () => {
      if (generation !== resetRefreshGeneration) return;
      refreshQuota();
    });
  }

  function scheduleQuota() {
    const generation = ++quotaScheduleGeneration;
    task.delay(QUOTA_REFRESH_SECONDS, () => {
      if (generation !== quotaScheduleGeneration) return;
      refreshQuota();
      scheduleQuota();
    });
  }

  function scheduleQuotaClock() {
    let delay = 60;
    if (quotaState.at) {
      const elapsedSeconds = Math.floor((Date.now() - quotaState.at) / 1000);
      delay = 60 - (elapsedSeconds % 60);
    }
    task.delay(Math.max(1, delay), () => {
      quotaChanged.Fire();
      scheduleQuotaClock();
    });
  }

  function usageNode() {
    const updated = quotaState.at
      ? Math.floor(Math.max(0, Date.now() - quotaState.at) / 60000) + "m ago"
      : "";
    const refreshDisabled =
      quotaRefreshing ||
      Date.now() - quotaLastFetchStartedAt < QUOTA_MANUAL_COOLDOWN_MS;
    const refreshButton = ui.row(
      {
        key: "head-refresh",
        w: 20,
        h: 18,
        radius: 5,
        hover: refreshDisabled ? undefined : "surface-2",
        cursor: refreshDisabled ? "default" : "pointer",
        opacity: refreshDisabled ? 0.35 : 1,
        disabled: refreshDisabled,
        align: "center",
        justify: "center",
        label: "Refresh",
        help: "Refresh",
        onPress: refreshDisabled ? undefined : () => refreshQuota(true),
      },
      [
        ui.icon("refresh", {
          key: "head-refresh-icon",
          size: 13,
          color: "#FFFFFF",
          label: "Refresh",
        }),
      ]
    );
    const head = ui.row({ key: "head", gap: 4, align: "center" }, [
      ui.text("Usage", {
        key: "head-title",
        size: 11,
        weight: "semibold",
        color: "#858585",
        grow: 1,
      }),
      ui.text(updated ? "Updated " + updated : "", {
        key: "head-at",
        size: 10,
        tabular: true,
        color: "#858585",
      }),
      refreshButton,
    ]);
    if (quotaState.status === "error") {
      return ui.col(
        {
          key: "usage",
          gap: 6,
          pad: 6,
          radius: 10,
          fill: "#171717",
          border: "#2A2A2A",
          borderWidth: 1,
        },
        [
          head,
          ui.text("quota error: " + quotaState.error, {
            key: "error",
            size: 11,
            color: "status-danger",
          }),
        ]
      );
    }
    const data = quotaState.status === "ready" ? quotaState.data : {};
    const std = [
      ["5h", "five_hour", 5],
      ["7d", "seven_day", 168],
    ];
    return ui.col(
      {
        key: "usage",
        gap: 6,
        pad: 6,
        radius: 10,
        fill: "#171717",
        border: "#2A2A2A",
        borderWidth: 1,
      },
      [
        head,
        ...(data.claude && data.claude.hidden
          ? []
          : [
              quotaSection(
                "Claude",
                data.claude,
                std,
                "orange",
                undefined,
                damageMap("claude", data.claude, std),
                resetEvents
              ),
            ]),
        quotaSection(
          "GPT",
          data.gpt,
          std,
          undefined,
          undefined,
          damageMap("gpt", data.gpt, std),
          resetEvents
        ),
        quotaSection(
          "AGY",
          data.agy,
          [
            ["5h", "gemini_5h", 5],
            ["7d", "gemini_7d", 168],
          ],
          "blue",
          undefined,
          damageMap("agy", data.agy, [
            ["5h", "gemini_5h", 5],
            ["7d", "gemini_7d", 168],
          ]),
          resetEvents
        ),
        quotaSection(
          "OC-Go",
          data.go,
          [
            ["5h", "five_hour", 5],
            ["7d", "seven_day", 168],
            ["mo", "monthly", 720],
          ],
          undefined,
          undefined,
          damageMap("go", data.go, [
            ["5h", "five_hour", 5],
            ["7d", "seven_day", 168],
            ["30d", "monthly", 720],
          ]),
          resetEvents
        ),
        museSection(
          data.muse,
          damageMap("muse", data.muse, [["7d", "seven_day", 168]]).seven_day,
          resetEvents
        ),
      ]
    );
  }

  loadHistory();
  loadResetEvents();
  refreshQuota();
  task.spawn(async () => {
    for (;;) {
      await task.wait(60);
      quotaChanged.Fire();
    }
  });
  scheduleQuota();
  scheduleQuotaClock();

  function renderPanel(view, props) {
    return view.Memo(
      "usage-panel",
      quotaChanged.Version() + ":" + quotaState.status + ":" + quotaState.at,
      () =>
        ui.col(
          { key: "usage-panel", w: "full", pad: 8, gap: 8 },
          [usageNode()]
        )
    );
  }

  panel = ctx.AddSlot({
    id: "usage-footer",
    at: "sidebar.footer",
    render: renderPanel,
  });
});
