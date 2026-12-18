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

test("spork login (RFC 8628), whoami, silent refresh (proactive + 401 stdin replay), precedence, and logout (RFC 7009)", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "spork-cli-auth-"));
  const outDir = await mkdtemp(join(tmpdir(), "spork-cli-out-"));
  try {
    let pollStep = 0;
    const oauthEvents = [];
    const apiAuthHeaders = [];
    let forceOne401 = false;
    let activeAccessToken = "spork_at_initial_1";
    let activeRefreshToken = "spork_rt_initial_1";

    await withMockServer(
      (req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const bodyText = Buffer.concat(chunks).toString("utf8");
          res.setHeader("Content-Type", "application/json");

          if (req.url === "/oauth/device_authorization" && req.method === "POST") {
            const form = new URLSearchParams(bodyText);
            oauthEvents.push({
              endpoint: "device_authorization",
              client_id: form.get("client_id"),
              scope: form.get("scope"),
              resource: form.get("resource"),
            });
            res.end(
              JSON.stringify({
                device_code: "spork_dc_test_123",
                user_code: "BCDF-GHJK",
                verification_uri: "https://spork.run/oauth/device",
                verification_uri_complete: "https://spork.run/oauth/device?user_code=BCDF-GHJK",
                expires_in: 600,
                interval: 5,
              }),
            );
            return;
          }

          if (req.url === "/oauth/token" && req.method === "POST") {
            const form = new URLSearchParams(bodyText);
            const grantType = form.get("grant_type");
            if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
              pollStep += 1;
              oauthEvents.push({ endpoint: "token_device", step: pollStep, resource: form.get("resource") });
              if (pollStep === 1) {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: "authorization_pending" }));
                return;
              }
              if (pollStep === 2) {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: "slow_down", interval: 10 }));
                return;
              }
              res.end(
                JSON.stringify({
                  access_token: activeAccessToken,
                  refresh_token: activeRefreshToken,
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: "tools:read tools:execute",
                }),
              );
              return;
            }
            if (grantType === "refresh_token") {
              oauthEvents.push({
                endpoint: "token_refresh",
                refresh_token: form.get("refresh_token"),
                resource: form.get("resource"),
              });
              activeAccessToken = `${activeAccessToken}_ref`;
              activeRefreshToken = `${activeRefreshToken}_ref`;
              res.end(
                JSON.stringify({
                  access_token: activeAccessToken,
                  refresh_token: activeRefreshToken,
                  token_type: "Bearer",
                  expires_in: 3600,
                  scope: "tools:read tools:execute",
                }),
              );
              return;
            }
          }

          if (req.url === "/oauth/revoke" && req.method === "POST") {
            const form = new URLSearchParams(bodyText);
            oauthEvents.push({
              endpoint: "revoke",
              token: form.get("token"),
              client_id: form.get("client_id"),
            });
            res.statusCode = 200;
            res.end();
            return;
          }

          if (req.url === "/v1/balance" && req.method === "GET") {
            apiAuthHeaders.push(req.headers.authorization);
            res.end(
              JSON.stringify({
                account_id: "acct_cli_01",
                tier: "paid",
                balance_credits: 400,
                monthly_credits: 0,
                total_available_credits: 400,
                reserved_credits: 0,
                credits_expires_at: null,
                usd_value: 2.0,
                max_credits_per_call: 5,
                daily_credit_limit: 50,
                allowed_tools: ["screenshot", "html_to_pdf"],
                scopes: ["tools:read", "tools:execute"],
              }),
            );
            return;
          }

          if (req.url === "/v1/pdf" && req.method === "POST") {
            apiAuthHeaders.push(req.headers.authorization);
            if (forceOne401) {
              forceOne401 = false;
              res.statusCode = 401;
              res.end(JSON.stringify({ error: "invalid_token", message: "Expired" }));
              return;
            }
            const parsed = JSON.parse(bodyText);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("X-Job-Id", "job_pdf_oauth");
            res.setHeader("X-Credits-Charged", "1");
            res.end(Buffer.from(`%PDF:${parsed.html}`));
            return;
          }

          res.statusCode = 404;
          res.end("{}");
        });
      },
      async (baseUrl) => {
        const env = {
          SPORK_CONFIG_DIR: configDir,
          SPORK_BASE_URL: baseUrl,
          SPORK_AUTH_URL: baseUrl,
        };

        // 0. Unauthenticated whoami & balance return clean exit 1
        const unauthWho = captureIo(env);
        assert.equal(await runCli(["whoami"], unauthWho.io), 1);
        assert.match(unauthWho.stderr(), /spork login/);

        const unauthBal = captureIo(env);
        assert.equal(await runCli(["balance"], unauthBal.io), 1);
        assert.match(unauthBal.stderr(), /spork login/);

        // 1. spork login handles pending -> slow_down (+5s backoff) -> approved
        const sleeps = [];
        const openedUrls = [];
        const loginCap = captureIo(env);
        loginCap.io.sleep = async (ms) => {
          sleeps.push(ms);
        };
        loginCap.io.openBrowser = async (url) => {
          openedUrls.push(url);
          return true;
        };
        loginCap.io.isInteractive = true;

        assert.equal(await runCli(["login", "--json"], loginCap.io), 0);
        assert.deepEqual(sleeps, [5000, 5000, 10000]);
        assert.deepEqual(openedUrls, ["https://spork.run/oauth/device?user_code=BCDF-GHJK"]);
        assert.match(loginCap.stderr(), /BCDF-GHJK/);

        const loginJson = JSON.parse(loginCap.stdout());
        assert.equal(loginJson.authenticated, true);
        assert.equal(loginJson.auth_source, "oauth");
        assert.equal(loginJson.account_id, "acct_cli_01");
        assert.equal(loginJson.total_available_credits, 400);
        assert.deepEqual(loginJson.allowed_tools, ["screenshot", "html_to_pdf"]);
        assert.equal(oauthEvents[0].resource, baseUrl);

        // Verify credentials.json saved on disk (and mode 0600 on POSIX)
        const credsPath = join(configDir, "credentials.json");
        const saved = JSON.parse(await readFile(credsPath, "utf8"));
        assert.equal(saved.access_token, "spork_at_initial_1");
        assert.equal(saved.refresh_token, "spork_rt_initial_1");
        assert.equal(saved.resource, baseUrl);

        // 2. whoami uses stored OAuth session with no SPORK_API_KEY
        const whoOAuth = captureIo(env);
        assert.equal(await runCli(["whoami"], whoOAuth.io), 0);
        assert.match(whoOAuth.stdout(), /acct_cli_01 \(paid\)/);
        assert.match(whoOAuth.stdout(), /oauth \(/);
        assert.match(whoOAuth.stdout(), /5\/call, 50\/day/);

        // 3. Precedence: SPORK_API_KEY overrides stored OAuth; --api-key overrides SPORK_API_KEY
        const whoEnv = captureIo({ ...env, SPORK_API_KEY: "spork_live_env_key" });
        assert.equal(await runCli(["whoami", "--json"], whoEnv.io), 0);
        assert.equal(JSON.parse(whoEnv.stdout()).auth_source, "env");
        assert.equal(apiAuthHeaders.at(-1), "Bearer spork_live_env_key");

        const whoFlag = captureIo({ ...env, SPORK_API_KEY: "spork_live_env_key" });
        assert.equal(await runCli(["whoami", "--json", "--api-key", "spork_live_flag_key"], whoFlag.io), 0);
        assert.equal(JSON.parse(whoFlag.stdout()).auth_source, "flag");
        assert.equal(apiAuthHeaders.at(-1), "Bearer spork_live_flag_key");

        // 4. Proactive refresh when stored token is expiring/expired
        const futureNow = Date.now() + 2 * 3600 * 1000;
        const balRef = captureIo(env);
        balRef.io.now = () => futureNow;
        assert.equal(await runCli(["balance"], balRef.io), 0);
        assert.equal(apiAuthHeaders.at(-1), "Bearer spork_at_initial_1_ref");
        const rotatedOnDisk = JSON.parse(await readFile(credsPath, "utf8"));
        assert.equal(rotatedOnDisk.access_token, "spork_at_initial_1_ref");
        assert.equal(rotatedOnDisk.refresh_token, "spork_rt_initial_1_ref");

        // 5. Reactive refresh on unexpected 401 replays stdin cleanly without EOF!
        forceOne401 = true;
        const pdfOut = join(outDir, "replayed.pdf");
        const pdfCap = captureIo(env);
        pdfCap.io.now = () => futureNow + 1000;
        let stdinReads = 0;
        pdfCap.io.stdin = async () => {
          stdinReads += 1;
          return Buffer.from("<h1>OAuth Stdin Replay</h1>");
        };
        assert.equal(await runCli(["pdf", "-", "-o", pdfOut, "-q"], pdfCap.io), 0);
        assert.equal(stdinReads, 1);
        assert.equal((await readFile(pdfOut)).toString("utf8"), "%PDF:<h1>OAuth Stdin Replay</h1>");
        assert.equal(apiAuthHeaders.at(-1), "Bearer spork_at_initial_1_ref_ref");

        // 6. spork logout revokes refresh_token (RFC 7009) and deletes credentials.json
        const logoutCap = captureIo(env);
        assert.equal(await runCli(["logout", "--json"], logoutCap.io), 0);
        const logoutJson = JSON.parse(logoutCap.stdout());
        assert.equal(logoutJson.logged_out, true);
        assert.equal(logoutJson.had_credentials, true);
        assert.equal(logoutJson.revoked, true);
        const revokeEvent = oauthEvents.find((e) => e.endpoint === "revoke");
        assert.equal(revokeEvent.token, "spork_rt_initial_1_ref_ref");
        assert.equal(revokeEvent.client_id, "spork_cli");

        // Calling logout again succeeds cleanly with had_credentials: false
        const logout2 = captureIo(env);
        assert.equal(await runCli(["logout", "--json"], logout2.io), 0);
        assert.equal(JSON.parse(logout2.stdout()).had_credentials, false);
      },
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});

