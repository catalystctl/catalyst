#!/usr/bin/env node
/**
 * Every GHSA ignored in pnpm-workspace.yaml `auditConfig.ignoreGhsas` is a
 * temporary blind spot. Each entry must carry an `expires: YYYY-MM-DD` date in
 * the comment block above it; this check fails when an expiry is missing,
 * malformed, or past so an ignore cannot silently outlive its review.
 */
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(resolve(root, "pnpm-workspace.yaml"), "utf8");
const lines = source.split("\n");

const start = lines.findIndex((line) => /^auditConfig:\s*$/.test(line));
if (start === -1) {
  console.log("audit-ignores: no auditConfig block; nothing to check.");
  process.exit(0);
}

const problems = [];
const today = new Date();
today.setHours(0, 0, 0, 0);

let inIgnoreList = false;
let current = null;
const entries = [];

for (let i = start + 1; i < lines.length; i++) {
  const line = lines[i];
  if (/^\S/.test(line)) break;
  if (/^\s{2}ignoreGhsas:\s*$/.test(line)) {
    inIgnoreList = true;
    continue;
  }
  if (inIgnoreList && /^\s{2}\S/.test(line)) {
    inIgnoreList = false;
  }
  if (!inIgnoreList) continue;
  const item = line.match(/^\s{4}-\s*['"]?(GHSA-[A-Za-z0-9-]+)['"]?\s*$/);
  if (item) {
    if (current) entries.push(current);
    let expires = null;
    for (let j = i - 1; j >= Math.max(0, i - 60); j--) {
      const comment = lines[j].match(/^\s*#.*\bexpires:\s*(\d{4}-\d{2}-\d{2})\b/);
      if (comment) {
        expires = comment[1];
        break;
      }
      if (/^\s{4}-\s/.test(lines[j])) break;
      if (/^\S/.test(lines[j]) && !/^auditConfig:/.test(lines[j])) break;
    }
    current = { ghsa: item[1], line: i + 1, expires };
  }
}
if (current) entries.push(current);

for (const entry of entries) {
  if (!entry.expires) {
    problems.push(`${entry.ghsa} (line ${entry.line}) has no "# expires: YYYY-MM-DD" comment`);
    continue;
  }
  const date = new Date(`${entry.expires}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    problems.push(`${entry.ghsa} (line ${entry.line}) has an invalid expiry: ${entry.expires}`);
  } else if (date.getTime() < today.getTime()) {
    problems.push(`${entry.ghsa} (line ${entry.line}) expired on ${entry.expires}; re-review or remove the ignore`);
  }
}

if (problems.length > 0) {
  console.error("audit-ignores: ignored advisories need a valid, unexpired review date:");
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`audit-ignores: ${entries.length} ignored advisor${entries.length === 1 ? "y" : "ies"} carry an unexpired review date.`);
}
