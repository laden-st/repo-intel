// What a repository that is not trusted can put into its `.git`, and that nothing of it has an effect.
import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { findGit } from "../src/git/program.ts";
import { openGitSnapshot } from "../src/git/snapshot.ts";
import { getDiffImpact, openRepoRoot } from "../src/index.ts";
import { createGitRepo, openGitRepo, type GitRepo } from "./git-repo.ts";
import {
  createLinks,
  createRepo,
  createTempDirectory,
  indexRepo,
  openPipe,
  writeRepoFile,
} from "./helpers.ts";

const onWindows = process.platform === "win32";
const FILES = {
  "src/a.ts": "export const a = 1;\n",
  "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
};
const never = new AbortController().signal;

const diff = (t: TestContext, repo: string, base?: string) => {
  const { db, root } = indexRepo(t, repo);
  return getDiffImpact({ db, root, base, signal: never });
};

interface Traps {
  /** The names of the settings whose programs have run since the last call. */
  sprung(): string[];
}

/** Gives a repository every setting that makes git start a program, each with one that leaves a file. */
function setTraps(t: TestContext, repo: GitRepo): Traps {
  const marks = createTempDirectory(t);
  const mark = (name: string): string => `echo x > '${join(marks, name).replaceAll("\\", "/")}'`;
  const settings: [name: string, command: string][] = [
    ["core.fsmonitor", mark("core.fsmonitor")],
    ["core.pager", mark("core.pager")],
    ["pager.diff", mark("pager.diff")],
    ["core.sshCommand", mark("core.sshCommand")],
    ["core.gitProxy", mark("core.gitProxy")],
    ["core.askPass", mark("core.askPass")],
    ["core.editor", mark("core.editor")],
    ["core.alternateRefsCommand", mark("core.alternateRefsCommand")],
    ["credential.helper", `!${mark("credential.helper")}`],
    ["diff.external", mark("diff.external")],
    ["diff.evil.command", mark("diff.evil.command")],
    ["diff.evil.textconv", mark("diff.evil.textconv")],
    ["filter.evil.clean", mark("filter.evil.clean")],
    ["filter.evil.smudge", mark("filter.evil.smudge")],
    ["filter.lfs.process", mark("filter.lfs.process")],
    ["merge.evil.driver", mark("merge.evil.driver")],
    ["gpg.program", mark("gpg.program")],
    ["hook.evil.command", mark("hook.evil.command")],
    ["hook.evil.event", "post-index-change"],
    ["core.hooksPath", join(repo.path, "hooks").replaceAll("\\", "/")],
    ["alias.ls-tree", `!${mark("alias")}`],
    ["alias.rev-parse", `!${mark("alias")}`],
    // An object that is missing is fetched from here, in the middle of any command.
    ["protocol.ext.allow", "always"],
    ["remote.origin.url", `ext::sh -c ${mark("remote.origin.url").replaceAll(" ", "% ")}`],
    ["remote.origin.promisor", "true"],
    ["extensions.partialClone", "origin"],
    ["core.repositoryFormatVersion", "1"],
  ];
  for (const [name, value] of settings) repo.git("config", name, value);
  const hook = `#!/bin/sh\n${mark("hook")}\n`;
  for (const directory of ["hooks", ".git/hooks"]) {
    writeRepoFile(repo.path, `${directory}/post-index-change`, hook);
    chmodSync(join(repo.path, directory, "post-index-change"), 0o755);
  }
  writeRepoFile(repo.path, ".gitattributes", "*.ts diff=evil filter=evil\n");
  writeRepoFile(repo.path, ".git/info/attributes", "*.ts diff=evil filter=evil\nb.ts filter=lfs\n");
  return {
    sprung() {
      const names = readdirSync(marks).toSorted();
      for (const name of names) rmSync(join(marks, name));
      return names;
    },
  };
}

