import { access, constants as fsConstants, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
  SporkApiError,
  SporkClient,
  type GenerateImageRequest,
  type GetBalanceResponse,
  type JobStatus,
  type RemoveBackgroundRequest,
  type ScreenshotWebsiteRequest,
  type Tool,
  type TranscribeAudioRequest,
  type TransformImageRequest,
} from "@spork-run/sdk";
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_AUTH_ORIGIN,
  defaultOpenBrowser,
  getCredentialsPath,
  normalizeLoginScope,
  refreshStoredCredentials,
  resolveAuth,
  revokeStoredSession,
  runDeviceLogin,
  type AuthRuntime,
  type ResolvedAuth,
} from "./auth.js";

export { getCredentialsPath, type StoredOAuthCredentials } from "./auth.js";

export const CLI_VERSION = "0.2.0";

export interface CliIo {
  stdout: (chunk: string | Uint8Array) => void;
  stderr: (chunk: string) => void;
  stdin?: () => Promise<Uint8Array>;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  openBrowser?: (url: string) => Promise<boolean>;
  isInteractive?: boolean;
}

async function readProcessStdin(): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => {
    process.stdout.write(chunk);
  },
  stderr: (chunk) => {
    process.stderr.write(chunk);
  },
  stdin: readProcessStdin,
};

type OptionSpec = NonNullable<ParseArgsConfig["options"]>;

const GLOBAL_OPTIONS: OptionSpec = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  out: { type: "string", short: "o" },
  json: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  "no-store": { type: "boolean" },
  "api-key": { type: "string" },
  "base-url": { type: "string" },
  "idempotency-key": { type: "string" },
  timeout: { type: "string" },
};

interface CommandSpec {
  usage: string;
  summary: string;
  options: OptionSpec;
  flagsHelp: string[];
}

