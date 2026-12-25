// Loaded before the CLI by `runCli()`. Any use of the network, or of the library that could use it, ends
// the process with a code that no command returns.
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { writeSync } from "node:fs";

function fail(what: string): never {
  writeSync(2, `GUARD: ${what}\n`);
  process.exit(99);
}

globalThis.fetch = (input) => fail(`fetch ${String(input)}`);
Socket.prototype.connect = () => fail("socket");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/huggingface|onnxruntime/.test(specifier)) fail(`import ${specifier}`);
    return nextResolve(specifier, context);
  },
});
