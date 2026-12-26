#!/usr/bin/env node
import { run } from "./run.ts";

// Not process.exit(): it would cut off output that is still being written.
process.exitCode = await run(process.argv.slice(2));