const COMMANDS: Record<string, CommandSpec> = {
  login: {
    usage: "spork login [--no-browser] [--scope <execute|read>] [--auth-url <url>]",
    summary: "Sign in via browser (RFC 8628 device flow with per-tool caps)",
    options: {
      "no-browser": { type: "boolean" },
      scope: { type: "string" },
      "auth-url": { type: "string" },
    },
    flagsHelp: [
      "--no-browser                Print the approval URL instead of opening a browser",
      "--scope <execute|read>      Requested scope (default: execute = tools:read tools:execute)",
      "--auth-url <url>            OAuth server origin (defaults to SPORK_AUTH_URL or https://mcp.spork.run)",
    ],
  },
  logout: {
    usage: "spork logout [--auth-url <url>]",
    summary: "Revoke stored OAuth session (RFC 7009) and clear local credentials",
    options: {
      "auth-url": { type: "string" },
    },
    flagsHelp: [
      "--auth-url <url>            Override OAuth server origin for revocation",
    ],
  },
  whoami: {
    usage: "spork whoami [--json]",
    summary: "Show active auth source, workspace, balance, and tool caps",
    options: {},
    flagsHelp: [],
  },
  balance: {
    usage: "spork balance [-o file]",
    summary: "Check credit balance, tier, and workspace limits",
    options: {},
    flagsHelp: [],
  },
  usage: {
    usage: "spork usage [--days N] [-o file]",
    summary: "Show recent credit spend and job totals",
    options: { days: { type: "string" } },
    flagsHelp: ["--days <1-30>               Lookback window in days (default 30)"],
  },
  estimate: {
    usage: "spork estimate <tool> [--quantity N] [--model M] [--duration-seconds S]",
    summary: "Estimate credit cost before running a job",
    options: {
      quantity: { type: "string" },
      model: { type: "string" },
      "duration-seconds": { type: "string" },
      "full-page": { type: "boolean" },
      transparent: { type: "boolean" },
    },
    flagsHelp: [
      "--quantity <N>              Number of calls",
      "--model <klein-4b|klein-9b|dev>",
      "--duration-seconds <S>      Audio duration for transcribe",
      "--full-page                 Estimate full-page screenshot",
      "--transparent               Estimate transparent FLUX.2 output",
    ],
  },
  screenshot: {
    usage: "spork screenshot <url-or-html-or--> [-o shot.png] [options]",
    summary: "Capture a website or HTML screenshot",
    options: {
      width: { type: "string" },
      height: { type: "string" },
      format: { type: "string" },
      quality: { type: "string" },
      preset: { type: "string" },
      "full-page": { type: "boolean" },
      "device-scale-factor": { type: "string" },
      dpr: { type: "string" },
      "block-banners": { type: "boolean" },
      "block-ads": { type: "boolean" },
      "omit-background": { type: "boolean" },
      selector: { type: "string" },
      "wait-for-selector": { type: "string" },
      "wait-until": { type: "string" },
      "delay-ms": { type: "string" },
      header: { type: "string", multiple: true },
    },
    flagsHelp: [
      "--preset <desktop|tablet|mobile>",
      "--width <px> / --height <px>",
      "--format <png|jpeg|webp>    Output image format",
      "--quality <1-100>           JPEG/WebP quality",
      "--full-page                 Capture full scrollable page",
      "--device-scale-factor, --dpr <1|2>  Retina scale factor",
      "--block-banners             Hide cookie banners",
      "--block-ads                 Block ads and trackers",
      "--omit-background           Transparent PNG/WebP background",
      "--selector <css>            Capture only matching element",
      "--wait-for-selector <css>   Wait for element before capture",
      "--wait-until <load|domcontentloaded|networkidle0|networkidle2>",
      "--delay-ms <ms>             Extra wait after load",
      "--header <Name: Value>      Custom request header (repeatable)",
    ],
  },
  markdown: {
    usage: "spork markdown <url> [-o page.md] [--main-only]",
    summary: "Convert a webpage or document URL to clean Markdown",
    options: {
      "main-only": { type: "boolean" },
      "wait-for-selector": { type: "string" },
      "delay-ms": { type: "string" },
      "block-ads": { type: "boolean" },
      header: { type: "string", multiple: true },
    },
    flagsHelp: [
      "--main-only                 Strip nav/header/footer chrome",
      "--wait-for-selector <css>   Wait for element before extraction",
      "--delay-ms <ms>             Extra wait after load",
      "--block-ads                 Block ads and trackers",
      "--header <Name: Value>      Custom request header (repeatable)",
    ],
  },
  extract: {
    usage: "spork extract <url> --schema '<json|@file|->' [--instructions '...']",
    summary: "Extract structured JSON from a live URL using a JSON Schema",
    options: {
      schema: { type: "string" },
      instructions: { type: "string" },
      "wait-for-selector": { type: "string" },
      "delay-ms": { type: "string" },
    },
    flagsHelp: [
      "--schema <json|@file|->     JSON Schema string, @file path, or - for stdin",
      "--instructions <text>       Optional extraction guidance",
      "--wait-for-selector <css>   Wait for element before extraction",
      "--delay-ms <ms>             Extra wait after load",
    ],
  },
  pdf: {
    usage: "spork pdf <url-or-html-file-or--> [-o out.pdf] [options]",
    summary: "Render a URL or HTML file/stdin to PDF",
    options: {
      format: { type: "string" },
      landscape: { type: "boolean" },
      "print-background": { type: "boolean" },
      "block-banners": { type: "boolean" },
      "wait-until": { type: "string" },
      header: { type: "string", multiple: true },
    },
    flagsHelp: [
      "--format <A4|Letter|...>    Paper size format",
      "--landscape                 Landscape orientation",
      "--print-background          Print CSS background colors/images",
      "--block-banners             Hide cookie banners",
      "--wait-until <event>        Navigation wait event",
      "--header <Name: Value>      Custom request header (repeatable)",
    ],
  },
  "bg-remove": {
    usage: "spork bg-remove <url-or-file-or--> [-o cutout.png] [options]",
    summary: "Remove background from an image URL, local file, or stdin",
    options: {
      format: { type: "string" },
      crop: { type: "boolean" },
      "bg-color": { type: "string" },
      width: { type: "string" },
      height: { type: "string" },
      quality: { type: "string" },
      "content-type": { type: "string" },
      filename: { type: "string" },
    },
    flagsHelp: [
      "--format <png|webp|jpeg>    Output image format",
      "--crop                      Tightly crop around subject",
      "--bg-color <#hex>           Solid replacement background color",
      "--width <px> / --height <px>",
      "--quality <1-100>           Output quality",
      "--content-type <mime>       MIME type hint when reading stdin",
      "--filename <name>           Filename hint when reading stdin",
    ],
  },
  image: {
    usage: "spork image <url-or-file-or--> [-o out.webp] [options]",
    summary: "Resize, crop, convert, rotate, or AI-upscale an image",
    options: {
      width: { type: "string" },
      height: { type: "string" },
      format: { type: "string" },
      quality: { type: "string" },
      fit: { type: "string" },
      upscale: { type: "boolean" },
      rotate: { type: "string" },
      "content-type": { type: "string" },
      filename: { type: "string" },
    },
    flagsHelp: [
      "--width <px> / --height <px>",
      "--format <avif|webp|png|jpeg>",
      "--quality <1-100>",
      "--fit <cover|contain|scale-down|crop|pad>",
      "--upscale                   AI upscale (ESRGAN)",
      "--rotate <90|180|270>       Rotate clockwise",
      "--content-type <mime>       MIME type hint when reading stdin",
      "--filename <name>           Filename hint when reading stdin",
    ],
  },
  transcribe: {
    usage: "spork transcribe <url-or-file-or--> [-o out.srt] [options]",
    summary: "Transcribe audio/video URL, local file, or stdin with Whisper",
    options: {
      format: { type: "string" },
      language: { type: "string" },
      task: { type: "string" },
      timestamps: { type: "string" },
      "vad-filter": { type: "boolean" },
      prompt: { type: "string" },
      "content-type": { type: "string" },
      filename: { type: "string" },
    },
    flagsHelp: [
      "--format <text|srt|vtt|json>",
      "--language <code>           ISO 639-1 language hint (e.g. en)",
      "--task <transcribe|translate>",
      "--timestamps <segment|word>",
      "--vad-filter                Filter non-speech silence",
      "--prompt <text>             Vocabulary/spelling prompt hint",
      "--content-type <mime>       MIME type hint when reading stdin",
      "--filename <name>           Filename hint when reading stdin",
    ],
  },
  generate: {
    usage: "spork generate <prompt> [-o art.png] [options]",
    summary: "Generate an image with FLUX.2",
    options: {
      model: { type: "string" },
      "aspect-ratio": { type: "string" },
      width: { type: "string" },
      height: { type: "string" },
      transparent: { type: "boolean" },
    },
    flagsHelp: [
      "--model <klein-4b|klein-9b|dev>",
      "--aspect-ratio <1:1|16:9|4:5|...>",
      "--width <px> / --height <px>",
      "--transparent               Transparent PNG background",
    ],
  },
  jobs: {
    usage: "spork jobs [--limit N] [--tool T] [--status S] [--cursor C]",
    summary: "List recent jobs",
    options: {
      limit: { type: "string" },
      tool: { type: "string" },
      status: { type: "string" },
      cursor: { type: "string" },
    },
    flagsHelp: [
      "--limit <1-50>              Max jobs to return",
      "--tool <tool>               Filter by tool (accepts CLI names like bg-remove, pdf)",
      "--status <succeeded|failed|...>",
      "--cursor <token>            Pagination cursor",
    ],
  },
  job: {
    usage: "spork job <job_id>",
    summary: "Inspect a single job and its signed download URL",
    options: {},
    flagsHelp: [],
  },
  download: {
    usage: "spork download <job_id> -o <file|->",
    summary: "Download stored output bytes for a job",
    options: {},
    flagsHelp: [],
  },
  delete: {
    usage: "spork delete <job_id>",
    summary: "Purge a job and its stored artifact",
    options: {},
    flagsHelp: [],
  },
};

