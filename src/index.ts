import { readFile, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseArgs } from "node:util";
import {
  SporkApiError,
  SporkClient,
  type GenerateImageRequest,
  type JobStatus,
  type RemoveBackgroundRequest,
  type ScreenshotWebsiteRequest,
  type Tool,
  type TranscribeAudioRequest,
  type TransformImageRequest,
} from "@spork-run/sdk";

export const CLI_VERSION = "0.1.0";

export interface CliIo {
  stdout: (chunk: string | Uint8Array) => void;
  stderr: (chunk: string) => void;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk) => {
    process.stdout.write(chunk);
  },
  stderr: (chunk) => {
    process.stderr.write(chunk);
  },
};

const HELP_TEXT = `spork ${CLI_VERSION} - CLI for the Spork media and web API

Usage:
  spork <command> [args] [options]

Commands:
  balance                           Check credit balance and limits
  estimate <tool>                   Estimate credit cost before running
  screenshot <url>                  Capture a website screenshot
  markdown <url>                    Convert a webpage or document URL to Markdown
  extract <url>                     Extract structured JSON using --schema
  pdf <url-or-html-file>            Render a URL or local HTML file to PDF
  bg-remove <url-or-file>           Remove background from an image URL or local file
  image <url-or-file>               Resize, crop, convert, or upscale an image
  transcribe <url-or-file>          Transcribe audio/video URL or local file
  generate <prompt>                 Generate an image with FLUX.2
  jobs                              List recent jobs
  job <job_id>                      Inspect a single job
  delete <job_id>                   Purge a job and its stored artifact

Global options:
  -o, --out <path>                  Write binary/text output to file (use '-' for stdout)
      --json                        Print JSON output
      --no-store                    Skip R2 artifact retention (store: false)
      --api-key <key>               API key (defaults to SPORK_API_KEY)
      --base-url <url>              API base URL (defaults to SPORK_BASE_URL)
      --idempotency-key <key>       Explicit Idempotency-Key header
  -h, --help                        Show help
  -v, --version                     Show version
`;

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
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "audio/webm";
    default:
      return "application/octet-stream";
  }
}

function parseIntOpt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer for --${name}: ${value}`);
  }
  return n;
}

function parseFloatOpt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid number for --${name}: ${value}`);
  }
  return n;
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