test("no setting of a repository makes git start a program", async (t) => {
  const repo = createGitRepo(t, FILES);
  const traps = setTraps(t, repo);
  const touch = () => {
    // As large as before, so that git has to read it.
    writeRepoFile(repo.path, "src/a.ts", "export const a = 2;\n");
    const now = Date.now() / 1000 + 10;
    utimesSync(join(repo.path, "src/a.ts"), now, now);
  };

  // The ordinary commands show that these are traps indeed.
  touch();
  repo.tryGit("status");
  // Without the traps that end git before it gets to the others.
  repo.tryGit("-c", "core.fsmonitor=false", "diff", "HEAD", "--", "src/a.ts");
  repo.tryGit("-c", "core.fsmonitor=false", "read-tree", "HEAD");
  const sprung = traps.sprung();
  for (const name of ["core.fsmonitor", "diff.evil.command", "filter.evil.clean"]) {
    assert.ok(sprung.includes(name), `${name}, among ${sprung.join(", ")}`);
  }
  assert.ok(sprung.includes("hook") || sprung.includes("hook.evil.command"), sprung.join(", "));

  touch();
  const result = await diff(t, repo.path);
  assert.deepEqual(result.changed.map(({ path }) => path).includes("src/a.ts"), true);
  assert.deepEqual(traps.sprung(), []);

  // The same with an object that is missing, which git would fetch.
  const [, tree = ""] = /^tree (\w+)$/m.exec(repo.git("cat-file", "commit", "HEAD")) ?? [];
  rmSync(join(repo.path, ".git/objects", tree.slice(0, 2), tree.slice(2)), { force: true });
  repo.tryGit("ls-tree", "-r", "HEAD");
  assert.ok(traps.sprung().includes("remote.origin.url"));
  await assert.rejects(diff(t, repo.path), /^Error: git ls-tree failed: /);
  assert.deepEqual(traps.sprung(), []);
});

