// publish-release.cjs —— 把 dist 里的包发到 GitHub Release
//
// 用法：node scripts/publish-release.cjs --notes release-notes-v0.1.7.md [--tag v0.1.7] [--dry-run]
//
// 认证顺序：GH_TOKEN / GITHUB_TOKEN 环境变量 → git credential fill（复用本机已登录的凭据）
// 上传资产：dist/app-<id>-<version>.zip 与 dist/app-<id>-<version>.entry.json
// 已存在同名资产时先删后传，保证市场拿到的 sha256 与 entry.json 一致。

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const OWNER = "youyongdemao";
const REPO = "HanaAgent-answer-choice";

function arg(name, fallback) {
  const at = process.argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const next = process.argv[at + 1];
  return next && !next.startsWith("--") ? next : true;
}

function readToken() {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env) return env.trim();
  const out = execFileSync("git", ["credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });
  const line = out.split("\n").find((l) => l.startsWith("password="));
  if (!line) throw new Error("no token: set GH_TOKEN or log in with git credential");
  return line.slice("password=".length).trim();
}

async function api(token, method, url, body, extraHeaders) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "answer-choice-release",
      ...(body && !Buffer.isBuffer(body) ? { "Content-Type": "application/json" } : {}),
      ...extraHeaders,
    },
    body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const version = String(arg("version", manifest.version));
  const tag = String(arg("tag", `v${version}`));
  const notesFile = arg("notes", `release-notes-v${version}.md`);
  const notesPath = path.join(ROOT, typeof notesFile === "string" ? notesFile : "");
  if (!fs.existsSync(notesPath)) throw new Error(`notes not found: ${notesPath}`);
  const notes = fs.readFileSync(notesPath, "utf8").trim();

  const dist = path.join(ROOT, "dist");
  const assets = [
    path.join(dist, `app-${manifest.id}-${version}.zip`),
    path.join(dist, `app-${manifest.id}-${version}.entry.json`),
  ];
  for (const file of assets) {
    if (!fs.existsSync(file)) throw new Error(`missing build output: ${file} (run build-app-package.ps1 first)`);
  }

  console.log(`repo    : ${OWNER}/${REPO}`);
  console.log(`tag     : ${tag}`);
  console.log(`assets  : ${assets.map((f) => path.basename(f)).join(", ")}`);
  if (dryRun) { console.log("dry run, nothing sent"); return; }

  const token = readToken();
  let release;
  try {
    release = await api(token, "GET", `https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${tag}`);
  } catch {
    release = await api(token, "POST", `https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      tag_name: tag,
      name: tag,
      body: notes,
      draft: false,
      prerelease: false,
    });
    console.log(`created release ${release.id}`);
  }
  if (release && release.id) console.log(`release  : ${release.html_url}`);

  // 已存在的同名资产先删掉，避免市场还拿到旧包的哈希
  for (const asset of release.assets || []) {
    if (assets.some((f) => path.basename(f) === asset.name)) {
      await api(token, "DELETE", `https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${asset.id}`);
      console.log(`removed old asset ${asset.name}`);
    }
  }

  for (const file of assets) {
    const name = path.basename(file);
    const bytes = fs.readFileSync(file);
    const type = name.endsWith(".zip") ? "application/zip" : "application/json";
    const uploaded = await api(
      token,
      "POST",
      `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
      bytes,
      { "Content-Type": type },
    );
    console.log(`uploaded ${name} (${uploaded.size} bytes)`);
  }
  console.log("done");
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