const TOOL_ALIASES: Record<string, Tool> = {
  "bg-remove": "bg_remove",
  bg_remove: "bg_remove",
  image: "image_transform",
  image_transform: "image_transform",
  pdf: "html_to_pdf",
  html_to_pdf: "html_to_pdf",
  screenshot: "screenshot",
  markdown: "url_to_markdown",
  url_to_markdown: "url_to_markdown",
  extract: "url_to_json",
  url_to_json: "url_to_json",
  transcribe: "transcribe",
  generate: "image_generate",
  image_generate: "image_generate",
};

function renderGlobalHelp(): string {
  const rows = Object.entries(COMMANDS)
    .map(([name, spec]) => `  ${name.padEnd(14)} ${spec.summary}`)
    .join("\n");
  return `spork ${CLI_VERSION} - CLI for the Spork media and web API

Usage:
  spork <command> [args] [options]
  spork <command> --help

Commands:
${rows}

Global options:
  -o, --out <path>                  Write output to file (use '-' for stdout)
      --json                        Print JSON output (with -o on binary cmds, writes file + prints metadata JSON)
  -q, --quiet                       Suppress informational stderr messages
      --no-store                    Skip artifact storage retention (store: false)
      --timeout <ms>                Request timeout in milliseconds (default 60000)
      --api-key <key>               API key (overrides SPORK_API_KEY and 'spork login' session)
      --base-url <url>              API base URL (defaults to SPORK_BASE_URL)
      --idempotency-key <key>       Explicit Idempotency-Key header
  -h, --help                        Show help
  -v, --version                     Show version
`;
}

function renderCommandHelp(name: string, spec: CommandSpec): string {
  const lines = [
    `${spec.summary}`,
    "",
    `Usage:`,
    `  ${spec.usage}`,
  ];
  if (spec.flagsHelp.length > 0) {
    lines.push("", "Options:", ...spec.flagsHelp.map((f) => `  ${f}`));
  }
  lines.push(
    "",
    "Global options:",
    "  -o, --out <path>            Write output to file (or '-' for stdout)",
    "      --json                  Print JSON output",
    "  -q, --quiet                 Suppress informational stderr messages",
    "      --no-store              Skip artifact storage (store: false)",
    "      --timeout <ms>          Request timeout in ms (default 60000)",
    "      --api-key <key>         API key (overrides SPORK_API_KEY and 'spork login' session)",
    "      --idempotency-key <key> Explicit Idempotency-Key header",
  );
  return `${lines.join("\n")}\n`;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function guessMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".avif":
      return "image/avif";
    case ".gif":
      return "image/gif";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    case ".ogg":
      return "audio/ogg";
    case ".flac":
      return "audio/flac";
    case ".aac":
      return "audio/aac";
    case ".opus":
      return "audio/opus";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".mkv":
      return "video/x-matroska";
    case ".webm":
      return "audio/webm";
    default:
      return "application/octet-stream";
  }
}

function parseIntOpt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const s = String(value).trim();
  if (!/^-?\d+$/.test(s)) {
    throw new Error(`Invalid integer for --${name}: ${s}`);
  }
  return Number.parseInt(s, 10);
}

