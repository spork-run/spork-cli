# `@spork-run/cli`

Official command-line interface for the [Spork](https://spork.run) media and web API.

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

## Examples

```bash
# Check credit balance
spork balance

# Capture a screenshot to disk
spork screenshot https://example.com -o shot.png --preset desktop

# Convert a URL to clean Markdown
spork markdown https://example.com --main-only > page.md

# Extract structured JSON with a schema
spork extract https://example.com --schema '{"type":"object","properties":{"title":{"type":"string"}}}'

# Render local HTML or a URL to PDF
spork pdf ./invoice.html -o invoice.pdf --format A4

# Remove background from a local file or public URL
spork bg-remove ./product.jpg -o cutout.png --crop

# Transform / compress a local image
spork image ./hero.png -o hero.avif --width 1200 --format avif

# Transcribe local audio or a URL to SRT captions
spork transcribe ./podcast.mp3 --format srt -o podcast.srt

# Generate an image with FLUX.2
spork generate "minimal ceramic coffee mug on warm oak desk" -o mug.png

# Inspect or purge jobs
spork jobs --limit 10
spork delete job_01...
```

## Exit codes

- `0` — success
- `1` — invalid arguments, missing `SPORK_API_KEY`, or local I/O error
- `2` — Spork API error (status, code, and `request_id` printed to stderr)
