import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGP4/8gLK2IYWhIAZDKKwbLgKiQAAAAASUVORK5CYII=',
  'base64',
);

if (!process.env.SPORK_API_KEY) {
  console.error('Set SPORK_API_KEY to run the live CLI smoke test.');
  process.exit(1);
}

const cliPath = new URL('../dist/cli.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const run = (args, opts = {}) =>
  execFileSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: process.env,
    ...opts,
  });

const tmp = mkdtempSync(join(tmpdir(), 'spork-cli-smoke-'));
try {
  const bal = JSON.parse(run(['balance', '--json']));
  assert.ok(bal.account_id, 'balance.account_id present');
  console.log('1. balance:', { tier: bal.tier, credits: bal.total_available_credits });

  const jobs = JSON.parse(run(['jobs', '--limit', '5', '--json']));
  assert.ok(Array.isArray(jobs.jobs), 'jobs.jobs array present');
  console.log('2. jobs:', { count: jobs.jobs.length });

  const quote = JSON.parse(
    run(['estimate', 'image_generate', '--model', 'klein-4b', '--transparent', '--json']),
  );
  assert.equal(quote.credits, 3);
  console.log('3. estimate:', { credits: quote.credits, usd: quote.usd });

  let exitCode404 = 0;
  try {
    run(['job', 'job_ci_nonexistent_000']);
  } catch (err) {
    exitCode404 = err.status ?? 0;
  }
  assert.equal(exitCode404, 2, 'nonexistent job should exit with API error code 2');
  console.log('4. job 404 exit code 2: ok');

  const md = run(['markdown', 'https://example.com', '--main-only']);
  assert.ok(md.toLowerCase().includes('example domain'));
  console.log('5. markdown:', { chars: md.length });

  const pdfOut = join(tmp, 'smoke.pdf');
  run(['pdf', '-', '--no-store', '-o', pdfOut], {
    input: '<h1>Spork CLI Smoke Test</h1><p>Zero-storage PDF check.</p>',
  });
  const pdfBytes = readFileSync(pdfOut);
  assert.equal(pdfBytes.subarray(0, 5).toString('utf8'), '%PDF-');
  console.log('6. pdf (stdin, --no-store):', { bytes: pdfBytes.length });

  const pngIn = join(tmp, 'tiny.png');
  const webpOut = join(tmp, 'tiny.webp');
  writeFileSync(pngIn, TINY_PNG);
  run(['image', pngIn, '--width', '16', '--height', '16', '--format', 'webp', '--no-store', '-o', webpOut]);
  const webpBytes = readFileSync(webpOut);
  assert.equal(webpBytes.subarray(0, 4).toString('utf8'), 'RIFF');
  assert.equal(webpBytes.subarray(8, 12).toString('utf8'), 'WEBP');
  console.log('7. image (live multipart -> WebP):', { bytes: webpBytes.length });

  const shotOut = join(tmp, 'shot.png');
  const shotMeta = JSON.parse(
    run(['screenshot', 'https://example.com', '--preset', 'desktop', '-o', shotOut, '--json']),
  );
  const shotBytes = readFileSync(shotOut);
  assert.ok(shotBytes.length > 500, 'downloaded screenshot PNG');
  assert.ok(shotMeta.job_id, 'screenshot returned job_id');
  console.log('8. screenshot:', { job_id: shotMeta.job_id, bytes: shotBytes.length });

  const purged = JSON.parse(run(['delete', shotMeta.job_id, '--json']));
  assert.equal(purged.purged, true);
  console.log('9. delete:', purged);

  const cutoutOut = join(tmp, 'cutout.png');
  run(['bg-remove', 'https://spork.run/samples/lamp.jpg', '--no-store', '-o', cutoutOut]);
  const cutoutBytes = readFileSync(cutoutOut);
  assert.equal(cutoutBytes[0], 0x89);
  assert.equal(cutoutBytes[1], 0x50);
  console.log('10. bg-remove:', { bytes: cutoutBytes.length });

  const srt = run(['transcribe', 'https://spork.run/samples/jfk-moon.mp3', '--format', 'srt']);
  assert.ok(srt.includes('-->'), 'expected SRT timestamps');
  console.log('11. transcribe (SRT):', { chars: srt.length });

  const extracted = JSON.parse(
    run([
      'extract',
      'https://example.com',
      '--schema',
      '{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}',
    ]),
  );
  assert.ok(extracted && typeof extracted === 'object');
  console.log('12. extract:', extracted);

  if (bal.tier !== 'free') {
    const genOut = join(tmp, 'flux.png');
    run(['generate', 'minimalist yellow spork icon on white background', '--model', 'klein-4b', '--aspect-ratio', '1:1', '--no-store', '-o', genOut]);
    const genBytes = readFileSync(genOut);
    assert.ok(genBytes.length > 500);
    console.log('13. generate (FLUX.2):', { bytes: genBytes.length });
  } else {
    console.log('13. generate (FLUX.2): skipped on tier=free');
  }

  console.log('ALL LIVE CLI SMOKE CHECKS PASSED');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
