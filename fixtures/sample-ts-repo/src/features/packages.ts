// A Node.js builtin and an npm package: neither is a file of this repository.
import { join } from "node:path";
import { z } from "zod";

export const configPath = join("config", z.string().parse("app.json"));