function parseFloatOpt(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const s = String(value).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) {
    throw new Error(`Invalid number for --${name}: ${s}`);
  }
  return Number.parseFloat(s);
}

function parseHeadersOpt(values: unknown): Record<string, string> | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const raw of values) {
    const str = String(raw);
    const idx = str.indexOf(":");
    if (idx <= 0) {
      throw new Error(`Invalid --header value (expected 'Name: Value'): ${str}`);
    }
    out[str.slice(0, idx).trim()] = str.slice(idx + 1).trim();
  }
  return out;
}

async function ensureOutDirWritable(outPath: string | undefined): Promise<void> {
  if (!outPath || outPath === "-") return;
  const dir = dirname(outPath);
  try {
    await access(dir, fsConstants.W_OK);
  } catch {
    throw new Error(`Output directory does not exist or is not writable: ${dir}`);
  }
}

async function emitOutput(
  outPath: string | undefined,
  data: Uint8Array | string,
  io: CliIo,
): Promise<void> {
  if (!outPath || outPath === "-") {
    io.stdout(data);
    if (typeof data === "string" && !data.endsWith("\n")) {
      io.stdout("\n");
    }
    return;
  }
  await writeFile(outPath, data);
}

async function emitJson(value: unknown, outPath: string | undefined, io: CliIo): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await emitOutput(outPath, text, io);
}

async function readBinaryTarget(
  target: string,
  filenameHint: string | undefined,
  contentTypeHint: string | undefined,
  io: CliIo,
): Promise<{ data: Uint8Array; filename: string; contentType: string }> {
  if (target === "-") {
    const reader = io.stdin ?? readProcessStdin;
    const data = await reader();
    const filename = filenameHint ?? "stdin.bin";
    return {
      data,
      filename,
      contentType: contentTypeHint ?? guessMimeType(filename),
    };
  }
  const data = await readFile(target);
  const filename = filenameHint ?? basename(target);
  return {
    data,
    filename,
    contentType: contentTypeHint ?? guessMimeType(target),
  };
}

async function readTextTarget(target: string, io: CliIo): Promise<string> {
  if (target === "-") {
    const reader = io.stdin ?? readProcessStdin;
    return Buffer.from(await reader()).toString("utf8");
  }
  return readFile(target, "utf8");
}

