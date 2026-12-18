import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

  const quote = JSON.parse(
    run(['estimate', 'image_generate', '--model', 'klein-4b', '--transparent', '--json']),
  );
  assert.equal(quote.credits, 3);
  console.log('2. estimate:', { credits: quote.credits, usd: quote.usd });

  const md = run(['markdown', 'https://example.com', '--main-only']);
  assert.ok(md.toLowerCase().includes('example domain'));
  console.log('3. markdown:', { chars: md.length });

  const pdfOut = join(tmp, 'smoke.pdf');
  run(['pdf', '-', '--no-store', '-o', pdfOut], {
    input: '<h1>Spork CLI Smoke Test</h1><p>Zero-storage PDF check.</p>',
  });
  const pdfBytes = readFileSync(pdfOut);
  assert.equal(pdfBytes.subarray(0, 5).toString('utf8'), '%PDF-');
  console.log('4. pdf (stdin, --no-store):', { bytes: pdfBytes.length });

  const shotOut = join(tmp, 'shot.png');
  const shotMeta = JSON.parse(
    run(['screenshot', 'https://example.com', '--preset', 'desktop', '-o', shotOut, '--json']),
  );
  const shotBytes = readFileSync(shotOut);
  assert.ok(shotBytes.length > 500, 'downloaded screenshot PNG');
  assert.ok(shotMeta.job_id, 'screenshot returned job_id');
  console.log('5. screenshot:', { job_id: shotMeta.job_id, bytes: shotBytes.length });

  const purged = JSON.parse(run(['delete', shotMeta.job_id, '--json']));
  assert.equal(purged.purged, true);
  console.log('6. delete:', purged);

  console.log('ALL LIVE CLI SMOKE CHECKS PASSED');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
