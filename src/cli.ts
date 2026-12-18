#!/usr/bin/env node
import { runCli } from "./index.js";

process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") {
    process.exit(0);
  }
  throw err;
});

const code = await runCli(process.argv.slice(2));
process.exitCode = code;
