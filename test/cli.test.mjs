import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "../dist/index.js";

async function withMockServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function captureIo(env = {}) {
  const out = [];
  const err = [];
  return {
    io: {
      stdout: (c) => out.push(typeof c === "string" ? c : Buffer.from(c).toString("utf8")),
      stderr: (c) => err.push(c),
      env: { ...env },
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

test("help and version work without API key", async () => {
  const h = captureIo();
  assert.equal(await runCli(["--help"], h.io), 0);
  assert.match(h.stdout(), /Usage:/);

  const v = captureIo();
  assert.equal(await runCli(["--version"], v.io), 0);
  assert.equal(v.stdout().trim(), "0.1.0");
});

test("balance, markdown, and delete commands hit expected endpoints", async () => {
  const calls = [];
  await withMockServer(
    (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/v1/balance") {
          res.end(JSON.stringify({ balance_credits: 250 }));
          return;
        }
        if (req.url === "/v1/markdown") {
          res.end(JSON.stringify({ job_id: "job_md", markdown: "# Hello World\n" }));
          return;
        }
        if (req.method === "DELETE" && req.url === "/v1/jobs/job_md") {
          res.end(JSON.stringify({ purged: true, job_id: "job_md", r2_deleted: true }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    },
    async (baseUrl) => {
      const env = { SPORK_API_KEY: "spork_live_cli", SPORK_BASE_URL: baseUrl };

      const c1 = captureIo(env);
      assert.equal(await runCli(["balance"], c1.io), 0);
      assert.equal(JSON.parse(c1.stdout()).balance_credits, 250);

      const c2 = captureIo(env);
      assert.equal(await runCli(["markdown", "https://example.com", "--main-only"], c2.io), 0);
      assert.equal(c2.stdout(), "# Hello World\n");

      const c3 = captureIo(env);
      assert.equal(await runCli(["delete", "job_md"], c3.io), 0);
      assert.equal(JSON.parse(c3.stdout()).purged, true);

      assert.equal(calls.length, 3);
      assert.equal(calls[0].auth, "Bearer spork_live_cli");
    },
  );
});

test("bg-remove and transcribe auto-detect local files and write binary/raw outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spork-cli-test-"));
  const imgIn = join(dir, "shoe.png");
  const imgOut = join(dir, "cutout.png");
  const audioIn = join(dir, "clip.mp3");
  const srtOut = join(dir, "clip.srt");
  await writeFile(imgIn, Buffer.from("PNG_BYTES"));
  await writeFile(audioIn, Buffer.from("MP3_BYTES"));

  const seen = [];
  try {
    await withMockServer(
      (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          seen.push({
            url: req.url,
            ct: req.headers["content-type"] ?? "",
            body: Buffer.concat(chunks).toString("utf8"),
          });
          if (req.url === "/v1/bg-remove") {
            res.setHeader("Content-Type", "image/png");
            res.setHeader("X-Job-Id", "job_cut");
            res.setHeader("X-Credits-Charged", "1");
            res.end(Buffer.from("CUTOUT_PNG"));
            return;
          }
          if (req.url === "/v1/transcribe") {
            res.setHeader("Content-Type", "application/x-subrip");
            res.setHeader("X-Job-Id", "job_srt");
            res.setHeader("X-Credits-Charged", "1");
            res.end("1\n00:00:00,000 --> 00:00:01,500\nHello\n");
            return;
          }
          res.statusCode = 402;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ error: "insufficient_credits", message: "Top up" }));
        });
      },
      async (baseUrl) => {
        const env = { SPORK_API_KEY: "spork_live_cli", SPORK_BASE_URL: baseUrl };

        const c1 = captureIo(env);
        assert.equal(await runCli(["bg-remove", imgIn, "-o", imgOut, "--crop"], c1.io), 0);
        assert.equal((await readFile(imgOut)).toString("utf8"), "CUTOUT_PNG");
        assert.match(seen[0].ct, /^multipart\/form-data;/);
        assert.match(seen[0].body, /name="image_file"; filename="shoe\.png"/);

        const c2 = captureIo(env);
        assert.equal(await runCli(["transcribe", audioIn, "--format", "srt", "-o", srtOut], c2.io), 0);
        assert.match(await readFile(srtOut, "utf8"), /00:00:00,000/);
        assert.match(seen[1].body, /name="file"; filename="clip\.mp3"/);

        const c3 = captureIo(env);
        assert.equal(await runCli(["screenshot", "https://example.com"], c3.io), 2);
        assert.match(c3.stderr(), /\[402 insufficient_credits\]/);
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("per-command help, clean flag errors, stdin pdf, retina screenshot flags, download, and usage", async () => {
  // Per-command help works without API key and lists command-specific flags
  const h = captureIo();
  assert.equal(await runCli(["screenshot", "--help"], h.io), 0);
  assert.match(h.stdout(), /--device-scale-factor/);
  assert.match(h.stdout(), /--block-banners/);

  // Unknown flag returns clean exit 1 (no uncaught stack trace!) without needing API key
  const badFlag = captureIo();
  assert.equal(await runCli(["screenshot", "https://example.com", "--bogus-flag"], badFlag.io), 1);
  assert.match(badFlag.stderr(), /spork screenshot --help/);

  // Strict integer check rejects "1200px"
  const badInt = captureIo({ SPORK_API_KEY: "spork_live_cli" });
  assert.equal(await runCli(["screenshot", "https://example.com", "--width", "1200px"], badInt.io), 1);
  assert.match(badInt.stderr(), /Invalid integer/);

  const seen = [];
  await withMockServer(
    (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString("utf8") });
        if (req.url === "/v1/screenshot") {
          res.setHeader("Content-Type", "image/png");
          res.setHeader("X-Job-Id", "job_shot");
          res.setHeader("X-Credits-Charged", "1");
          res.end(Buffer.from("PNG_2X"));
          return;
        }
        if (req.url === "/v1/pdf") {
          res.setHeader("Content-Type", "application/pdf");
          res.end(Buffer.from("%PDF-STDIN"));
          return;
        }
        if (req.url === "/v1/jobs/job_shot/download") {
          res.setHeader("Content-Type", "image/png");
          res.end(Buffer.from("DL_BYTES"));
          return;
        }
        if (req.url.startsWith("/v1/usage")) {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ window_days: 7, total_credits_spent: 42 }));
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ text: "hello", job_id: "job_tr" }));
      });
    },
    async (baseUrl) => {
      const env = { SPORK_API_KEY: "spork_live_cli", SPORK_BASE_URL: baseUrl };
      const dir = await mkdtemp(join(tmpdir(), "spork-cli-2-"));
      try {
        const shotPath = join(dir, "preview.png");
        const c1 = captureIo(env);
        assert.equal(
          await runCli(
            ["screenshot", "https://preview.example", "--dpr", "2", "--block-banners", "--header", "X-Bypass: tok", "-o", shotPath, "--json"],
            c1.io,
          ),
          0,
        );
        assert.equal((await readFile(shotPath)).toString("utf8"), "PNG_2X");
        const meta = JSON.parse(c1.stdout());
        assert.equal(meta.job_id, "job_shot");
        assert.equal(meta.output_path, shotPath);
        const shotReq = JSON.parse(seen[0].body);
        assert.equal(shotReq.device_scale_factor, 2);
        assert.equal(shotReq.block_banners, true);
        assert.equal(shotReq.headers["X-Bypass"], "tok");

        // Stdin HTML -> PDF
        const pdfPath = join(dir, "from-stdin.pdf");
        const c2 = captureIo(env);
        c2.io.stdin = async () => Buffer.from("<h1>From Stdin</h1>");
        assert.equal(await runCli(["pdf", "-", "-o", pdfPath, "-q"], c2.io), 0);
        assert.equal((await readFile(pdfPath)).toString("utf8"), "%PDF-STDIN");
        assert.equal(c2.stderr(), "");

        // download + usage + transcribe --format json
        const c3 = captureIo(env);
        assert.equal(await runCli(["download", "job_shot", "-o", "-"], c3.io), 0);
        assert.equal(c3.stdout(), "DL_BYTES");

        const c4 = captureIo(env);
        assert.equal(await runCli(["usage", "--days", "7"], c4.io), 0);
        assert.equal(JSON.parse(c4.stdout()).total_credits_spent, 42);

        const c5 = captureIo(env);
        assert.equal(await runCli(["transcribe", "https://example.com/a.mp3", "--format", "json"], c5.io), 0);
        assert.equal(JSON.parse(c5.stdout()).job_id, "job_tr");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