function assertMaxPositionals(rest: string[], max: number, usage: string): void {
  if (rest.length > max) {
    throw new Error(`Unexpected extra argument: ${rest[max]}. Usage: ${usage}`);
  }
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const env = io.env ?? process.env;
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    io.stdout(renderGlobalHelp());
    return 0;
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }
  if (argv[0] === "help") {
    const topic = argv[1];
    if (topic && COMMANDS[topic]) {
      io.stdout(renderCommandHelp(topic, COMMANDS[topic]));
      return 0;
    }
    if (topic) {
      io.stderr(`Unknown command: ${topic}. Run 'spork --help' for usage.\n`);
      return 1;
    }
    io.stdout(renderGlobalHelp());
    return 0;
  }

  const command = argv[0];
  const spec = COMMANDS[command];
  if (!spec) {
    io.stderr(`Unknown command: ${command}. Run 'spork --help' for usage.\n`);
    return 1;
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: { ...GLOBAL_OPTIONS, ...spec.options },
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\nRun 'spork ${command} --help' for options.\n`);
    return 1;
  }

  if (parsed.values.help) {
    io.stdout(renderCommandHelp(command, spec));
    return 0;
  }
  if (parsed.values.version) {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }

  const rest = parsed.positionals;
  const values = parsed.values as Record<string, unknown>;
  const outPath = values.out as string | undefined;
  const asJson = Boolean(values.json);
  const quiet = Boolean(values.quiet);
  const store = values["no-store"] ? false : undefined;
  const callOpts = values["idempotency-key"]
    ? { idempotencyKey: String(values["idempotency-key"]) }
    : undefined;

  const logSaved = (msg: string) => {
    if (!quiet) io.stderr(`${msg}\n`);
  };

  try {
    // Validate required positionals + output directory BEFORE requiring API key or spending credits
    if (command === "estimate" && !rest[0]) {
      io.stderr(`Usage: ${spec.usage}\n`);
      return 1;
    }
    if (["screenshot", "markdown", "pdf", "bg-remove", "image", "transcribe", "job", "download", "delete"].includes(command)) {
      if (!rest[0]) {
        io.stderr(`Usage: ${spec.usage}\n`);
        return 1;
      }
      assertMaxPositionals(rest, 1, spec.usage);
    }
    if (command === "extract") {
      if (!rest[0] || !values.schema) {
        io.stderr(`Usage: ${spec.usage}\n`);
        return 1;
      }
      assertMaxPositionals(rest, 1, spec.usage);
    }
    if (command === "generate" && rest.join(" ").trim() === "") {
      io.stderr(`Usage: ${spec.usage}\n`);
      return 1;
    }
    if (["balance", "usage", "jobs", "login", "logout", "whoami"].includes(command)) {
      assertMaxPositionals(rest, 0, spec.usage);
    }

    await ensureOutDirWritable(outPath);

    const runtime: AuthRuntime = {
      env,
      fetchFn: io.fetch ?? fetch,
      sleep: io.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      now: io.now ?? (() => Date.now()),
      openBrowser: io.openBrowser ?? defaultOpenBrowser,
      isInteractive: io.isInteractive ?? Boolean(process.stdout.isTTY),
    };

    const explicitBaseUrl = (values["base-url"] as string | undefined) ?? env.SPORK_BASE_URL;
    const timeoutMs = parseIntOpt(values.timeout, "timeout");

    const buildClient = (token: string, resolvedBaseUrl?: string) =>
      new SporkClient({
        apiKey: token,
        ...(resolvedBaseUrl ? { baseUrl: resolvedBaseUrl } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(io.fetch ? { fetchImpl: io.fetch } : {}),
        autoIdempotencyKey: true,
      });

    // Handle auth lifecycle commands before general credential resolution
    if (command === "login") {
      const authOrigin =
        (values["auth-url"] as string | undefined) ??
        env.SPORK_AUTH_URL ??
        DEFAULT_AUTH_ORIGIN;
      const resource = (explicitBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");
      const scope = normalizeLoginScope(values.scope as string | undefined);
      const { credentials, credentialsPath } = await runDeviceLogin(
        {
          authOrigin,
          resource,
          scope,
          noBrowser: Boolean(values["no-browser"]),
          quiet,
          asJson,
          stderr: io.stderr,
        },
        runtime,
      );
      let balance: GetBalanceResponse | null = null;
      try {
        balance = await buildClient(credentials.access_token, resource).getBalance();
      } catch {
        // Credentials are already saved; continue without failing login
      }
      if (asJson) {
        await emitJson(
          {
            authenticated: true,
            auth_source: "oauth",
            resource: credentials.resource,
            scope: credentials.scope,
            expires_at: credentials.expires_at,
            credentials_path: credentialsPath,
            ...(balance ? {
              account_id: balance.account_id,
              tier: balance.tier,
              total_available_credits: balance.total_available_credits,
              usd_value: balance.usd_value,
              allowed_tools: balance.allowed_tools ?? null,
              max_credits_per_call: balance.max_credits_per_call,
              daily_credit_limit: balance.daily_credit_limit,
            } : {}),
          },
          outPath,
          io,
        );
      } else {
        const lines: string[] = [];
        if (balance) {
          lines.push(
            `Signed in to Spork workspace ${balance.account_id} (${balance.tier}, ${balance.total_available_credits} credits available).`,
          );
          if (balance.allowed_tools && balance.allowed_tools.length > 0) {
            lines.push(`Allowed tools: ${balance.allowed_tools.join(", ")}`);
          }
          const caps: string[] = [];
          if (balance.max_credits_per_call !== null) caps.push(`${balance.max_credits_per_call}/call`);
          if (balance.daily_credit_limit !== null) caps.push(`${balance.daily_credit_limit}/day`);
          if (caps.length > 0) {
            lines.push(`Spend caps: ${caps.join(", ")}`);
          }
        } else {
          lines.push(`Signed in to Spork (${credentials.resource}).`);
        }
        lines.push(`Credentials saved to ${credentialsPath}`);
        await emitOutput(outPath, `${lines.join("\n")}\n`, io);
      }
      return 0;
    }

    if (command === "logout") {
      const authOriginOverride = (values["auth-url"] as string | undefined) ?? env.SPORK_AUTH_URL;
      const result = await revokeStoredSession(authOriginOverride, runtime);
      if (asJson) {
        await emitJson(
          {
            logged_out: true,
            had_credentials: result.hadCredentials,
            revoked: result.revoked,
            credentials_path: result.credentialsPath,
          },
          outPath,
          io,
        );
      } else if (!result.hadCredentials) {
        await emitOutput(outPath, "Already logged out (no stored credentials found).\n", io);
      } else if (result.revoked) {
        await emitOutput(
          outPath,
          `Revoked Spork CLI session and removed ${result.credentialsPath}\n`,
          io,
        );
      } else {
        await emitOutput(
          outPath,
          `Removed local credentials at ${result.credentialsPath} (remote revocation could not be reached).\n`,
          io,
        );
      }
      return 0;
    }

    // Memoize stdin so an automatic 401 token refresh + retry never re-reads EOF on piped input
    let cachedStdin: Promise<Uint8Array> | null = null;
    const rawStdin = io.stdin ?? readProcessStdin;
    const safeIo: CliIo = {
      ...io,
      stdin: () => {
        if (!cachedStdin) cachedStdin = rawStdin();
        return cachedStdin;
      },
    };

    const flagApiKey = values["api-key"] as string | undefined;
    let auth: ResolvedAuth | null = await resolveAuth(
      { flagApiKey, allowUnauthenticated: command === "whoami" },
      runtime,
    );

    if (command === "whoami" && !auth) {
      const credsPath = getCredentialsPath(env);
      if (asJson) {
        await emitJson({ authenticated: false, credentials_path: credsPath }, outPath, io);
      } else {
        io.stderr("Not logged in. Run 'spork login' or set SPORK_API_KEY.\n");
      }
      return 1;
    }

    const executeWithClient = async (activeAuth: ResolvedAuth): Promise<number> => {
      const effectiveBaseUrl = explicitBaseUrl ?? activeAuth.credentials?.resource;
      const client = buildClient(activeAuth.token, effectiveBaseUrl);
      const ioRef = safeIo;

      if (command === "whoami") {
        const balance = await client.getBalance();
        if (asJson) {
          await emitJson(
            {
              authenticated: true,
              auth_source: activeAuth.source,
              ...(activeAuth.credentials
                ? {
                    token_expires_at: activeAuth.credentials.expires_at,
                    credentials_path: activeAuth.credentialsPath,
                  }
                : {}),
              ...balance,
            },
            outPath,
            ioRef,
          );
        } else {
          const sourceLabel =
            activeAuth.source === "flag"
              ? "--api-key flag"
              : activeAuth.source === "env"
                ? "SPORK_API_KEY"
                : `oauth (${activeAuth.credentialsPath}, expires ${activeAuth.credentials?.expires_at})`;
          const toolsLabel =
            balance.allowed_tools && balance.allowed_tools.length > 0
              ? balance.allowed_tools.join(", ")
              : "all";
          const caps: string[] = [];
          if (balance.max_credits_per_call !== null) caps.push(`${balance.max_credits_per_call}/call`);
          if (balance.daily_credit_limit !== null) caps.push(`${balance.daily_credit_limit}/day`);
          const lines = [
            `Workspace:  ${balance.account_id} (${balance.tier})`,
            `Auth:       ${sourceLabel}`,
            `Balance:    ${balance.total_available_credits} credits ($${balance.usd_value.toFixed(2)})`,
            `Scopes:     ${balance.scopes.join(", ")}`,
            `Tools:      ${toolsLabel}`,
          ];
          if (caps.length > 0) {
            lines.push(`Caps:       ${caps.join(", ")}`);
          }
          await emitOutput(outPath, `${lines.join("\n")}\n`, ioRef);
        }
        return 0;
      }

      switch (command) {
      case "balance": {
        await emitJson(await client.getBalance(), outPath, ioRef);
        return 0;
      }

      case "usage": {
        const days = parseIntOpt(values.days, "days") ?? 30;
        await emitJson(await client.getUsage(days), outPath, ioRef);
        return 0;
      }

      case "estimate": {
        const toolRaw = rest[0]!;
        const tool = TOOL_ALIASES[toolRaw] ?? (toolRaw as Tool);
        const res = await client.estimateCost({
          tool,
          quantity: parseIntOpt(values.quantity, "quantity"),
          model: values.model as GenerateImageRequest["model"],
          duration_seconds: parseFloatOpt(values["duration-seconds"], "duration-seconds"),
          full_page: values["full-page"] as boolean | undefined,
          transparent_background: values.transparent as boolean | undefined,
        });
        await emitJson(res, outPath, ioRef);
        return 0;
      }

      case "screenshot": {
        const target = rest[0]!;
        const input = isHttpUrl(target)
          ? { url: target }
          : { html: await readTextTarget(target, ioRef) };
        const dpr = parseIntOpt(values["device-scale-factor"] ?? values.dpr, "device-scale-factor");
        const params: ScreenshotWebsiteRequest = {
          ...input,
          width: parseIntOpt(values.width, "width"),
          height: parseIntOpt(values.height, "height"),
          type: values.format as ScreenshotWebsiteRequest["type"],
          viewport_preset: values.preset as ScreenshotWebsiteRequest["viewport_preset"],
          full_page: values["full-page"] as boolean | undefined,
          device_scale_factor: dpr,
          block_banners: values["block-banners"] as boolean | undefined,
          block_ads: values["block-ads"] as boolean | undefined,
          omit_background: values["omit-background"] as boolean | undefined,
          selector: values.selector as string | undefined,
          wait_for_selector: values["wait-for-selector"] as string | undefined,
          wait_until: values["wait-until"] as ScreenshotWebsiteRequest["wait_until"],
          delay_ms: parseIntOpt(values["delay-ms"], "delay-ms"),
          headers: parseHeadersOpt(values.header),
          quality: parseIntOpt(values.quality, "quality"),
          store,
        };
        if (outPath) {
          const bin = await client.screenshotBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, ioRef);
          if (asJson && outPath !== "-") {
            ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
          } else if (outPath !== "-") {
            logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
          }
        } else {
          await emitJson(await client.screenshot(params, callOpts), undefined, ioRef);
        }
        return 0;
      }

      case "markdown": {
        const url = rest[0]!;
        const res = await client.urlToMarkdown(
          {
            url,
            only_main_content: values["main-only"] as boolean | undefined,
            wait_for_selector: values["wait-for-selector"] as string | undefined,
            delay_ms: parseIntOpt(values["delay-ms"], "delay-ms"),
            block_ads: values["block-ads"] as boolean | undefined,
            headers: parseHeadersOpt(values.header),
            store,
          },
          callOpts,
        );
        if (asJson) {
          await emitJson(res, outPath, ioRef);
        } else {
          await emitOutput(outPath, res.markdown, ioRef);
        }
        return 0;
      }

      case "extract": {
        const url = rest[0]!;
        const rawSchema = String(values.schema);
        const schemaText = rawSchema === "-"
          ? await readTextTarget("-", ioRef)
          : rawSchema.startsWith("@")
            ? await readFile(rawSchema.slice(1), "utf8")
            : rawSchema;
        const schema = JSON.parse(schemaText) as Record<string, unknown>;
        const res = await client.urlToJson(
          {
            url,
            schema,
            instructions: values.instructions as string | undefined,
            wait_for_selector: values["wait-for-selector"] as string | undefined,
            delay_ms: parseIntOpt(values["delay-ms"], "delay-ms"),
            store,
          },
          callOpts,
        );
        await emitJson(asJson ? res : res.data, outPath, ioRef);
        return 0;
      }

      case "pdf": {
        const target = rest[0]!;
        const input = isHttpUrl(target)
          ? { url: target }
          : { html: await readTextTarget(target, ioRef) };
        const params = {
          ...input,
          format: values.format as string | undefined,
          landscape: values.landscape as boolean | undefined,
          print_background: values["print-background"] as boolean | undefined,
          block_banners: values["block-banners"] as boolean | undefined,
          wait_until: values["wait-until"] as "load" | "domcontentloaded" | "networkidle0" | "networkidle2" | undefined,
          headers: parseHeadersOpt(values.header),
          store,
        };
        if (outPath) {
          const bin = await client.htmlToPdfBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, ioRef);
          if (asJson && outPath !== "-") {
            ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
          } else if (outPath !== "-") {
            logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
          }
        } else {
          await emitJson(await client.htmlToPdf(params, callOpts), undefined, ioRef);
        }
        return 0;
      }

      case "bg-remove": {
        const target = rest[0]!;
        const shared: Omit<RemoveBackgroundRequest, "image_url" | "image_file_b64"> = {
          format: values.format as RemoveBackgroundRequest["format"],
          crop: values.crop as boolean | undefined,
          bg_color: values["bg-color"] as string | undefined,
          width: parseIntOpt(values.width, "width"),
          height: parseIntOpt(values.height, "height"),
          quality: parseIntOpt(values.quality, "quality"),
          store,
        };
        if (isHttpUrl(target)) {
          if (outPath) {
            const bin = await client.removeBackgroundBinary({ image_url: target, ...shared }, callOpts);
            await emitOutput(outPath, bin.bytes, ioRef);
            if (asJson && outPath !== "-") {
              ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
            } else if (outPath !== "-") {
              logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
            }
          } else {
            await emitJson(await client.removeBackground({ image_url: target, ...shared }, callOpts), undefined, ioRef);
          }
        } else {
          const fileInput = await readBinaryTarget(
            target,
            values.filename as string | undefined,
            values["content-type"] as string | undefined,
            ioRef,
          );
          if (outPath) {
            const bin = await client.removeBackgroundFileBinary(fileInput, shared, callOpts);
            await emitOutput(outPath, bin.bytes, ioRef);
            if (asJson && outPath !== "-") {
              ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
            } else if (outPath !== "-") {
              logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
            }
          } else {
            await emitJson(await client.removeBackgroundFile(fileInput, shared, callOpts), undefined, ioRef);
          }
        }
        return 0;
      }

      case "image": {
        const target = rest[0]!;
        const shared: Omit<TransformImageRequest, "image_url" | "image_file_b64"> = {
          width: parseIntOpt(values.width, "width"),
          height: parseIntOpt(values.height, "height"),
          format: values.format as TransformImageRequest["format"],
          quality: parseIntOpt(values.quality, "quality"),
          fit: values.fit as TransformImageRequest["fit"],
          upscale: values.upscale as boolean | undefined,
          rotate: parseIntOpt(values.rotate, "rotate") as TransformImageRequest["rotate"],
          store,
        };
        if (isHttpUrl(target)) {
          if (outPath) {
            const bin = await client.imageTransformBinary({ image_url: target, ...shared }, callOpts);
            await emitOutput(outPath, bin.bytes, ioRef);
            if (asJson && outPath !== "-") {
              ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
            } else if (outPath !== "-") {
              logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
            }
          } else {
            await emitJson(await client.imageTransform({ image_url: target, ...shared }, callOpts), undefined, ioRef);
          }
        } else {
          const fileInput = await readBinaryTarget(
            target,
            values.filename as string | undefined,
            values["content-type"] as string | undefined,
            ioRef,
          );
          if (outPath) {
            const bin = await client.imageTransformFileBinary(fileInput, shared, callOpts);
            await emitOutput(outPath, bin.bytes, ioRef);
            if (asJson && outPath !== "-") {
              ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
            } else if (outPath !== "-") {
              logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
            }
          } else {
            await emitJson(await client.imageTransformFile(fileInput, shared, callOpts), undefined, ioRef);
          }
        }
        return 0;
      }

      case "transcribe": {
        const target = rest[0]!;
        const fmt = values.format as string | undefined;
        const wantRaw = !asJson && (fmt === "text" || fmt === "srt" || fmt === "vtt");
        const wantJsonOutput = asJson || fmt === "json";
        const shared: Omit<TranscribeAudioRequest, "response" | "audio_url" | "audio_b64"> = {
          language: values.language as string | undefined,
          task: values.task as TranscribeAudioRequest["task"],
          timestamps: values.timestamps as TranscribeAudioRequest["timestamps"],
          vad_filter: values["vad-filter"] as boolean | undefined,
          prompt: values.prompt as string | undefined,
          response_format: fmt as TranscribeAudioRequest["response_format"],
          store,
        };
        if (isHttpUrl(target)) {
          if (wantRaw) {
            const raw = await client.transcribeRaw(
              { audio_url: target, ...shared, response_format: fmt as "text" | "srt" | "vtt" },
              callOpts,
            );
            await emitOutput(outPath, raw.text, ioRef);
          } else {
            const res = await client.transcribe({ audio_url: target, ...shared }, callOpts);
            if (wantJsonOutput) {
              await emitJson(res, outPath, ioRef);
            } else {
              await emitOutput(outPath, res.text, ioRef);
            }
          }
        } else {
          const fileInput = await readBinaryTarget(
            target,
            values.filename as string | undefined,
            values["content-type"] as string | undefined,
            ioRef,
          );
          if (wantRaw) {
            const raw = await client.transcribeFileRaw(
              fileInput,
              { ...shared, response_format: fmt as "text" | "srt" | "vtt" },
              callOpts,
            );
            await emitOutput(outPath, raw.text, ioRef);
          } else {
            const res = await client.transcribeFile(fileInput, shared, callOpts);
            if (wantJsonOutput) {
              await emitJson(res, outPath, ioRef);
            } else {
              await emitOutput(outPath, res.text, ioRef);
            }
          }
        }
        return 0;
      }

      case "generate": {
        const prompt = rest.join(" ").trim();
        const params: GenerateImageRequest = {
          prompt,
          model: values.model as GenerateImageRequest["model"],
          aspect_ratio: values["aspect-ratio"] as GenerateImageRequest["aspect_ratio"],
          width: parseIntOpt(values.width, "width"),
          height: parseIntOpt(values.height, "height"),
          transparent_background: values.transparent as boolean | undefined,
          store,
        };
        if (outPath) {
          const bin = await client.generateImageBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, ioRef);
          if (asJson && outPath !== "-") {
            ioRef.stdout(`${JSON.stringify({ job_id: bin.jobId, credits_charged: bin.creditsCharged, bytes: bin.bytes.byteLength, content_type: bin.contentType, output_path: outPath }, null, 2)}\n`);
          } else if (outPath !== "-") {
            logSaved(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})`);
          }
        } else {
          await emitJson(await client.generateImage(params, callOpts), undefined, ioRef);
        }
        return 0;
      }

      case "jobs": {
        const toolRaw = values.tool as string | undefined;
        const tool = toolRaw ? (TOOL_ALIASES[toolRaw] ?? (toolRaw as Tool)) : undefined;
        const res = await client.listJobs({
          limit: parseIntOpt(values.limit, "limit"),
          tool,
          status: values.status as JobStatus | undefined,
          cursor: values.cursor as string | undefined,
        });
        await emitJson(res, outPath, ioRef);
        return 0;
      }

      case "job": {
        await emitJson(await client.getJob(rest[0]!), outPath, ioRef);
        return 0;
      }

      case "download": {
        const bin = await client.downloadJob(rest[0]!);
        await emitOutput(outPath ?? "-", bin.bytes, ioRef);
        if (outPath && outPath !== "-") {
          logSaved(`Downloaded ${outPath} (${bin.bytes.byteLength} bytes)`);
        }
        return 0;
      }

      case "delete": {
        await emitJson(await client.deleteJob(rest[0]!), outPath, ioRef);
        return 0;
      }

      default:
        ioRef.stderr(`Unknown command: ${command}. Run 'spork --help' for usage.\n`);
        return 1;
      }
    };

    try {
      return await executeWithClient(auth!);
    } catch (err) {
      if (
        err instanceof SporkApiError &&
        err.status === 401 &&
        auth?.source === "oauth" &&
        auth.credentials?.refresh_token
      ) {
        const refreshed = await refreshStoredCredentials(auth.credentials, runtime);
        auth = {
          ...auth,
          token: refreshed.access_token,
          credentials: refreshed,
        };
        return await executeWithClient(auth);
      }
      throw err;
    }
  } catch (err) {
    if (err instanceof SporkApiError) {
      const reqPart = err.requestId ? ` (request_id=${err.requestId})` : "";
      io.stderr(`Spork API error [${err.status} ${err.code}]: ${err.message}${reqPart}\n`);
      return 2;
    }
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
