// Makes the package that is published, in dist/npm: the four packages as JavaScript, the built page, and the
// licenses. `pnpm build` builds the page first.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative } from "node:path";

import { parseFile } from "../packages/core/src/ast/parse.ts";
import { VERSION } from "../packages/core/src/version.ts";
import { UI_FILES } from "../packages/server/src/ui.ts";

const ROOT = join(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "dist/npm");
const LIBRARY = join(OUTPUT, "lib");
const PAGE = join(ROOT, "packages/web/dist");
/** Made by Vite: what the page contains, with the license of each. */
const LICENSES = "licenses.json";
const PACKAGES = ["core", "mcp", "server", "cli"];
/** Someone has looked into this version for code of others. What has a notice in the code keeps it there. */
const CYTOSCAPE = {
  version: "3.35.1",
  contents: `cytoscape contains code of these projects, each under the MIT License with the terms above:
  - lodash: Copyright OpenJS Foundation and other contributors <https://openjsf.org/>. Based on
    Underscore.js, copyright Jeremy Ashkenas, DocumentCloud and Investigative Reporters & Editors
    <http://underscorejs.org/>
  - heap.js by Xueqiao Xu <https://github.com/qiao/heap.js>
Further notices are in lib/web/dist/assets/index.js, next to the code that they are for.`,
};
const SCOPE = "@repo-intel/";
/** The name on npm (ADR 38). The packages in this repository and the command have names of their own. */
const NAME = "@laden-st/repo-intel";
const REPOSITORY = "https://github.com/laden-st/repo-intel";

interface Manifest {
  version: string;
  dependencies?: Record<string, string>;
  engines: Record<string, string>;
}

interface License {
  name: string;
  version: string;
  identifier: string;
  text: string;
}