function printJson(value: unknown, io: CliIo): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const env = io.env ?? process.env;
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (argv[0] === "-v" || argv[0] === "--version") {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }

  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      out: { type: "string", short: "o" },
      json: { type: "boolean" },
      "no-store": { type: "boolean" },
      "api-key": { type: "string" },
      "base-url": { type: "string" },
      "idempotency-key": { type: "string" },
      width: { type: "string" },
      height: { type: "string" },
      format: { type: "string" },
      quality: { type: "string" },
      preset: { type: "string" },
      "full-page": { type: "boolean" },
      "main-only": { type: "boolean" },
      landscape: { type: "boolean" },
      crop: { type: "boolean" },
      "bg-color": { type: "string" },
      schema: { type: "string" },
      instructions: { type: "string" },
      language: { type: "string" },
      task: { type: "string" },
      model: { type: "string" },
      "aspect-ratio": { type: "string" },
      transparent: { type: "boolean" },
      quantity: { type: "string" },
      "duration-seconds": { type: "string" },
      limit: { type: "string" },
      tool: { type: "string" },
      status: { type: "string" },
      cursor: { type: "string" },
    },
  });

  if (parsed.values.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (parsed.values.version) {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }

  const [command, ...rest] = parsed.positionals;
  if (!command) {
    io.stderr("Missing command. Run 'spork --help' for usage.\n");
    return 1;
  }

  const apiKey = parsed.values["api-key"] ?? env.SPORK_API_KEY;
  const baseUrl = parsed.values["base-url"] ?? env.SPORK_BASE_URL;
  const outPath = parsed.values.out;
  const store = parsed.values["no-store"] ? false : undefined;
  const callOpts = parsed.values["idempotency-key"]
    ? { idempotencyKey: parsed.values["idempotency-key"] }
    : undefined;

  let client: SporkClient;
  try {
    client = new SporkClient({
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      autoIdempotencyKey: true,
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  try {
    switch (command) {
      case "balance": {
        const res = await client.getBalance();
        printJson(res, io);
        return 0;
      }

      case "estimate": {
        const tool = rest[0] as Tool | undefined;
        if (!tool) {
          io.stderr("Usage: spork estimate <tool> [--quantity N] [--model M] [--duration-seconds S]\n");
          return 1;
        }
        const res = await client.estimateCost({
          tool,
          quantity: parseIntOpt(parsed.values.quantity, "quantity"),
          model: parsed.values.model as GenerateImageRequest["model"],
          duration_seconds: parseFloatOpt(parsed.values["duration-seconds"], "duration-seconds"),
          full_page: parsed.values["full-page"],
          transparent_background: parsed.values.transparent,
        });
        printJson(res, io);
        return 0;
      }

      case "screenshot": {
        const url = rest[0];
        if (!url) {
          io.stderr("Usage: spork screenshot <url> [-o shot.png]\n");
          return 1;
        }
        const params: ScreenshotWebsiteRequest = {
          url,
          width: parseIntOpt(parsed.values.width, "width"),
          height: parseIntOpt(parsed.values.height, "height"),
          type: parsed.values.format as ScreenshotWebsiteRequest["type"],
          viewport_preset: parsed.values.preset as ScreenshotWebsiteRequest["viewport_preset"],
          full_page: parsed.values["full-page"],
          quality: parseIntOpt(parsed.values.quality, "quality"),
          store,
        };
        if (outPath && !parsed.values.json) {
          const bin = await client.screenshotBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, io);
          if (outPath !== "-") {
            io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})\n`);
          }
        } else {
          printJson(await client.screenshot(params, callOpts), io);
        }
        return 0;
      }

      case "markdown": {
        const url = rest[0];
        if (!url) {
          io.stderr("Usage: spork markdown <url> [-o page.md]\n");
          return 1;
        }
        const res = await client.urlToMarkdown(
          { url, only_main_content: parsed.values["main-only"], store },
          callOpts,
        );
        if (parsed.values.json) {
          printJson(res, io);
        } else {
          await emitOutput(outPath, res.markdown, io);
        }
        return 0;
      }

      case "extract": {
        const url = rest[0];
        const rawSchema = parsed.values.schema;
        if (!url || !rawSchema) {
          io.stderr("Usage: spork extract <url> --schema '<json-or-@file>'\n");
          return 1;
        }
        const schemaText = rawSchema.startsWith("@")
          ? await readFile(rawSchema.slice(1), "utf8")
          : rawSchema;
        const schema = JSON.parse(schemaText) as Record<string, unknown>;
        const res = await client.urlToJson(
          { url, schema, instructions: parsed.values.instructions, store },
          callOpts,
        );
        printJson(parsed.values.json ? res : res.data, io);
        return 0;
      }

      case "pdf": {
        const target = rest[0];
        if (!target) {
          io.stderr("Usage: spork pdf <url-or-html-file> [-o out.pdf]\n");
          return 1;
        }
        const input = isHttpUrl(target)
          ? { url: target }
          : { html: await readFile(target, "utf8") };
        const params = {
          ...input,
          format: parsed.values.format,
          landscape: parsed.values.landscape,
          store,
        };
        if (outPath && !parsed.values.json) {
          const bin = await client.htmlToPdfBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, io);
          if (outPath !== "-") {
            io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credit${bin.creditsCharged === 1 ? "" : "s"})\n`);
          }
        } else {
          printJson(await client.htmlToPdf(params, callOpts), io);
        }
        return 0;
      }

      case "bg-remove": {
        const target = rest[0];
        if (!target) {
          io.stderr("Usage: spork bg-remove <url-or-file> [-o cutout.png]\n");
          return 1;
        }
        const shared: Omit<RemoveBackgroundRequest, "image_url" | "image_file_b64"> = {
          format: parsed.values.format as RemoveBackgroundRequest["format"],
          crop: parsed.values.crop,
          bg_color: parsed.values["bg-color"],
          width: parseIntOpt(parsed.values.width, "width"),
          height: parseIntOpt(parsed.values.height, "height"),
          store,
        };
        if (isHttpUrl(target)) {
          if (outPath && !parsed.values.json) {
            const bin = await client.removeBackgroundBinary({ image_url: target, ...shared }, callOpts);
            await emitOutput(outPath, bin.bytes, io);
            if (outPath !== "-") {
              io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes)\n`);
            }
          } else {
            printJson(await client.removeBackground({ image_url: target, ...shared }, callOpts), io);
          }
        } else {
          const data = await readFile(target);
          const fileInput = { data, filename: basename(target), contentType: guessMimeType(target) };
          if (outPath && !parsed.values.json) {
            const bin = await client.removeBackgroundFileBinary(fileInput, shared, callOpts);
            await emitOutput(outPath, bin.bytes, io);
            if (outPath !== "-") {
              io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes)\n`);
            }
          } else {
            printJson(await client.removeBackgroundFile(fileInput, shared, callOpts), io);
          }
        }
        return 0;
      }

      case "image": {
        const target = rest[0];
        if (!target) {
          io.stderr("Usage: spork image <url-or-file> [-o out.webp]\n");
          return 1;
        }
        const shared: Omit<TransformImageRequest, "image_url" | "image_file_b64"> = {
          width: parseIntOpt(parsed.values.width, "width"),
          height: parseIntOpt(parsed.values.height, "height"),
          format: parsed.values.format as TransformImageRequest["format"],
          quality: parseIntOpt(parsed.values.quality, "quality"),
          store,
        };
        if (isHttpUrl(target)) {
          if (outPath && !parsed.values.json) {
            const bin = await client.imageTransformBinary({ image_url: target, ...shared }, callOpts);
            await emitOutput(outPath, bin.bytes, io);
            if (outPath !== "-") {
              io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes)\n`);
            }
          } else {
            printJson(await client.imageTransform({ image_url: target, ...shared }, callOpts), io);
          }
        } else {
          const data = await readFile(target);
          const fileInput = { data, filename: basename(target), contentType: guessMimeType(target) };
          if (outPath && !parsed.values.json) {
            const bin = await client.imageTransformFileBinary(fileInput, shared, callOpts);
            await emitOutput(outPath, bin.bytes, io);
            if (outPath !== "-") {
              io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes)\n`);
            }
          } else {
            printJson(await client.imageTransformFile(fileInput, shared, callOpts), io);
          }
        }
        return 0;
      }

      case "transcribe": {
        const target = rest[0];
        if (!target) {
          io.stderr("Usage: spork transcribe <url-or-file> [-o out.srt] [--format text|srt|vtt|json]\n");
          return 1;
        }
        const fmt = parsed.values.format;
        const wantRaw = !parsed.values.json && (fmt === "text" || fmt === "srt" || fmt === "vtt");
        const shared: Omit<TranscribeAudioRequest, "response" | "audio_url" | "audio_b64"> = {
          language: parsed.values.language,
          task: parsed.values.task as TranscribeAudioRequest["task"],
          response_format: fmt as TranscribeAudioRequest["response_format"],
          store,
        };
        if (isHttpUrl(target)) {
          if (wantRaw) {
            const raw = await client.transcribeRaw({ audio_url: target, ...shared }, callOpts);
            await emitOutput(outPath, raw.text, io);
          } else {
            const res = await client.transcribe({ audio_url: target, ...shared }, callOpts);
            if (parsed.values.json) {
              printJson(res, io);
            } else {
              await emitOutput(outPath, res.text, io);
            }
          }
        } else {
          const data = await readFile(target);
          const fileInput = { data, filename: basename(target), contentType: guessMimeType(target) };
          if (wantRaw) {
            const raw = await client.transcribeFileRaw(fileInput, shared, callOpts);
            await emitOutput(outPath, raw.text, io);
          } else {
            const res = await client.transcribeFile(fileInput, shared, callOpts);
            if (parsed.values.json) {
              printJson(res, io);
            } else {
              await emitOutput(outPath, res.text, io);
            }
          }
        }
        return 0;
      }

      case "generate": {
        const prompt = rest.join(" ").trim();
        if (!prompt) {
          io.stderr("Usage: spork generate <prompt> [-o art.png]\n");
          return 1;
        }
        const params: GenerateImageRequest = {
          prompt,
          model: parsed.values.model as GenerateImageRequest["model"],
          aspect_ratio: parsed.values["aspect-ratio"] as GenerateImageRequest["aspect_ratio"],
          width: parseIntOpt(parsed.values.width, "width"),
          height: parseIntOpt(parsed.values.height, "height"),
          transparent_background: parsed.values.transparent,
          store,
        };
        if (outPath && !parsed.values.json) {
          const bin = await client.generateImageBinary(params, callOpts);
          await emitOutput(outPath, bin.bytes, io);
          if (outPath !== "-") {
            io.stderr(`Saved ${outPath} (${bin.bytes.byteLength} bytes, ${bin.creditsCharged} credits)\n`);
          }
        } else {
          printJson(await client.generateImage(params, callOpts), io);
        }
        return 0;
      }

      case "jobs": {
        const res = await client.listJobs({
          limit: parseIntOpt(parsed.values.limit, "limit"),
          tool: parsed.values.tool as Tool | undefined,
          status: parsed.values.status as JobStatus | undefined,
          cursor: parsed.values.cursor,
        });
        printJson(res, io);
        return 0;
      }

      case "job": {
        const id = rest[0];
        if (!id) {
          io.stderr("Usage: spork job <job_id>\n");
          return 1;
        }
        printJson(await client.getJob(id), io);
        return 0;
      }

      case "delete": {
        const id = rest[0];
        if (!id) {
          io.stderr("Usage: spork delete <job_id>\n");
          return 1;
        }
        printJson(await client.deleteJob(id), io);
        return 0;
      }

      default:
        io.stderr(`Unknown command: ${command}. Run 'spork --help' for usage.\n`);
        return 1;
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
