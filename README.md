# `@spork-run/cli`

[![CI](https://github.com/spork-run/spork-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/spork-run/spork-cli/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40spork-run%2Fcli?color=2557d6)](https://www.npmjs.com/package/@spork-run/cli)
[![Zero 3rd-party deps](https://img.shields.io/badge/3rd--party%20deps-0-2557d6.svg)](https://spork.run/sdk/cli)
[![Node 20+](https://img.shields.io/badge/node-20%2B%20%C2%B7%20stdin%20pipes-141413.svg)](https://spork.run/sdk/cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a.svg)](./LICENSE)

<p>
  <a href="https://spork.run/sdk/cli">
    <img src="https://spork.run/og/sdk-cli.png" alt="Spork CLI (@spork-run/cli)" width="720" />
  </a>
</p>

Fast command-line tool for the [Spork API](https://spork.run) built for shell scripts, GitHub Actions CI, and AI coding agents (Claude Code, Codex, Cursor, Gemini CLI). Capture **website screenshots**, pipe **HTML over stdin to PDF**, convert **URLs to LLM-ready Markdown or structured JSON**, strip **image backgrounds**, optimize images to **WebP/AVIF**, transcribe audio to **SRT/VTT captions (Whisper)**, and generate **FLUX.2 images** from your terminal with no local Puppeteer, FFmpeg, or ML models.

Built on Node 20+'s standard `util.parseArgs` with zero third-party runtime dependencies beyond [`@spork-run/sdk`](https://www.npmjs.com/package/@spork-run/sdk):

- **Browser login with spend caps**: Run `spork login` (RFC 8628 Device Flow) to approve per-tool allowlists and per-call/daily credit limits in your browser, with silent OAuth token refresh and `spork logout` revocation (RFC 7009). Or pass `SPORK_API_KEY` in CI.
- **Stdin/stdout Unix piping**: Pass `-` for HTML, images, audio, or JSON schemas, and `-o -` to stream binary bytes to stdout.
- **Agent & CI friendly**: Combine `-o file --json` to write output bytes to disk while printing structured JSON metadata (`job_id`, `credits_charged`) for `jq` or agent tool parsers.
- **Predictable exit codes**: `0` success, `1` local/argument validation (checked before spending credits), `2` Spork API error.

## Install

```bash
npm install -g @spork-run/cli
# or run in CI without prompting:
npx -y @spork-run/cli balance
```

Published on [npm](https://www.npmjs.com/package/@spork-run/cli) · Full docs at [spork.run/sdk/cli](https://spork.run/sdk/cli)

## Authentication

### Local development (browser login, recommended)

Sign in with RFC 8628 OAuth 2.1 Device Flow without copy-pasting long-lived API keys:

```bash
spork login                 # opens spork.run/oauth/device to pick workspace, allowed tools & spend caps
spork login --no-browser    # prints the approval URL and 8-char code for SSH / headless shells
spork whoami                # shows active auth source, workspace, credit balance, and tool/spend caps
spork logout                # revokes the session remotely (RFC 7009) and deletes local credentials
```

- Stored credentials live at `~/.config/spork/credentials.json` (`%APPDATA%\spork\credentials.json` on Windows, or `$SPORK_CONFIG_DIR/credentials.json`) with `0600` file permissions.
- Access tokens are audience-bound to `https://api.spork.run` (RFC 8707), automatically rotate on expiry via refresh tokens, and enforce strict least-privilege boundaries (tools and job inspection only; billing, API key management, webhooks, and team settings stay owner-only).

### CI / headless scripts (API key)

```bash
export SPORK_API_KEY="spork_live_..."
```

Credential precedence: `--api-key` flag > `SPORK_API_KEY` env var > stored `spork login` OAuth session. Note that owner-only commands such as `spork usage` require an owner API key (`SPORK_API_KEY`).

Run `spork --help` or `spork <command> --help` for full per-command options.

## Examples

```bash
# Check credit balance and recent usage
spork balance
spork usage --days 7

# Capture a screenshot to disk (add --json with -o to write file + print metadata JSON)
spork screenshot https://example.com -o shot.png --preset desktop --block-banners
spork screenshot https://example.com -o shot.png --json

# Convert a URL to clean Markdown
spork markdown https://example.com --main-only > page.md

# Extract structured JSON (supports inline JSON, @file.json, or stdin '-')
spork extract https://example.com --schema '{"type":"object","properties":{"title":{"type":"string"}}}'

# Render HTML from a file, URL, or stdin ('-') to PDF with zero storage retention
cat invoice.html | spork pdf - --no-store -o invoice.pdf --format A4

# Remove background from a local file, URL, or stdin
spork bg-remove ./product.jpg -o cutout.png --crop

# Transform / compress a local image
spork image ./hero.png -o hero.avif --width 1200 --format avif

# Transcribe local audio or a URL to SRT/VTT/JSON
spork transcribe ./podcast.mp3 --format srt -o podcast.srt

# Generate an image with FLUX.2
spork generate "minimal ceramic coffee mug on warm oak desk" -o mug.png

# Inspect, download, or purge jobs
spork jobs --limit 10
spork download job_01... -o artifact.png
spork delete job_01...
```

## Command Reference

| Command | What it does | Cost |
| :--- | :--- | :--- |
| `spork screenshot <url\|file\|->` | Full-page or viewport PNG/WebP/JPEG capture (`--preset`, `--block-banners`) | 1 credit ($0.005) |
| `spork pdf <url\|file\|->` | Render HTML or URL to A4/Letter PDF (`--no-store`, `--format`) | 1 credit ($0.005) |
| `spork markdown <url>` | Convert JS webpage or PDF/DOCX to clean Markdown (`--main-only`) | 1 credit ($0.005) |
| `spork extract <url> --schema <json\|@file\|->` | Extract structured JSON matching your JSON Schema | 5 credits ($0.025) |
| `spork bg-remove <url\|file\|->` | Remove image background onto transparency or solid fill (`--crop`) | 1 credit ($0.005) |
| `spork image <url\|file\|->` | Resize, crop, convert to WebP/AVIF, AI 2x upscale, watermark | 1 credit ($0.005) |
| `spork transcribe <url\|file\|->` | Whisper speech-to-text, timestamps, SRT/VTT captions (`--format srt\|vtt`) | 1 credit/min ($0.30/hr) |
| `spork generate "<prompt>"` | FLUX.2 image generation (`--model`, `--aspect-ratio`, `--transparent`) | from 2 credits ($0.01) |
| `spork login`, `whoami`, `logout` | Browser device login (RFC 8628), active auth/caps summary, and RFC 7009 session revocation | 0 credits |
| `spork balance`, `estimate`, `usage`, `jobs`, `job`, `download`, `delete` | Account balance, batch cost quotes, and job inspection/cleanup | 0 credits |

## Exit codes

- `0`: success
- `1`: invalid arguments, missing credentials (`spork login` or `SPORK_API_KEY`), or local I/O error
- `2`: Spork API error (HTTP status, code, and `request_id` printed to stderr)

## Security & Supply Chain

- **Zero third-party runtime dependencies**: Depends only on `@spork-run/sdk` (itself zero-dependency). Unminified `tsc` output, no `postinstall` scripts, and no telemetry.
- **Scoped OAuth 2.1 device sessions**: `spork login` tokens are RFC 8707 audience-bound to `https://api.spork.run`, stored with `0600` permissions, enforce per-tool allowlists and spend caps, and can be revoked anytime via `spork logout` or your [Spork connections dashboard](https://spork.run/app/connections).
- **Verified releases**: Published from public GitHub Actions via npm OIDC Trusted Publishing with provenance. See [SECURITY.md](https://github.com/spork-run/.github/blob/main/SECURITY.md).

## Links

- CLI Guide: https://spork.run/sdk/cli
- Docs & Quickstart: https://spork.run/docs/quickstart
- Pricing: https://spork.run/pricing
- OpenAPI 3.1 Spec: https://api.spork.run/openapi.json
- MCP Server for AI Agents: https://spork.run/mcp
- License: MIT