const readJson = <T>(...path: string[]): T => JSON.parse(readFileSync(join(...path), "utf8")) as T;
const listFiles = (directory: string): string[] =>
  globSync("**/*", { cwd: directory, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .toSorted();

rmSync(OUTPUT, { recursive: true, force: true });
const tsc = join(ROOT, "node_modules/typescript/bin/tsc");
const project = join(import.meta.dirname, "tsconfig.build.json");
execFileSync(process.execPath, [tsc, "-p", project], { stdio: "inherit" });
const dependencies = readDependencies();
for (const file of listFiles(LIBRARY)) linkPackages(file);
copyPage();
writeFileSync(join(OUTPUT, "THIRD_PARTY_NOTICES"), describeLicenses());
for (const file of ["LICENSE", "packaging/README.md"]) {
  cpSync(join(ROOT, file), join(OUTPUT, file.replace("packaging/", "")));
}
writeFileSync(join(OUTPUT, "package.json"), `${JSON.stringify(createManifest(), null, 2)}\n`);
process.stdout.write(`Built ${NAME} ${VERSION} in ${OUTPUT}\n`);

function createManifest() {
  return {
    name: NAME,
    version: VERSION,
    description: "Local, offline-first index of a TypeScript/JavaScript repository",
    keywords: [
      "typescript",
      "javascript",
      "code-search",
      "semantic-search",
      "dependency-graph",
      "impact-analysis",
      "mcp",
      "cli",
    ],
    homepage: `${REPOSITORY}#readme`,
    bugs: { url: `${REPOSITORY}/issues` },
    // Written as npm does it itself. To publish from GitHub, it has to be exactly the repository there.
    repository: { type: "git", url: `git+${REPOSITORY}.git` },
    author: "Aliaksandr Tseliuk",
    license: "MIT",
    // To publish it, someone has to take this out on purpose.
    private: true,
    // Without this, npm takes a package with a scope for a private one.
    publishConfig: { access: "public" },
    type: "module",
    bin: { "repo-intel": "lib/cli/src/index.js" },
    // A program, not a library: nothing in it can be imported.
    exports: {},
    files: ["lib", "THIRD_PARTY_NOTICES"],
    engines: readJson<Manifest>(ROOT, "package.json").engines,
    dependencies,
  };
}

/**
 * What the packages need, in exactly the versions that the tests ran with. An installation knows nothing of our
 * lockfile, and the checks in front of `oxc-resolver` were made for one version of it (ADR 11).
 */
function readDependencies(): Record<string, string> {
  const versions = new Map<string, string>();
  for (const name of PACKAGES) {
    const directory = join(ROOT, "packages", name);
    const { dependencies: own = {} } = readJson<Manifest>(directory, "package.json");
    for (const dependency of Object.keys(own)) {
      if (dependency.startsWith(SCOPE)) continue;
      const { version } = readJson<Manifest>(directory, "node_modules", dependency, "package.json");
      const known = versions.get(dependency) ?? version;
      if (known !== version) throw new Error(`${dependency} is there as ${known} and ${version}`);
      versions.set(dependency, version);
    }
  }
  return Object.fromEntries([...versions].toSorted(([a], [b]) => (a < b ? -1 : 1)));
}

/** In one package, the others are files next to it. Fails if an import would lead nowhere after that. */
function linkPackages(file: string): void {
  const directory = dirname(file);
  const up = relative(directory, LIBRARY).replaceAll("\\", "/");
  const source = readFileSync(file, "utf8").replaceAll(
    /"@repo-intel\/(\w+)"/g,
    (_, name: string) => `"${up}/${name}/src/index.js"`,
  );
  const { imports, parseError } = parseFile(file, source);
  if (parseError !== undefined) throw new Error(`${file}: ${parseError}`);
  for (const { specifier } of imports) {
    const isThere = specifier.startsWith(".")
      ? specifier.endsWith(".js") && existsSync(join(directory, specifier))
      : isBuiltin(specifier) ||
        Object.keys(dependencies).some((name) => `${specifier}/`.startsWith(`${name}/`));
    if (!isThere) throw new Error(`${file} imports ${specifier}, which the package does not have`);
  }
  writeFileSync(file, source);
}

/** Copies exactly what the server serves, and fails if the build of the page made anything else. */
function copyPage(): void {
  const names = [...UI_FILES.map(({ file }) => file), LICENSES];
  const expected = new Set(names.map((name) => join(PAGE, name)));
  const unknown = listFiles(PAGE).filter((file) => !expected.has(file));
  if (unknown.length > 0) {
    throw new Error(`Not in the list of packages/server/src/ui.ts: ${unknown.join(", ")}`);
  }
  for (const { file } of UI_FILES) {
    const target = join(LIBRARY, "web/dist", file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(PAGE, file), target);
  }
}

/** The page contains other people's code. All other libraries are installed on their own. */
function describeLicenses(): string {
  const licenses = readJson<License[]>(PAGE, LICENSES);
  // It makes the style sheet, so Vite does not see it in the page.
  const tailwind = join(ROOT, "packages/web/node_modules/tailwindcss");
  licenses.push({
    name: "tailwindcss",
    version: readJson<Manifest>(tailwind, "package.json").version,
    identifier: "MIT",
    text: readFileSync(join(tailwind, "LICENSE"), "utf8"),
  });
  const elk = licenses.find(({ name }) => name === "elkjs");
  if (!elk?.text.includes("Eclipse Public License - v 2.0")) {
    throw new Error("The license of elkjs is missing, or is another one than expected");
  }
  if (licenses.find(({ name }) => name === "cytoscape")?.version !== CYTOSCAPE.version) {
    throw new Error("Look into this version of cytoscape for code of others, and change CYTOSCAPE");
  }
  const sections = licenses.map(({ name, version, identifier, text: license }) => {
    if (identifier !== "MIT" && name !== "elkjs") {
      throw new Error(`Nobody has looked at the license of ${name} yet: ${identifier}`);
    }
    const text = name === "cytoscape" ? `${license.trim()}\n\n${CYTOSCAPE.contents}` : license;
    return `${"=".repeat(80)}\n${name} ${version} (${identifier})\n${"=".repeat(80)}\n\n${text.trim()}\n`;
  });
  return `THIRD-PARTY NOTICES

The web UI in lib/web/dist contains the libraries below. Everything else that this program uses is
installed next to it, each package with a license of its own.

elkjs ${elk.version} is distributed here under the Eclipse Public License 2.0, whose text is below.
  - lib/web/dist/assets/elk-worker.min.js is its file lib/elk-worker.min.js, unchanged.
  - lib/web/dist/assets/index.js contains its file lib/elk-api.js, as the bundler has put it in.
Its source code is available under the same license from
  https://github.com/kieler/elkjs/tree/${elk.version}
and that of the Eclipse Layout Kernel, which it is made from, from
  https://github.com/eclipse-elk/elk
The MIT license of ${NAME} does not apply to it. Its contributors give no warranty and take
no liability, as sections 5 and 6 of that license say.

${sections.join("\n")}`;
}
