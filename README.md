# `@spork-run/cli`

Official command-line interface for the [Spork](https://spork.run) media and web API. Built on Node 20+'s standard `util.parseArgs` with only one runtime dependency: [`@spork-run/sdk`](https://www.npmjs.com/package/@spork-run/sdk).

## Install

```bash
npm install -g @spork-run/cli
# or run in CI without prompting:
npx -y @spork-run/cli balance
```

Set your API key once:

```bash
export SPORK_API_KEY="spork_live_..."
```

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

# Render HTML from a file, URL, or stdin ('-') to PDF with zero R2 retention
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

## Exit codes

- `0`: success
- `1`: invalid arguments, missing `SPORK_API_KEY`, or local I/O error
- `2`: Spork API error (HTTP status, code, and `request_id` printed to stderr)

## Security & Supply Chain

- **Zero third-party runtime dependencies**: Depends only on `@spork-run/sdk` (itself zero-dependency). Unminified `tsc` output, no `postinstall` scripts, and no telemetry.
- **Verified releases**: Published from public GitHub Actions via npm OIDC Trusted Publishing with provenance. See [SECURITY.md](https://github.com/spork-run/.github/blob/main/SECURITY.md).

## Links

- Docs & Quickstart: https://spork.run/docs/quickstart
- Pricing: https://spork.run/pricing
- OpenAPI 3.1 Spec: https://api.spork.run/openapi.json
- MCP Server for AI Agents: https://spork.run/mcp
- License: MIT