test("nor does the environment, for example that of a hook", async (t) => {
  const repo = createGitRepo(t, FILES);
  const other = createGitRepo(t, { "other.ts": "export {};\n" });
  const marks = createTempDirectory(t);
  const command = `echo x > '${join(marks, "mark").replaceAll("\\", "/")}'`;
  const environment = {
    GIT_DIR: join(other.path, ".git"),
    GIT_WORK_TREE: other.path,
    GIT_INDEX_FILE: join(other.path, ".git/index"),
    GIT_OBJECT_DIRECTORY: join(other.path, ".git/objects"),
    GIT_COMMON_DIR: join(other.path, ".git"),
    GIT_NAMESPACE: "x",
    GIT_EXTERNAL_DIFF: command,
    GIT_PAGER: command,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: command,
    GIT_CONFIG_PARAMETERS: `'core.fsmonitor=${command.replaceAll("'", "")}'`,
    GIT_CONFIG_GLOBAL: join(marks, "missing"),
    GIT_TRACE: join(marks, "trace").replaceAll("\\", "/"),
  };
  const before = { ...process.env };
  Object.assign(process.env, environment);
  t.after(() => {
    for (const name of Object.keys(environment)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  writeRepoFile(repo.path, "src/a.ts", "export const a = 3;\n");
  const { base, changed } = await diff(t, repo.path);
  assert.equal(base, repo.git("rev-parse", "HEAD"));
  assert.deepEqual(changed, [{ path: "src/a.ts", change: "modified", isKnown: true }]);
  assert.deepEqual(readdirSync(marks), []);
});

test("a git that comes with the repository is not started", async (t) => {
  const repo = createGitRepo(t, FILES);
  const root = openRepoRoot(repo.path);
  const name = onWindows ? "git.exe" : "git";
  const plant = (directory: string): string => {
    writeRepoFile(directory, name, "#!/bin/sh\nexit 1\n");
    chmodSync(join(directory, name), 0o755);
    return directory;
  };
  const inside = plant(join(repo.path, "node_modules/.bin"));
  plant(repo.path);
  const own = plant(createTempDirectory(t));
  const empty = createTempDirectory(t);
  mkdirSync(join(empty, name));
  const linked = join(createTempDirectory(t), "bin");
  symlinkSync(inside, linked, "junction");

  const directory = process.cwd();
  process.chdir(repo.path);
  try {
    const path = [inside, repo.path, "", ".", "node_modules/.bin", empty, linked, `"${own}"`];
    assert.equal(findGit(root, path.join(delimiter)), join(own, name));
    assert.throws(() => findGit(root, path.slice(0, -1).join(delimiter)), /git was not found/);
    // The real one is found from here as well, although Windows would take the other.
    assert.deepEqual((await diff(t, repo.path)).changed, []);
  } finally {
    process.chdir(directory);
  }
});

test("a file .git leads only to a place that leads back", async (t) => {
  const victim = createGitRepo(t, { "secret-name.ts": "export {};\n" });
  const linked = openGitRepo(join(createTempDirectory(t), "linked"));
  victim.git("worktree", "add", "--quiet", linked.path);
  assert.deepEqual((await diff(t, linked.path)).changed, []);

  // Without links, as git writes it. On macOS, the temporary directory is behind one.
  const real = join(realpathSync.native(victim.path), ".git/worktrees/linked");
  const parent = createTempDirectory(t);
  const repo = join(parent, "repo");
  writeRepoFile(repo, "a.ts", "export {};\n");
  writeRepoFile(repo, "own/worktrees/x/gitdir", join(repo, ".git"));
  writeRepoFile(repo, "own/worktrees/x/HEAD", "ref: refs/heads/main\n");
  // It has the right shape, but a link of whoever made both directories is on the way.
  symlinkSync(join(repo, "own"), join(parent, "link"), "junction");
  mkdirSync(join(parent, "plain/worktrees/x"), { recursive: true });
  const CASES: [content: string, message: RegExp][] = [
    ["", /does not name one/],
    ["nonsense", /does not name one/],
    [`gitdir: ${join(victim.path, ".git")}`, /not to one for a linked working tree/],
    [`gitdir: ${real}`, /belongs to another working tree/],
    ["gitdir: own/worktrees/x", /to one of its own/],
    ["gitdir: ../link/worktrees/x", /through a link/],
    ["gitdir: ../plain/worktrees/x", /nothing there leads back/],
    [`gitdir: ../${"x".repeat(70_000)}`, /is too large/],
  ];
  for (const [content, message] of CASES) {
    writeRepoFile(repo, ".git", content);
    // oxlint-disable-next-line no-await-in-loop -- Nothing is started here.
    await assert.rejects(diff(t, repo), (error: Error) => {
      assert.match(error.message, message);
      return !/secret-name/.test(error.message);
    });
  }
});

test("links in the directory of git are refused, and borrowed objects too", async (t) => {
  const source = createGitRepo(t, FILES);
  const elsewhere = createTempDirectory(t);
  const make = (): GitRepo => {
    const repo = openGitRepo(createRepo(t, {}));
    source.git("clone", "--quiet", "--no-hardlinks", source.path, repo.path);
    return repo;
  };
  const moveAway = (repo: GitRepo, path: string): void => {
    const target = join(elsewhere, `${basename(dirname(repo.path))}-${basename(path)}`);
    renameSync(join(repo.path, path), target);
    symlinkSync(target, join(repo.path, path), "junction");
  };
  const refuses = async (change: (repo: GitRepo) => void, message: RegExp): Promise<void> => {
    const repo = make();
    change(repo);
    await assert.rejects(diff(t, repo.path), message);
  };
  await Promise.all([
    refuses((repo) => moveAway(repo, ".git"), /git is not allowed to follow it/),
    refuses((repo) => moveAway(repo, ".git/objects"), /is not allowed to follow/),
    refuses((repo) => moveAway(repo, ".git/objects/pack"), /is not allowed to follow/),
    refuses((repo) => moveAway(repo, ".git/refs"), /is not allowed to follow/),
    refuses((repo) => moveAway(repo, ".git/refs/heads"), /is not allowed to follow/),
    refuses((repo) => {
      symlinkSync(elsewhere, join(repo.path, ".git/objects/aa"), "junction");
    }, /is not allowed to follow/),
    refuses((repo) => {
      const objects = join(source.path, ".git/objects");
      writeRepoFile(repo.path, ".git/objects/info/alternates", `${objects}\n`);
    }, /borrows objects/),
  ]);
});

test("what git reads by name is only names of its own files", async (t) => {
  const make = () => createGitRepo(t, FILES, "--ref-format=reftable");
  const plain = make();
  assert.deepEqual((await diff(t, plain.path)).changed, []);
  for (const name of [
    "../../../../../../../../dev/zero",
    "/dev/zero",
    "C:/x.ref",
    "CON.ref",
    "a/b",
  ]) {
    const repo = make();
    appendFileSync(join(repo.path, ".git/reftable/tables.list"), `${name}\n`);
    // oxlint-disable-next-line no-await-in-loop -- One after the other is fast enough.
    await assert.rejects(diff(t, repo.path), /^Error: The list of reftables names something else/);
  }
});

test("a large configuration does not hold it up", async (t) => {
  const repo = createGitRepo(t, FILES, "--object-format=sha256");
  const config = readFileSync(join(repo.path, ".git/config"), "utf8");
  for (const filler of [
    " ".repeat(1_000_000),
    "\r".repeat(1_000_000),
    "[extensions]".repeat(80_000),
  ]) {
    writeRepoFile(repo.path, ".git/config", `${config}${filler}\n`);
    const startedAt = performance.now();
    // oxlint-disable-next-line no-await-in-loop -- The time counts.
    assert.deepEqual((await diff(t, repo.path)).changed, []);
    assert.ok(performance.now() - startedAt < 5000);
  }
});

test(
  "nothing in the directory of git leads to the network",
  { skip: !onWindows && "Windows only" },
  async (t) => {
    const pipe = openPipe(t);
    const name = basename(pipe.path);
    const expect = async (what: string, change: (repo: GitRepo) => void, message?: RegExp) => {
      const repo = createGitRepo(t, FILES);
      change(repo);
      await pipe.countVisits();
      if (message) await assert.rejects(diff(t, repo.path), message, what);
      else assert.deepEqual((await diff(t, repo.path)).changed, [], what);
      assert.equal(await pipe.countVisits(), 0, what);
      return repo;
    };

    // git itself opens what a configuration includes.
    const included = await expect("include.path", (repo) => {
      appendFileSync(join(repo.path, ".git/config"), `[include]\n\tpath = ${pipe.path}\n`);
    });
    included.tryGit("status");
    assert.notEqual(await pipe.countVisits(), 0, "the pipe sees git");

    for (const setting of ["core.worktree", "core.attributesFile", "core.excludesFile"]) {
      // oxlint-disable-next-line no-await-in-loop -- They share the pipe.
      await expect(setting, (repo) => repo.git("config", setting, pipe.path));
    }
    const pointers: [string, string, RegExp][] = [
      [".git", `gitdir: ${pipe.path}\n`, /not on a drive/],
      [".git", `gitdir: //./pipe/worktrees/${name}\n`, /not on a drive/],
      [".git", `gitdir: \\\\?\\pipe\\worktrees\\${name}\n`, /not on a drive/],
      [".git/objects/info/alternates", `${pipe.path}\n`, /borrows objects/],
      [".git/objects/info/Alternates", `${pipe.path}\n`, /borrows objects/],
      [".git/objects/INFO/alternates", `${pipe.path}\n`, /borrows objects/],
    ];
    for (const [path, content, message] of pointers) {
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await expect(
        `${path}: ${content}`,
        (repo) => {
          const place = path === ".git" ? path : ".git/objects/info";
          rmSync(join(repo.path, place), { recursive: true, force: true });
          writeRepoFile(repo.path, path, content);
        },
        message,
      );
    }
    // Ignored: with a copy of the directory, git has no other to look for.
    await expect("commondir", (repo) => writeRepoFile(repo.path, ".git/commondir", pipe.path));
    for (const path of [
      ".git/HEAD",
      ".git/packed-refs",
      ".git/objects/aa/bb",
      ".git/refs/heads/x",
    ]) {
      const repo = createGitRepo(t, FILES);
      rmSync(join(repo.path, path), { force: true });
      if (!createLinks(repo.path, { [path]: pipe.path })) {
        return t.skip("The rest needs the right to create symbolic links");
      }
      // oxlint-disable-next-line no-await-in-loop -- As above.
      await assert.rejects(diff(t, repo.path), /is not allowed to follow/, path);
      // oxlint-disable-next-line no-await-in-loop -- As above.
      assert.equal(await pipe.countVisits(), 0, path);
    }
  },
);

test("git sees its own directory and the objects, and nothing else", async (t) => {
  const repo = createGitRepo(t, FILES);
  repo.git("config", "evil.setting", "1");
  const snapshot = openGitSnapshot(openRepoRoot(repo.path));
  t.after(() => snapshot.close());
  const { stdout } = await snapshot.run(["config", "--list", "--show-origin"], never);
  const origins = new Set(
    stdout
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("\t")[0]),
  );
  assert.equal(origins.size, 2, [...origins].join("\n"));
  assert.ok(origins.has("command line:"));
  assert.ok(!stdout.includes("evil") && !stdout.includes("user."));
  const names = await snapshot.run(
    ["rev-parse", "--absolute-git-dir", "--is-bare-repository"],
    never,
  );
  const [directory = "", isBare] = names.stdout.toString("utf8").trim().split("\n");
  assert.equal(isBare, "true");
  assert.ok(
    existsSync(join(directory, "config")) && !directory.includes(basename(dirname(repo.path))),
  );
});
