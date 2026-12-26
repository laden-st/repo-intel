import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { detectLanguage, inspectContent, isDeniedName, MAX_FILE_BYTES } from "../src/fs/policy.ts";
import { recordUnparsable, RepoPathSchema } from "../src/index.ts";
import { createRepo, indexRepo, writeRepoFile } from "./helpers.ts";

const KEY_LINE = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const skipReason = (source: string) => inspectContent(Buffer.from(source)).skipReason;

test("finds private keys in every armor, written as source code", () => {
  const encrypted = ["Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,0123456789ABCDEF", ""];
  const armors: Record<string, string[]> = {
    "PKCS #8": ["-----BEGIN PRIVATE KEY-----", KEY_LINE],
    "encrypted PKCS #8": ["-----BEGIN ENCRYPTED PRIVATE KEY-----", KEY_LINE],
    OpenSSH: ["-----BEGIN OPENSSH PRIVATE KEY-----", KEY_LINE],
    "encrypted PEM": ["-----BEGIN RSA PRIVATE KEY-----", ...encrypted, KEY_LINE],
    PGP: ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "Version: GnuPG v2", "", KEY_LINE],
    "PGP without headers": ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "", KEY_LINE],
  };
  for (const [name, lines] of Object.entries(armors)) {
    assert.equal(skipReason(`const k = \`${lines.join("\n")}\`;`), "private-key", `${name}: raw`);
    assert.equal(
      skipReason(`const k = \`${lines.join("\r\n")}\`;`),
      "private-key",
      `${name}: CRLF`,
    );
    assert.equal(
      skipReason(`const k = "${lines.join("\\n")}";`),
      "private-key",
      `${name}: escaped`,
    );
    const concatenated = lines.map((line) => `"${line}\\n"`).join(" +\n  ");
    assert.equal(skipReason(`const k = ${concatenated};`), "private-key", `${name}: concatenated`);
  }
});

test("does not mistake code about keys for a key", () => {
  for (const source of [
    'export const HEADER = "-----BEGIN RSA PRIVATE KEY-----";\n',
    'const HEADERS = ["-----BEGIN PRIVATE KEY-----", "-----BEGIN PGP PRIVATE KEY BLOCK-----"];\n',
    'const pem = "-----BEGIN RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\n" + body;\n',
    `const cert = "-----BEGIN CERTIFICATE-----\\n${KEY_LINE}";\n`,
    `const pub = "-----BEGIN PGP PUBLIC KEY BLOCK-----\\n\\n${KEY_LINE}";\n`,
  ]) {
    assert.equal(skipReason(source), undefined, source);
  }
});

const HEADER = "-----BEGIN PRIVATE KEY-----";
const KEY = "A".repeat(32);
const ARMOR_NAMES = "Proc-Type,DEK-Info,Version,Comment,Hash,Charset,MessageID".split(",");

test("finds a key wherever it can start", () => {
  const found = [
    // A plus is string syntax and key material as well.
    `${HEADER} +${KEY.slice(1)}`,
    `${HEADER} ${"+".repeat(32)}`,
    `${HEADER} "++++${KEY.slice(4)}`,
    // Headers inside each other.
    `-----BEGIN ${HEADER} ${KEY}`,
    `${HEADER}${HEADER.slice(5)}${KEY}`,
    `${HEADER} Hash: ${HEADER}"${KEY}`,
    `${HEADER} Hash: ${HEADER} x"${KEY}`,
    `${HEADER} Hash: ${KEY}"${KEY}`,
    ...["", "RSA ", "PGP ", "A1 B2 "].flatMap((type) => [
      `-----BEGIN ${type}PRIVATE KEY-----\n${KEY}`,
      `-----BEGIN ${type}PRIVATE KEY BLOCK-----\n${KEY}`,
    ]),
    ...["", "\\n", "\\r", "\n", "\r", "\t", "\u00a0", "'", '"', "`", ","].map(
      (separator) => `${HEADER}${separator}${KEY}`,
    ),
    ...["\\n", "\\r", "\n", "\r", "'", '"', "`"].map((end) => `${HEADER}\nHash: é😀${end}${KEY}`),
    ...ARMOR_NAMES.flatMap((name) => [
      `${HEADER}\n${name}: \n${KEY}`,
      `${HEADER}\n${name}: ${".".repeat(200)}\n${KEY}`,
    ]),
  ];
  for (const source of found) assert.equal(skipReason(source), "private-key", source);
});