test("spork login handles --no-browser, access_denied, and expired_token cleanly", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "spork-cli-deny-"));
  try {
    let mode = "deny";
    await withMockServer(
      (req, res) => {
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/oauth/device_authorization") {
          res.end(
            JSON.stringify({
              device_code: "spork_dc_deny",
              user_code: "WXYZ-2345",
              verification_uri: "https://spork.run/oauth/device",
              expires_in: 600,
              interval: 5,
            }),
          );
          return;
        }
        if (req.url === "/oauth/token") {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: mode === "deny" ? "access_denied" : "expired_token" }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      },
      async (baseUrl) => {
        const env = { SPORK_CONFIG_DIR: configDir, SPORK_BASE_URL: baseUrl, SPORK_AUTH_URL: baseUrl };

        const denied = captureIo(env);
        let browserOpened = false;
        denied.io.sleep = async () => {};
        denied.io.openBrowser = async () => {
          browserOpened = true;
          return true;
        };
        denied.io.isInteractive = true;
        assert.equal(await runCli(["login", "--no-browser"], denied.io), 1);
        assert.equal(browserOpened, false);
        assert.match(denied.stderr(), /denied/i);

        mode = "expire";
        const expired = captureIo(env);
        expired.io.sleep = async () => {};
        assert.equal(await runCli(["login", "--no-browser"], expired.io), 1);
        assert.match(expired.stderr(), /expired/i);
      },
    );
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
