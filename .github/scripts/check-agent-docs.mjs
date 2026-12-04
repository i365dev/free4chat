#!/usr/bin/env node
// Mechanical guard for agent-facing documentation. No dependencies.
//
//   1. Byte-size budgets: AGENTS.md is loaded into every agent context and
//      each skill's SKILL.md is loaded whenever the skill triggers, so growth
//      must be a deliberate, reviewed decision rather than silent drift.
//   2. Relative Markdown links and #anchor fragments must resolve, across
//      the root guidance docs, skills, .github/*.md, the agent bootstrap
//      contract, and docs/**.
//
// Site-absolute links (/agent.md, /apps) are website routes, not repo paths;
// app/src/__tests__/docs covers those for docs/en.
//
// Usage: node .github/scripts/check-agent-docs.mjs [--root <dir>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AGENTS_BUDGET = 15_000;
const SKILL_BUDGET = 15_000;

const LINK_ROOTS = [
  "AGENTS.md",
  "DEVELOPMENT.md",
  ".agent/skills",
  ".github",
  "app/public/agent.md",
  "docs",
];

function listMarkdown(root, entry) {
  const abs = path.join(root, entry);
  if (!fs.existsSync(abs)) return [];
  if (fs.statSync(abs).isFile()) return abs.endsWith(".md") ? [entry] : [];
  const out = [];
  for (const name of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.posix.join(entry, name.name);
    if (name.isDirectory()) {
      // Only .github/*.md is in scope, not workflow or script directories.
      if (entry === ".github") continue;
      out.push(...listMarkdown(root, rel));
    } else if (name.name.endsWith(".md")) {
      out.push(rel);
    }
  }
  return out;
}

const stripCode = (text) =>
  text.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[`~]*[ \t]*$/gm, "");

// GitHub-compatible heading slug (lowercase, drop punctuation, spaces → "-").
function slugify(heading) {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function anchorsOf(text) {
  const seen = new Map();
  const anchors = new Set();
  for (const m of stripCode(text).matchAll(/^ {0,3}#{1,6}[ \t]+(.+?)[ \t#]*$/gm)) {
    const base = slugify(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    anchors.add(n === 0 ? base : `${base}-${n}`);
  }
  return anchors;
}

export function checkDocs(root) {
  const errors = [];

  const budgeted = [["AGENTS.md", AGENTS_BUDGET]];
  const skillsDir = path.join(root, ".agent/skills");
  if (fs.existsSync(skillsDir)) {
    for (const d of fs.readdirSync(skillsDir)) budgeted.push([`.agent/skills/${d}/SKILL.md`, SKILL_BUDGET]);
  }
  for (const [rel, bytes] of budgeted) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) continue;
    const size = fs.statSync(abs).size;
    if (size > bytes) {
      errors.push(`${rel}: ${size} B exceeds the ${bytes} B budget; prune or move detail to a canonical source`);
    }
  }

  const anchorCache = new Map();
  const anchorsFor = (abs) => {
    if (!anchorCache.has(abs)) anchorCache.set(abs, anchorsOf(fs.readFileSync(abs, "utf8")));
    return anchorCache.get(abs);
  };

  const files = [...new Set(LINK_ROOTS.flatMap((e) => listMarkdown(root, e)))];
  for (const rel of files) {
    const text = stripCode(fs.readFileSync(path.join(root, rel), "utf8")).replace(/`[^`\n]*`/g, "");
    for (const m of text.matchAll(/(?<!!)\[[^\]]*\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("/")) continue;
      const [rawPath, rawFragment] = target.split("#");
      const linkPath = decodeURIComponent(rawPath.split("?")[0]);
      let abs = linkPath ? path.resolve(root, path.dirname(rel), linkPath) : path.join(root, rel);
      // The docs site links pages by extensionless route (../concepts/room).
      if (rel.startsWith("docs/en/") && !fs.existsSync(abs) && !path.extname(abs)) {
        abs = [`${abs}.md`, path.join(abs, "index.md")].find((p) => fs.existsSync(p)) ?? abs;
      }
      if (!abs.startsWith(path.resolve(root) + path.sep) && abs !== path.resolve(root)) {
        errors.push(`${rel}: link "${target}" escapes the repository`);
        continue;
      }
      if (!fs.existsSync(abs)) {
        errors.push(`${rel}: broken link "${target}" (no such file)`);
        continue;
      }
      if (rawFragment && abs.endsWith(".md") && fs.statSync(abs).isFile()) {
        const fragment = decodeURIComponent(rawFragment).toLowerCase();
        if (!anchorsFor(abs).has(fragment)) {
          errors.push(`${rel}: broken anchor "${target}" (no heading "#${fragment}")`);
        }
      }
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--root");
  const root = i > 0 ? path.resolve(process.argv[i + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const errors = checkDocs(root);
  if (errors.length) {
    console.error(`doc guard: ${errors.length} problem(s)`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log("doc guard: OK");
}
