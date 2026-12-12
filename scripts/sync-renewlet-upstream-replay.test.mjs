/**
 * 离线本地 Git 重放 `.github/workflows/sync-renewlet-upstream.yml` 的定制集成测试。
 *
 * 架构位置：由 `pnpm test:scripts` 与 `pnpm check:deploy` 自动执行，并登记在 `.upstream-sync-keep` 中。
 * 约束：完全离线，仅基于当前提交 `HEAD` 在 `os.tmpdir()` 中用 `git archive` + 本地裸仓库模拟 `origin` 与 `upstream`，
 * 不依赖任何历史提交、外部标签或生产资源 ID，绝不访问网络或向 GitHub 推送。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = join(repoRoot, ".github/workflows/sync-renewlet-upstream.yml");
const REVIEW_BRANCH = "upgrade/sync-replay-fixture";
const PLACEHOLDER_DATABASE_ID = "00000000-0000-0000-0000-000000000000";
const SYNTHETIC_DATABASE_ID = "11111111-2222-3333-4444-555555555555";

function isolatedEnv(emptyGitConfigPath, overrides = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      key.startsWith("GITHUB_") ||
      key.startsWith("RUNNER_") ||
      key.startsWith("GIT_") ||
      key === "UPSTREAM_REF" ||
      key === "EXPECTED_SHA" ||
      key === "UPSTREAM_REPO_URL"
    ) {
      continue;
    }
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGitConfigPath;
  env.GIT_TERMINAL_PROMPT = "0";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function run(cwd, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(
      [
        `Command failed in ${cwd}: ${command} ${args.join(" ")}`,
        result.stdout?.trim(),
        result.stderr?.trim(),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return result;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseJsonc(source) {
  return JSON.parse(
    source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith("\"") ? match : "",
    ),
  );
}

function extractWranglerResources(source) {
  const config = parseJsonc(source);
  const d1 = config.d1_databases?.find((item) => item?.binding === "DB");
  const r2 = config.r2_buckets?.find((item) => item?.binding === "ASSETS_BUCKET");
  const producer = config.queues?.producers?.find((item) => item?.binding === "MEDIA_ICON_INDEX_REFRESH_QUEUE");
  const consumer = producer?.queue
    ? config.queues?.consumers?.find((item) => item?.queue === producer.queue)
    : undefined;
  assert.ok(d1, "wrangler.jsonc must contain DB binding");
  assert.ok(r2, "wrangler.jsonc must contain ASSETS_BUCKET binding");
  return {
    name: config.name,
    main: config.main,
    databaseName: d1.database_name,
    databaseId: d1.database_id,
    bucketName: r2.bucket_name,
    queueName: producer?.queue,
    dlqName: consumer?.dead_letter_queue,
    vars: config.vars && typeof config.vars === "object" && !Array.isArray(config.vars) ? config.vars : {},
  };
}

function replaceJsonPropertyString(source, key, fromValue, toValue) {
  const pattern = new RegExp(`(${escapeRegExp(JSON.stringify(key))}\\s*:\\s*)${escapeRegExp(JSON.stringify(fromValue))}`, "g");
  const updated = source.replace(pattern, `$1${JSON.stringify(toValue)}`);
  assert.notEqual(updated, source, `expected wrangler.jsonc to contain "${key}": ${JSON.stringify(fromValue)}`);
  return updated;
}

function appendWranglerVar(source, anchorEntry, key, value) {
  if (anchorEntry) {
    const [anchorKey, anchorValue] = anchorEntry;
    const pattern = new RegExp(`(${escapeRegExp(JSON.stringify(anchorKey))}\\s*:\\s*${escapeRegExp(JSON.stringify(anchorValue))})`);
    const updated = source.replace(pattern, `$1,\n    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    assert.notEqual(updated, source, `expected wrangler.jsonc vars to contain ${anchorKey}`);
    return updated;
  }
  const updated = source.replace(/("vars"\s*:\s*\{)/, `$1\n    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  assert.notEqual(updated, source, "expected wrangler.jsonc to contain vars object");
  return updated;
}

function replaceTopLevelObjectProp(source, key, nextValue) {
  const keyMatch = new RegExp(`^([ \\t]*)${escapeRegExp(JSON.stringify(key))}\\s*:\\s*\\{`, "m").exec(source);
  assert.ok(keyMatch, `expected wrangler.jsonc to contain object property "${key}"`);
  const indent = keyMatch[1];
  const openBrace = keyMatch.index + keyMatch[0].length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = openBrace; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.notEqual(end, -1, `unterminated "${key}" object in wrangler.jsonc`);
  const formatted = JSON.stringify(nextValue, null, 2).replace(/\n/g, `\n${indent}`);
  return `${source.slice(0, openBrace)}${formatted}${source.slice(end)}`;
}

function parseKeepList(content) {
  return content
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter(Boolean);
}

function parsePatchTargets(patchContent) {
  const targets = new Set();
  for (const line of patchContent.split(/\r?\n/)) {
    if (line.startsWith("+++ b/") || line.startsWith("--- a/")) {
      const target = line.slice(6).replace(/\t.*$/, "").trim();
      if (target && target !== "/dev/null") targets.add(target);
    }
  }
  return targets;
}

function extractWorkflowBashScript() {
  const yaml = readFileSync(workflowPath, "utf8").replace(/\r\n/g, "\n");
  const marker = "        run: |\n";
  const start = yaml.indexOf(marker);
  assert.notEqual(start, -1, "sync-renewlet-upstream.yml must contain the sync step run block");
  const lines = yaml.slice(start + marker.length).split("\n");
  const body = [];
  for (const line of lines) {
    if (line.length === 0) {
      body.push("");
      continue;
    }
    if (!line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return `${body.join("\n")}\n`;
}

function collectHeadReplayScope() {
  const trackedFiles = run(repoRoot, "git", ["ls-tree", "-r", "--name-only", "HEAD"])
    .stdout.split("\n")
    .filter(Boolean);
  const trackedSet = new Set(trackedFiles);
  const existsInHead = (entry) =>
    trackedSet.has(entry) || trackedFiles.some((file) => file.startsWith(`${entry}/`));

  const keepPaths = existsSync(join(repoRoot, ".upstream-sync-keep"))
    ? parseKeepList(readFileSync(join(repoRoot, ".upstream-sync-keep"), "utf8"))
    : [];
  const patchFiles = trackedFiles
    .filter((file) => /^patches\/[^/]+\.patch$/.test(file))
    .sort();
  assert.ok(patchFiles.length > 0, "expected HEAD to contain at least one patches/*.patch file");

  const patchedTargetSet = new Set();
  for (const patchFile of patchFiles) {
    const patchContent = run(repoRoot, "git", ["show", `HEAD:${patchFile}`]).stdout;
    for (const target of parsePatchTargets(patchContent)) {
      patchedTargetSet.add(target);
    }
  }
  const patchedTargets = [...patchedTargetSet].sort();
  assert.ok(patchedTargets.length > 0, "expected patches/*.patch to target at least one file");

  const candidates = [
    ".github/workflows",
    ".upstream-sync-keep",
    "wrangler.jsonc",
    "patches",
    "package.json",
    ...keepPaths,
    ...patchedTargets,
  ];
  const archivePaths = [...new Set(candidates.filter(existsInHead))];
  return { archivePaths, keepPaths, patchFiles, patchedTargets };
}

function extractArchiveTo(archivePaths, destDir) {
  mkdirSync(destDir, { recursive: true });
  const archive = spawnSync("git", ["archive", "--format=tar", "HEAD", "--", ...archivePaths], {
    cwd: repoRoot,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive HEAD failed: ${archive.stderr?.toString("utf8")}`);
  }
  const untar = spawnSync("tar", ["-xf", "-", "-C", destDir], {
    input: archive.stdout,
    encoding: "utf8",
  });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed: ${untar.stderr}`);
  }
}

function initRepo(dir, branch, env) {
  run(dir, "git", ["init", "-b", branch], { env });
  run(dir, "git", ["config", "user.name", "xufei replay test"], { env });
  run(dir, "git", ["config", "user.email", "xufei-replay@example.invalid"], { env });
}

function buildUpstreamTemplateWrangler(workWranglerSource, resources) {
  let upstreamWrangler = replaceJsonPropertyString(workWranglerSource, "name", resources.name, "renewlet-upstream-fixture");
  upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "main", resources.main, "apps/worker/src/upstream-fixture-entry.ts");
  upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "database_name", resources.databaseName, "renewlet-upstream-db");
  upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "database_id", resources.databaseId, PLACEHOLDER_DATABASE_ID);
  upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "bucket_name", resources.bucketName, "renewlet-upstream-assets");
  if (resources.queueName) {
    upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "queue", resources.queueName, "renewlet-upstream-queue");
  }
  if (resources.dlqName) {
    upstreamWrangler = replaceJsonPropertyString(upstreamWrangler, "dead_letter_queue", resources.dlqName, "renewlet-upstream-dlq");
  }
  return upstreamWrangler;
}

function setupOfflineReplayFixture(tempDir) {
  const { archivePaths, keepPaths, patchFiles, patchedTargets } = collectHeadReplayScope();
  const emptyGitConfigPath = join(tempDir, "empty.gitconfig");
  writeFileSync(emptyGitConfigPath, "");
  const gitEnv = isolatedEnv(emptyGitConfigPath);

  const originBare = join(tempDir, "origin.git");
  const upstreamDir = join(tempDir, "upstream-renewlet");
  const workDir = join(tempDir, "work-xufei");

  // 1. 从当前 HEAD 初始化审查分支工作副本，并覆盖当前工作区待测的 workflow、排除清单与本测试脚本。
  mkdirSync(originBare, { recursive: true });
  run(originBare, "git", ["init", "--bare", "-b", REVIEW_BRANCH], { env: gitEnv });
  extractArchiveTo(archivePaths, workDir);
  copyFileSync(workflowPath, join(workDir, ".github/workflows/sync-renewlet-upstream.yml"));
  copyFileSync(join(repoRoot, ".upstream-sync-keep"), join(workDir, ".upstream-sync-keep"));
  copyFileSync(fileURLToPath(import.meta.url), join(workDir, "scripts/sync-renewlet-upstream-replay.test.mjs"));

  const workWranglerPath = join(workDir, "wrangler.jsonc");
  let initialWrangler = readFileSync(workWranglerPath, "utf8");
  let expectedWrangler = extractWranglerResources(initialWrangler);
  if (!expectedWrangler.databaseId || expectedWrangler.databaseId === PLACEHOLDER_DATABASE_ID) {
    initialWrangler = replaceJsonPropertyString(
      initialWrangler,
      "database_id",
      expectedWrangler.databaseId,
      SYNTHETIC_DATABASE_ID,
    );
    writeFileSync(workWranglerPath, initialWrangler);
    expectedWrangler = extractWranglerResources(initialWrangler);
  }

  initRepo(workDir, REVIEW_BRANCH, gitEnv);
  run(workDir, "git", ["remote", "add", "origin", originBare], { env: gitEnv });
  run(workDir, "git", ["add", "-A"], { env: gitEnv });
  run(workDir, "git", ["commit", "-m", "chore: fixture snapshot from HEAD"], { env: gitEnv });
  run(workDir, "git", ["push", "-u", "origin", REVIEW_BRANCH], { env: gitEnv });

  // 2. 基于当前 HEAD 逆向剥离真实 patches/*.patch 与排除路径，并替换模板资源字段，构造离线本地 upstream 基线。
  extractArchiveTo(archivePaths, upstreamDir);
  initRepo(upstreamDir, "main", gitEnv);
  for (const patchFile of [...patchFiles].reverse()) {
    run(upstreamDir, "git", ["apply", "-R", patchFile], { env: gitEnv });
  }
  for (const customOnlyPath of keepPaths) {
    rmSync(join(upstreamDir, customOnlyPath), { recursive: true, force: true });
  }
  writeFileSync(join(upstreamDir, ".github/workflows/upstream-only.yml"), "name: Upstream Only\n");
  writeFileSync(
    join(upstreamDir, "wrangler.jsonc"),
    buildUpstreamTemplateWrangler(initialWrangler, expectedWrangler),
  );
  run(upstreamDir, "git", ["add", "-A"], { env: gitEnv });
  run(upstreamDir, "git", ["commit", "-m", "chore: offline upstream fixture base"], { env: gitEnv });
  run(upstreamDir, "git", ["tag", "fixture-base"], { env: gitEnv });
  const baseSha = run(upstreamDir, "git", ["rev-parse", "fixture-base^{commit}"], { env: gitEnv }).stdout.trim();

  const keptInWorkDir = keepPaths.filter((entry) => existsSync(join(workDir, entry)));
  return {
    originBare,
    upstreamDir,
    workDir,
    emptyGitConfigPath,
    gitEnv,
    baseSha,
    initialWrangler,
    expectedWrangler,
    keptInWorkDir,
    patchedTargets,
  };
}

function runWorkflowScript(script, cwd, tempDir, emptyGitConfigPath, envOverrides) {
  const runnerTemp = mkdtempSync(join(tempDir, "runner-temp-"));
  return spawnSync("bash", ["-c", script], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: isolatedEnv(emptyGitConfigPath, {
      RUNNER_TEMP: runnerTemp,
      ...envOverrides,
    }),
  });
}

test("sync-renewlet-upstream.yml passes bash syntax check", () => {
  const script = extractWorkflowBashScript();
  const check = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(check.status, 0, `bash -n failed:\n${check.stderr}`);
});

test("offline replay on HEAD proves idempotency, resource backfill, comment preservation, branch/tag guards, SHA & conflict rejection", () => {
  const script = extractWorkflowBashScript();
  const tempDir = mkdtempSync(join(tmpdir(), "xufei-sync-replay-"));
  try {
    const {
      originBare,
      upstreamDir,
      workDir,
      emptyGitConfigPath,
      gitEnv,
      baseSha,
      initialWrangler,
      expectedWrangler,
      keptInWorkDir,
      patchedTargets,
    } = setupOfflineReplayFixture(tempDir);

    const originHead = () =>
      run(originBare, "git", ["rev-parse", `refs/heads/${REVIEW_BRANCH}`], { env: gitEnv }).stdout.trim();
    const initialOriginHead = originHead();

    const baseEnv = {
      UPSTREAM_REPO_URL: upstreamDir,
      GITHUB_REF: `refs/heads/${REVIEW_BRANCH}`,
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: REVIEW_BRANCH,
      UPSTREAM_REF: "fixture-base",
      EXPECTED_SHA: baseSha,
    };
    const runSync = (overrides = {}) =>
      runWorkflowScript(script, workDir, tempDir, emptyGitConfigPath, { ...baseEnv, ...overrides });

    // 1. 重复同步同一基线：全部资源字段由上游模板回填后零 diff 幂等，wrangler.jsonc 字节级不变且不导入上游 workflow。
    const idempotentRun = runSync();
    assert.equal(idempotentRun.status, 0, `idempotent sync failed:\n${idempotentRun.stdout}\n${idempotentRun.stderr}`);
    assert.match(idempotentRun.stdout, /already applied\. No commit was created\./);
    assert.equal(readFileSync(join(workDir, "wrangler.jsonc"), "utf8"), initialWrangler);
    assert.equal(existsSync(join(workDir, ".github/workflows/upstream-only.yml")), false);
    assert.equal(originHead(), initialOriginHead);

    // 2. 分支、PR ref 与 Tag 保护：main、dev、release/*、tag、PR ref 与非审查分支必须全部拒绝且无推送。
    const blockedRefs = [
      { label: "main", ref: "refs/heads/main", type: "branch", name: "main", pattern: /deployment branch blocked/i },
      { label: "dev", ref: "refs/heads/dev", type: "branch", name: "dev", pattern: /deployment branch blocked/i },
      { label: "release/*", ref: "refs/heads/release/fixture", type: "branch", name: "release/fixture", pattern: /deployment branch blocked/i },
      { label: "tag", ref: "refs/tags/fixture-base", type: "tag", name: "fixture-base", pattern: /Sync on tag blocked/i },
      { label: "non-review branch", ref: "refs/heads/feat/carpool", type: "branch", name: "feat/carpool", pattern: /Non-review branch blocked/i },
      { label: "pull request ref", ref: "refs/pull/1/merge", type: "branch", name: "1/merge", pattern: /Non-branch ref blocked/i },
    ];
    for (const blocked of blockedRefs) {
      const res = runSync({
        GITHUB_REF: blocked.ref,
        GITHUB_REF_TYPE: blocked.type,
        GITHUB_REF_NAME: blocked.name,
      });
      assert.notEqual(res.status, 0, `expected ${blocked.label} to be blocked`);
      assert.match(`${res.stdout}\n${res.stderr}`, blocked.pattern);
      assert.equal(originHead(), initialOriginHead);
    }

    // 3. SHA 不符必须拒绝，且不产生提交或推送。
    const badShaRun = runSync({ EXPECTED_SHA: "0".repeat(40) });
    assert.notEqual(badShaRun.status, 0, "expected SHA mismatch to fail");
    assert.match(`${badShaRun.stdout}\n${badShaRun.stderr}`, /Upstream SHA mismatch/);
    assert.equal(originHead(), initialOriginHead);

    // 4. 上游增量（fixture-next）：回填全部 Cloudflare 资源、保留注释/行内数组/自定义 vars 并引入新上游字段，二次重跑仍幂等。
    const varAnchor = Object.entries(expectedWrangler.vars).at(-1);
    const wranglerWithCustomVar = appendWranglerVar(initialWrangler, varAnchor, "CUSTOM_XUFEI_VAR", "keep-me");
    writeFileSync(join(workDir, "wrangler.jsonc"), wranglerWithCustomVar);
    run(workDir, "git", ["add", "wrangler.jsonc"], { env: gitEnv });
    run(workDir, "git", ["commit", "-m", "test: add custom wrangler var"], { env: gitEnv });
    run(workDir, "git", ["push", "origin", REVIEW_BRANCH], { env: gitEnv });
    const beforeNextHead = originHead();

    const upstreamWranglerNext = appendWranglerVar(
      readFileSync(join(upstreamDir, "wrangler.jsonc"), "utf8"),
      varAnchor,
      "UPSTREAM_NEW_VAR",
      "from-fixture-next",
    );
    writeFileSync(join(upstreamDir, "wrangler.jsonc"), upstreamWranglerNext);
    writeFileSync(join(upstreamDir, "upstream-next-marker.txt"), "fixture-next\n");
    run(upstreamDir, "git", ["add", "-A"], { env: gitEnv });
    run(upstreamDir, "git", ["commit", "-m", "chore: upstream fixture-next"], { env: gitEnv });
    run(upstreamDir, "git", ["tag", "fixture-next"], { env: gitEnv });
    const nextSha = run(upstreamDir, "git", ["rev-parse", "fixture-next^{commit}"], { env: gitEnv }).stdout.trim();

    const updateRun = runSync({ UPSTREAM_REF: "fixture-next", EXPECTED_SHA: nextSha });
    assert.equal(updateRun.status, 0, `fixture-next update failed:\n${updateRun.stdout}\n${updateRun.stderr}`);
    const afterNextHead = originHead();
    assert.notEqual(afterNextHead, beforeNextHead);
    assert.equal(existsSync(join(workDir, "upstream-next-marker.txt")), true);
    assert.equal(existsSync(join(workDir, ".github/workflows/upstream-only.yml")), false);
    for (const keptPath of keptInWorkDir) {
      assert.equal(existsSync(join(workDir, keptPath)), true, `expected keep path to remain: ${keptPath}`);
    }

    const syncedWrangler = readFileSync(join(workDir, "wrangler.jsonc"), "utf8");
    const commentLines = upstreamWranglerNext
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("//"));
    assert.ok(commentLines.length > 0, "expected wrangler.jsonc to contain JSONC comments");
    for (const commentLine of commentLines) {
      assert.ok(syncedWrangler.includes(commentLine), `expected JSONC comment preserved: ${commentLine}`);
    }
    const inlineArrayLine = upstreamWranglerNext
      .split("\n")
      .find((line) => /^\s*"[^"]+":\s*\[[^\]]+\],?$/.test(line));
    assert.ok(inlineArrayLine, "expected wrangler.jsonc to contain an inline array");
    assert.ok(syncedWrangler.includes(inlineArrayLine), `expected inline array preserved: ${inlineArrayLine}`);

    const syncedResources = extractWranglerResources(syncedWrangler);
    assert.equal(syncedResources.name, expectedWrangler.name);
    assert.equal(syncedResources.main, expectedWrangler.main);
    assert.equal(syncedResources.databaseName, expectedWrangler.databaseName);
    assert.equal(syncedResources.databaseId, expectedWrangler.databaseId);
    assert.equal(syncedResources.bucketName, expectedWrangler.bucketName);
    if (expectedWrangler.queueName) {
      assert.equal(syncedResources.queueName, expectedWrangler.queueName);
    }
    if (expectedWrangler.dlqName) {
      assert.equal(syncedResources.dlqName, expectedWrangler.dlqName);
    }
    for (const [key, value] of Object.entries(expectedWrangler.vars)) {
      assert.equal(syncedResources.vars[key], value);
    }
    assert.equal(syncedResources.vars.CUSTOM_XUFEI_VAR, "keep-me");
    assert.equal(syncedResources.vars.UPSTREAM_NEW_VAR, "from-fixture-next");

    // 再次同步 fixture-next 必须完全幂等；同时验证省略 GITHUB_REF_NAME 时不继承外部 CI 的 GITHUB_* 环境。
    const repeatNextRun = runSync({
      GITHUB_REF_NAME: undefined,
      UPSTREAM_REF: "fixture-next",
      EXPECTED_SHA: nextSha,
    });
    assert.equal(repeatNextRun.status, 0, `repeat fixture-next failed:\n${repeatNextRun.stdout}\n${repeatNextRun.stderr}`);
    assert.match(repeatNextRun.stdout, /already applied\. No commit was created\./);
    assert.equal(readFileSync(join(workDir, "wrangler.jsonc"), "utf8"), syncedWrangler);
    assert.equal(originHead(), afterNextHead);

    // 5. 补丁冲突必须报错中止，不提交也不推送。
    const conflictTarget = patchedTargets.find((target) => existsSync(join(upstreamDir, target)));
    assert.ok(conflictTarget, "expected at least one existing upstream target file for conflict test");
    writeFileSync(join(upstreamDir, conflictTarget), "// conflicting rewrite of patched upstream file\nexport default {};\n");
    run(upstreamDir, "git", ["add", conflictTarget], { env: gitEnv });
    run(upstreamDir, "git", ["commit", "-m", "chore: conflicting upstream target"], { env: gitEnv });
    run(upstreamDir, "git", ["tag", "fixture-conflict"], { env: gitEnv });
    const conflictSha = run(upstreamDir, "git", ["rev-parse", "fixture-conflict^{commit}"], { env: gitEnv }).stdout.trim();

    const conflictRun = runSync({ UPSTREAM_REF: "fixture-conflict", EXPECTED_SHA: conflictSha });
    assert.notEqual(conflictRun.status, 0, "expected patch conflict to fail");
    assert.match(`${conflictRun.stdout}\n${conflictRun.stderr}`, /Local patch failed/);
    assert.equal(originHead(), afterNextHead);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("offline replay enforces MEDIA_ICON_INDEX_REFRESH_QUEUE protection without touching other queues", () => {
  const script = extractWorkflowBashScript();
  const tempDir = mkdtempSync(join(tmpdir(), "xufei-sync-queue-guard-"));
  try {
    const {
      originBare,
      upstreamDir,
      workDir,
      emptyGitConfigPath,
      gitEnv,
      expectedWrangler,
    } = setupOfflineReplayFixture(tempDir);

    assert.ok(expectedWrangler.queueName, "fixture wrangler.jsonc must define MEDIA_ICON_INDEX_REFRESH_QUEUE queue");
    assert.ok(expectedWrangler.dlqName, "fixture wrangler.jsonc must define MEDIA_ICON_INDEX_REFRESH_QUEUE dead_letter_queue");

    const baseUpstreamWrangler = readFileSync(join(upstreamDir, "wrangler.jsonc"), "utf8");
    const originHead = () =>
      run(originBare, "git", ["rev-parse", `refs/heads/${REVIEW_BRANCH}`], { env: gitEnv }).stdout.trim();
    const localHead = () => run(workDir, "git", ["rev-parse", "HEAD"], { env: gitEnv }).stdout.trim();
    const resetWorkDir = () => {
      run(workDir, "git", ["reset", "--hard", `origin/${REVIEW_BRANCH}`], { env: gitEnv });
      run(workDir, "git", ["clean", "-fd"], { env: gitEnv });
    };
    const commitUpstreamQueues = (tagName, queuesConfig) => {
      writeFileSync(
        join(upstreamDir, "wrangler.jsonc"),
        replaceTopLevelObjectProp(baseUpstreamWrangler, "queues", queuesConfig),
      );
      run(upstreamDir, "git", ["add", "wrangler.jsonc"], { env: gitEnv });
      run(upstreamDir, "git", ["commit", "-m", `chore: upstream ${tagName}`], { env: gitEnv });
      run(upstreamDir, "git", ["tag", tagName], { env: gitEnv });
      return run(upstreamDir, "git", ["rev-parse", `${tagName}^{commit}`], { env: gitEnv }).stdout.trim();
    };
    const runSync = (tagName, sha) =>
      runWorkflowScript(script, workDir, tempDir, emptyGitConfigPath, {
        UPSTREAM_REPO_URL: upstreamDir,
        GITHUB_REF: `refs/heads/${REVIEW_BRANCH}`,
        GITHUB_REF_TYPE: "branch",
        GITHUB_REF_NAME: REVIEW_BRANCH,
        UPSTREAM_REF: tagName,
        EXPECTED_SHA: sha,
      });

    const failureCases = [
      {
        tag: "fixture-queue-producer-deleted",
        pattern: /MEDIA_ICON_INDEX_REFRESH_QUEUE producer/,
        queues: {
          producers: [{ binding: "OTHER_QUEUE", queue: "other-queue" }],
          consumers: [{ queue: "other-queue", dead_letter_queue: "other-queue-dlq", max_concurrency: 1 }],
        },
      },
      {
        tag: "fixture-queue-producer-renamed",
        pattern: /MEDIA_ICON_INDEX_REFRESH_QUEUE producer/,
        queues: {
          producers: [{ binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE_V2", queue: "renewlet-upstream-queue" }],
          consumers: [{ queue: "renewlet-upstream-queue", dead_letter_queue: "renewlet-upstream-dlq", max_concurrency: 1 }],
        },
      },
      {
        tag: "fixture-queue-consumer-deleted",
        pattern: /consumer matching MEDIA_ICON_INDEX_REFRESH_QUEUE/,
        queues: {
          producers: [
            { binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE", queue: "renewlet-upstream-queue" },
            { binding: "OTHER_QUEUE", queue: "other-queue" },
          ],
          consumers: [{ queue: "other-queue", dead_letter_queue: "other-queue-dlq", max_concurrency: 1 }],
        },
      },
      {
        tag: "fixture-queue-consumer-renamed",
        pattern: /consumer matching MEDIA_ICON_INDEX_REFRESH_QUEUE/,
        queues: {
          producers: [{ binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE", queue: "renewlet-upstream-queue" }],
          consumers: [{ queue: "renewlet-upstream-queue-v2", dead_letter_queue: "renewlet-upstream-dlq", max_concurrency: 1 }],
        },
      },
      {
        tag: "fixture-queue-consumer-renamed-with-unrelated-name-collision",
        pattern: /unrelated to MEDIA_ICON_INDEX_REFRESH_QUEUE/,
        queues: {
          producers: [
            { binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE", queue: "renewlet-upstream-queue" },
            { binding: "OTHER_QUEUE", queue: "other-queue" },
          ],
          consumers: [
            { queue: "renewlet-upstream-queue-v2", dead_letter_queue: "renewlet-upstream-dlq", max_concurrency: 1 },
            { queue: expectedWrangler.queueName, dead_letter_queue: "unrelated-dlq", max_concurrency: 1 },
          ],
        },
      },
      {
        tag: "fixture-queue-dlq-removed",
        pattern: /dead_letter_queue/,
        queues: {
          producers: [{ binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE", queue: "renewlet-upstream-queue" }],
          consumers: [{ queue: "renewlet-upstream-queue", max_batch_size: 1, max_concurrency: 1 }],
        },
      },
    ];

    const initialLocalHead = localHead();
    const initialOriginHead = originHead();
    for (const failureCase of failureCases) {
      const sha = commitUpstreamQueues(failureCase.tag, failureCase.queues);
      const res = runSync(failureCase.tag, sha);
      assert.notEqual(res.status, 0, `expected ${failureCase.tag} to fail before commit/push`);
      assert.match(`${res.stdout}\n${res.stderr}`, failureCase.pattern);
      assert.equal(localHead(), initialLocalHead, `${failureCase.tag} must not create a commit`);
      assert.equal(originHead(), initialOriginHead, `${failureCase.tag} must not push to origin`);
      resetWorkDir();
    }

    // 正常多队列上游模板重命名：仅回填 MEDIA_ICON_INDEX_REFRESH_QUEUE 及其 consumer/DLQ，不误改其他队列，且重跑幂等。
    const multiQueueSha = commitUpstreamQueues("fixture-multi-queue-ok", {
      producers: [
        { binding: "OTHER_AUX_QUEUE", queue: "other-aux-queue" },
        { binding: "MEDIA_ICON_INDEX_REFRESH_QUEUE", queue: "renewlet-upstream-queue-v2" },
      ],
      consumers: [
        { queue: "other-aux-queue", dead_letter_queue: "other-aux-dlq", max_batch_size: 2, max_concurrency: 1 },
        {
          queue: "renewlet-upstream-queue-v2",
          dead_letter_queue: "renewlet-upstream-dlq-v2",
          max_batch_size: 1,
          max_retries: 5,
          max_concurrency: 1,
        },
      ],
    });
    const okRun = runSync("fixture-multi-queue-ok", multiQueueSha);
    assert.equal(okRun.status, 0, `multi-queue sync failed:\n${okRun.stdout}\n${okRun.stderr}`);
    const afterMultiOriginHead = originHead();
    assert.notEqual(afterMultiOriginHead, initialOriginHead);
    assert.equal(localHead(), afterMultiOriginHead);

    const syncedText = readFileSync(join(workDir, "wrangler.jsonc"), "utf8");
    const syncedConfig = parseJsonc(syncedText);
    const mediaProducer = syncedConfig.queues.producers.find((item) => item.binding === "MEDIA_ICON_INDEX_REFRESH_QUEUE");
    const otherProducer = syncedConfig.queues.producers.find((item) => item.binding === "OTHER_AUX_QUEUE");
    const mediaConsumer = syncedConfig.queues.consumers.find((item) => item.queue === expectedWrangler.queueName);
    const otherConsumer = syncedConfig.queues.consumers.find((item) => item.queue === "other-aux-queue");
    assert.equal(mediaProducer?.queue, expectedWrangler.queueName);
    assert.equal(mediaConsumer?.dead_letter_queue, expectedWrangler.dlqName);
    assert.equal(otherProducer?.queue, "other-aux-queue");
    assert.equal(otherConsumer?.dead_letter_queue, "other-aux-dlq");

    const repeatMultiRun = runSync("fixture-multi-queue-ok", multiQueueSha);
    assert.equal(repeatMultiRun.status, 0, `repeat multi-queue sync failed:\n${repeatMultiRun.stdout}\n${repeatMultiRun.stderr}`);
    assert.match(repeatMultiRun.stdout, /already applied\. No commit was created\./);
    assert.equal(readFileSync(join(workDir, "wrangler.jsonc"), "utf8"), syncedText);
    assert.equal(originHead(), afterMultiOriginHead);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("offline replay rejects empty local DB.database_name and ASSETS_BUCKET.bucket_name", () => {
  const script = extractWorkflowBashScript();
  const tempDir = mkdtempSync(join(tmpdir(), "xufei-sync-local-binding-guard-"));
  try {
    const {
      originBare,
      upstreamDir,
      workDir,
      emptyGitConfigPath,
      gitEnv,
      baseSha,
      initialWrangler,
      expectedWrangler,
    } = setupOfflineReplayFixture(tempDir);

    const originHead = () =>
      run(originBare, "git", ["rev-parse", `refs/heads/${REVIEW_BRANCH}`], { env: gitEnv }).stdout.trim();
    const localHead = () => run(workDir, "git", ["rev-parse", "HEAD"], { env: gitEnv }).stdout.trim();
    const runSync = () =>
      runWorkflowScript(script, workDir, tempDir, emptyGitConfigPath, {
        UPSTREAM_REPO_URL: upstreamDir,
        GITHUB_REF: `refs/heads/${REVIEW_BRANCH}`,
        GITHUB_REF_TYPE: "branch",
        GITHUB_REF_NAME: REVIEW_BRANCH,
        UPSTREAM_REF: "fixture-base",
        EXPECTED_SHA: baseSha,
      });

    const invalidCases = [
      {
        label: "empty DB.database_name",
        wrangler: replaceJsonPropertyString(initialWrangler, "database_name", expectedWrangler.databaseName, "   "),
        pattern: /DB database_name must be a non-empty string/,
      },
      {
        label: "empty ASSETS_BUCKET.bucket_name",
        wrangler: replaceJsonPropertyString(initialWrangler, "bucket_name", expectedWrangler.bucketName, ""),
        pattern: /ASSETS_BUCKET bucket_name must be a non-empty string/,
      },
    ];

    for (const invalidCase of invalidCases) {
      writeFileSync(join(workDir, "wrangler.jsonc"), invalidCase.wrangler);
      run(workDir, "git", ["add", "wrangler.jsonc"], { env: gitEnv });
      run(workDir, "git", ["commit", "-m", `test: ${invalidCase.label}`], { env: gitEnv });
      run(workDir, "git", ["push", "origin", REVIEW_BRANCH], { env: gitEnv });
      const beforeLocalHead = localHead();
      const beforeOriginHead = originHead();

      const res = runSync();
      assert.notEqual(res.status, 0, `expected ${invalidCase.label} to fail`);
      assert.match(`${res.stdout}\n${res.stderr}`, invalidCase.pattern);
      assert.equal(localHead(), beforeLocalHead, `${invalidCase.label} must not create a commit`);
      assert.equal(originHead(), beforeOriginHead, `${invalidCase.label} must not push to origin`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