test("a key header without a key right after it does not count", () => {
  const notFound = [
    HEADER,
    `${HEADER} ${KEY.slice(1)}`,
    `${HEADER} "++++${KEY.slice(5)}`,
    `-----BEGIN ${HEADER} ${KEY.slice(1)}`,
    // The value of an armor header is not a key, and it needs an end.
    `${HEADER} Hash: ${KEY}"`,
    `${HEADER} Hash: ${KEY}`,
    `${HEADER} Hash: `,
    `${HEADER} Other: ${HEADER} x"${KEY}`,
    ...["\\t", "\\\\n", "\\", "\u200b", ";", ".", "-", "é", "😀"].map(
      (separator) => `${HEADER}${separator}${KEY}`,
    ),
    ...["", ",", "\t", "\u2028"].map((end) => `${HEADER}\nHash: x${end}${KEY}`),
    ...ARMOR_NAMES.map((name) => `${HEADER}\n${name}: ${".".repeat(201)}\n${KEY}`),
    ...["rsa ", " ", "RSA  ", "RSA-", "É "].map(
      (type) => `-----BEGIN ${type}PRIVATE KEY-----\n${KEY}`,
    ),
  ];
  for (const source of notFound) assert.equal(skipReason(source), undefined, source);
});

/** A text of about this size in which every key header leads to all the text after it. */
function chainKeyHeaders(line: string, size: number): string {
  return HEADER + line.repeat(Math.floor((size - HEADER.length) / line.length));
}

/** The small size first: if the time grows with the square again, a test fails after seconds. */
const CHAIN_SIZES = [200_000, MAX_FILE_BYTES];

test("key headers inside each other do not multiply the work", () => {
  for (const line of [`\nHash: ${HEADER}`, `Hash: ${HEADER}"\n`]) {
    for (const size of CHAIN_SIZES) {
      const content = Buffer.from(chainKeyHeaders(line, size));
      const startedAt = performance.now();
      assert.equal(inspectContent(content).skipReason, undefined);
      assert.ok(performance.now() - startedAt < 1000, `${size} bytes`);
    }
  }
});

test("a file full of key headers does not hold up the process that records it", (t) => {
  const { db, root, indexer } = indexRepo(t, createRepo(t, {}));
  for (const size of CHAIN_SIZES) {
    const source = chainKeyHeaders(`\nHash: ${HEADER}`, size);
    writeRepoFile(root.path, "a.ts", source);
    const contentHash = createHash("sha256").update(source).digest("hex");
    const file = { path: "a.ts", contentHash, parseError: "crashed" };
    const startedAt = performance.now();
    assert.equal(recordUnparsable({ db, root, indexer }, file), true);
    // Nearly all of it goes into the full-text index.
    assert.ok(performance.now() - startedAt < 3000, `${size} bytes`);
  }
});

test("the search for keys stays fast on hostile input", () => {
  const header = "-----BEGIN RSA PRIVATE KEY-----";
  for (const line of [
    `${header}Comment: `,
    `${header}${"Comment: ' ".repeat(20)}`,
    `${header} , `,
  ]) {
    const source = `${line.repeat(Math.ceil(1_000_000 / line.length))}\n`;
    const startedAt = performance.now();
    inspectContent(Buffer.from(source));
    assert.ok(performance.now() - startedAt < 1000, line.slice(0, 60));
  }
});

test("Windows ignores trailing dots and spaces, and so do denied names there", () => {
  for (const name of ["dist.", ".git.", ".npmrc.", "node_modules. .", "server.pem ", ".ENV."]) {
    // `.env*` is a prefix: it is denied on every system.
    const expected = process.platform === "win32" || name === ".ENV.";
    assert.equal(isDeniedName(name), expected, name);
  }
  for (const name of ["distance", "dist.ts", "...", " ", "git", "keys.ts"]) {
    assert.equal(isDeniedName(name), false, name);
  }
  isDeniedName(`${".".repeat(1_000_000)}x`);
});

test("declaration files have no language", () => {
  for (const name of ["a.d.ts", "a.d.mts", "a.d.cts", "A.D.TS"]) {
    assert.equal(detectLanguage(name), undefined, name);
  }
  assert.equal(detectLanguage("d.ts"), "typescript");
  assert.equal(detectLanguage("a.d.tsx"), "tsx");
  assert.equal(detectLanguage("Button.TSX"), "tsx");
});

test("a stored path has no way out of the repository", () => {
  for (const path of ["src/a.ts", "src/Path Utils.ts", "..a/b"]) RepoPathSchema.parse(path);
  for (const path of ["", "/a", "a//b", "../a", "a/..", "a\\b", "C:/a", "a\0.ts"]) {
    assert.equal(RepoPathSchema.safeParse(path).success, false, JSON.stringify(path));
  }
});
