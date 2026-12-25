#!/usr/bin/env node
import { run } from "./run.ts";

// A reader such as `head` may close the pipe early. That is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit();
});

// Not process.exit(): it would cut off output that is still being written.
process.exitCode = await run(process.argv.slice(2));
