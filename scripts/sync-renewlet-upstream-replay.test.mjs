/**
 * 离线本地 Git 重放 `.github/workflows/sync-renewlet-upstream.yml` 的定制集成测试。
 *
 * 架构位置：由 `pnpm test:scripts` 与 `pnpm check:deploy` 自动执行，并登记在 `.upstream-sync-keep` 中。
 * 约束：完全离线，仅在 `os.tmpdir()` 中用 `git archive` + 本地裸仓库模拟 `origin` 与 `upstream`，
 * 绝不访问网络或向 GitHub 推送。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
const PINNED_SNAPSHOT = "92811d47";
const REVIEW_BRANCH = "upgrade/renewlet-v0.3.40";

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

function extractWorkflowBashScript() {
  const yaml = readFileSync(workflowPath, "utf8");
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

function resolveBaseSnapshotRef() {
  const probe = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${PINNED_SNAPSHOT}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return probe.status === 0 ? PINNED_SNAPSHOT : "HEAD";
}

function extractArchiveTo(ref, destDir) {
  mkdirSync(destDir, { recursive: true });
  const archive = spawnSync("git", ["archive", "--format=tar", ref], {
    cwd: repoRoot,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive ${ref} failed: ${archive.stderr?.toString("utf8")}`);
  }
  const untar = spawnSync("tar", ["-xf", "-", "-C", destDir], {
    input: archive.stdout,
    encoding: "utf8",
  });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed: ${untar.stderr}`);
  }
}

function initRepo(dir, branch) {
  run(dir, "git", ["init", "-b", branch]);
  run(dir, "git", ["config", "user.name", "xufei replay test"]);
  run(dir, "git", ["config", "user.email", "xufei-replay@example.invalid"]);
}

function setupOfflineReplayFixture(tempDir) {
  const snapshotRef = resolveBaseSnapshotRef();
  const originBare = join(tempDir, "origin.git");
  const upstreamDir = join(tempDir, "upstream-renewlet");
  const workDir = join(tempDir, "work-xufei");
  const runnerTemp = join(tempDir, "runner-temp");
  mkdirSync(runnerTemp, { recursive: true });

  // 1. 从 92811d47 快照导出并逆向剥离补丁与自定义文件，构造离线本地 upstream v0.3.40 仓库。
  extractArchiveTo(snapshotRef, upstreamDir);
  initRepo(upstreamDir, "main");
  const patchesDir = join(upstreamDir, "patches");
  const patchFiles = existsSync(patchesDir)
    ? readdirSync(patchesDir).filter((name) => name.endsWith(".patch")).sort().reverse()
    : [];
  for (const patchFile of patchFiles) {
    run(upstreamDir, "git", ["apply", "-R", join("patches", patchFile)]);
  }
  for (const customOnlyPath of [
    ".upstream-sync-keep",
    "patches",
    "docs/CUSTOMIZATION.md",
    "apps/worker/src/custom",
    "apps/web/src/custom",
    "e2e/cloudflare-check/carpool.spec.ts",
    "scripts/sync-renewlet-upstream-replay.test.mjs",
  ]) {
    rmSync(join(upstreamDir, customOnlyPath), { recursive: true, force: true });
  }
  const upstreamWranglerPath = join(upstreamDir, "wrangler.jsonc");
  const upstreamWrangler = readFileSync(upstreamWranglerPath, "utf8")
    .replace('"name": "xufei"', '"name": "renewlet"')
    .replace('"database_id": "85a8640a-f685-4ad1-bcc5-453ee5ea5938"', '"database_id": "00000000-0000-0000-0000-000000000000"');
  writeFileSync(upstreamWranglerPath, upstreamWrangler);
  run(upstreamDir, "git", ["add", "-A"]);
  run(upstreamDir, "git", ["commit", "-m", "chore: offline upstream v0.3.40 fixture"]);
  run(upstreamDir, "git", ["tag", "v0.3.40"]);
  const v0340Sha = run(upstreamDir, "git", ["rev-parse", "v0.3.40^{commit}"]).stdout.trim();

  // 2. 初始化本地裸 origin 与审查分支工作副本，覆盖当前待测的 workflow 与排除清单。
  mkdirSync(originBare, { recursive: true });
  run(originBare, "git", ["init", "--bare", "-b", REVIEW_BRANCH]);
  extractArchiveTo(snapshotRef, workDir);
  copyFileSync(workflowPath, join(workDir, ".github/workflows/sync-renewlet-upstream.yml"));
  copyFileSync(join(repoRoot, ".upstream-sync-keep"), join(workDir, ".upstream-sync-keep"));
  copyFileSync(fileURLToPath(import.meta.url), join(workDir, "scripts/sync-renewlet-upstream-replay.test.mjs"));
  initRepo(workDir, REVIEW_BRANCH);
  run(workDir, "git", ["remote", "add", "origin", originBare]);
  run(workDir, "git", ["add", "-A"]);
  run(workDir, "git", ["commit", "-m", `chore: fixture snapshot ${snapshotRef}`]);
  run(workDir, "git", ["push", "-u", "origin", REVIEW_BRANCH]);

  return { originBare, upstreamDir, workDir, runnerTemp, v0340Sha, snapshotRef };
}

function runWorkflowScript(script, cwd, envOverrides) {
  return spawnSync("bash", ["-c", script], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
}

test("sync-renewlet-upstream.yml passes bash syntax check", () => {
  const script = extractWorkflowBashScript();
  const check = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(check.status, 0, `bash -n failed:\n${check.stderr}`);
});

test("offline replay on 92811d47 proves idempotency, comment preservation, branch/tag guards, SHA & conflict rejection", () => {
  const script = extractWorkflowBashScript();
  const tempDir = mkdtempSync(join(tmpdir(), "xufei-sync-replay-"));
  try {
    const { originBare, upstreamDir, workDir, runnerTemp, v0340Sha, snapshotRef } = setupOfflineReplayFixture(tempDir);
    assert.equal(snapshotRef, PINNED_SNAPSHOT, "expected pinned 92811d47 snapshot to exist in git history");

    const originHead = () => run(originBare, "git", ["rev-parse", `refs/heads/${REVIEW_BRANCH}`]).stdout.trim();
    const initialOriginHead = originHead();
    const initialWrangler = readFileSync(join(workDir, "wrangler.jsonc"), "utf8");

    const baseEnv = {
      RUNNER_TEMP: runnerTemp,
      UPSTREAM_REPO_URL: upstreamDir,
      GITHUB_REF: `refs/heads/${REVIEW_BRANCH}`,
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: REVIEW_BRANCH,
      UPSTREAM_REF: "v0.3.40",
      EXPECTED_SHA: v0340Sha,
    };

    // 1. 重复同步同一 tag (v0.3.40)：零 diff 幂等，wrangler.jsonc 字节级不变（无注释/格式丢失）。
    const idempotentRun = runWorkflowScript(script, workDir, baseEnv);
    assert.equal(idempotentRun.status, 0, `idempotent sync failed:\n${idempotentRun.stdout}\n${idempotentRun.stderr}`);
    assert.match(idempotentRun.stdout, /already applied\. No commit was created\./);
    assert.equal(readFileSync(join(workDir, "wrangler.jsonc"), "utf8"), initialWrangler);
    assert.equal(originHead(), initialOriginHead);

    // 2. 分支与 Tag 保护：main、dev、release/*、Git tag 与非审查分支必须全部拒绝且无推送。
    const blockedRefs = [
      { label: "main", ref: "refs/heads/main", type: "branch", name: "main", pattern: /deployment branch blocked/i },
      { label: "dev", ref: "refs/heads/dev", type: "branch", name: "dev", pattern: /deployment branch blocked/i },
      { label: "release/*", ref: "refs/heads/release/v0.3", type: "branch", name: "release/v0.3", pattern: /deployment branch blocked/i },
      { label: "tag", ref: "refs/tags/v0.3.40", type: "tag", name: "v0.3.40", pattern: /Sync on tag blocked/i },
      { label: "non-review branch", ref: "refs/heads/feat/carpool", type: "branch", name: "feat/carpool", pattern: /Non-review branch blocked/i },
    ];
    for (const blocked of blockedRefs) {
      const res = runWorkflowScript(script, workDir, {
        ...baseEnv,
        GITHUB_REF: blocked.ref,
        GITHUB_REF_TYPE: blocked.type,
        GITHUB_REF_NAME: blocked.name,
      });
      assert.notEqual(res.status, 0, `expected ${blocked.label} to be blocked`);
      assert.match(`${res.stdout}\n${res.stderr}`, blocked.pattern);
      assert.equal(originHead(), initialOriginHead);
    }

    // 3. SHA 不符必须拒绝，且不产生提交或推送。
    const badShaRun = runWorkflowScript(script, workDir, {
      ...baseEnv,
      EXPECTED_SHA: "0".repeat(40),
    });
    assert.notEqual(badShaRun.status, 0, "expected SHA mismatch to fail");
    assert.match(`${badShaRun.stdout}\n${badShaRun.stderr}`, /Upstream SHA mismatch/);
    assert.equal(originHead(), initialOriginHead);

    // 4. 真实上游增量（v0.3.41）：保留 wrangler.jsonc 注释/行内数组/自定义 vars 并引入新上游字段，二次重跑仍幂等。
    const wranglerWithCustomVar = initialWrangler.replace(
      '"RENEWLET_MAINTENANCE_MODE": "false"',
      '"RENEWLET_MAINTENANCE_MODE": "false",\n    "CUSTOM_XUFEI_VAR": "keep-me"',
    );
    writeFileSync(join(workDir, "wrangler.jsonc"), wranglerWithCustomVar);
    run(workDir, "git", ["add", "wrangler.jsonc"]);
    run(workDir, "git", ["commit", "-m", "test: add custom wrangler var"]);
    run(workDir, "git", ["push", "origin", REVIEW_BRANCH]);
    const beforeV0341Head = originHead();

    const upstreamWranglerV0341 = readFileSync(join(upstreamDir, "wrangler.jsonc"), "utf8").replace(
      '"RENEWLET_MAINTENANCE_MODE": "false"',
      '"RENEWLET_MAINTENANCE_MODE": "false",\n    "UPSTREAM_NEW_VAR": "from-v0341"',
    );
    writeFileSync(join(upstreamDir, "wrangler.jsonc"), upstreamWranglerV0341);
    writeFileSync(join(upstreamDir, "upstream-v0341-marker.txt"), "v0.3.41\n");
    run(upstreamDir, "git", ["add", "-A"]);
    run(upstreamDir, "git", ["commit", "-m", "chore: upstream v0.3.41"]);
    run(upstreamDir, "git", ["tag", "v0.3.41"]);
    const v0341Sha = run(upstreamDir, "git", ["rev-parse", "v0.3.41^{commit}"]).stdout.trim();

    const updateRun = runWorkflowScript(script, workDir, {
      ...baseEnv,
      UPSTREAM_REF: "v0.3.41",
      EXPECTED_SHA: v0341Sha,
    });
    assert.equal(updateRun.status, 0, `v0.3.41 update failed:\n${updateRun.stdout}\n${updateRun.stderr}`);
    const afterV0341Head = originHead();
    assert.notEqual(afterV0341Head, beforeV0341Head);
    assert.equal(existsSync(join(workDir, "upstream-v0341-marker.txt")), true);
    assert.equal(existsSync(join(workDir, "apps/worker/src/custom/carpool/store.ts")), true);
    assert.equal(existsSync(join(workDir, "scripts/sync-renewlet-upstream-replay.test.mjs")), true);

    const syncedWrangler = readFileSync(join(workDir, "wrangler.jsonc"), "utf8");
    assert.match(syncedWrangler, /\/\/ Wrangler 4\.150\+/);
    assert.match(syncedWrangler, /"compatibility_flags": \["nodejs_compat"\]/);
    assert.match(syncedWrangler, /"name": "xufei"/);
    assert.match(syncedWrangler, /"main": "apps\/worker\/src\/index\.ts"/);
    assert.match(syncedWrangler, /"database_id": "85a8640a-f685-4ad1-bcc5-453ee5ea5938"/);
    assert.match(syncedWrangler, /"CUSTOM_XUFEI_VAR": "keep-me"/);
    assert.match(syncedWrangler, /"UPSTREAM_NEW_VAR": "from-v0341"/);

    // 再次同步 v0.3.41 必须完全幂等。
    const repeatV0341Run = runWorkflowScript(script, workDir, {
      ...baseEnv,
      UPSTREAM_REF: "v0.3.41",
      EXPECTED_SHA: v0341Sha,
    });
    assert.equal(repeatV0341Run.status, 0, `repeat v0.3.41 failed:\n${repeatV0341Run.stdout}\n${repeatV0341Run.stderr}`);
    assert.match(repeatV0341Run.stdout, /already applied\. No commit was created\./);
    assert.equal(readFileSync(join(workDir, "wrangler.jsonc"), "utf8"), syncedWrangler);
    assert.equal(originHead(), afterV0341Head);

    // 5. 补丁冲突必须报错中止，不提交也不推送。
    const conflictIndexPath = join(upstreamDir, "apps/worker/src/index.ts");
    writeFileSync(conflictIndexPath, "// conflicting rewrite of worker index\nexport default {};\n");
    run(upstreamDir, "git", ["add", "apps/worker/src/index.ts"]);
    run(upstreamDir, "git", ["commit", "-m", "chore: conflicting upstream index"]);
    run(upstreamDir, "git", ["tag", "v0.3.42-conflict"]);
    const conflictSha = run(upstreamDir, "git", ["rev-parse", "v0.3.42-conflict^{commit}"]).stdout.trim();

    const conflictRun = runWorkflowScript(script, workDir, {
      ...baseEnv,
      UPSTREAM_REF: "v0.3.42-conflict",
      EXPECTED_SHA: conflictSha,
    });
    assert.notEqual(conflictRun.status, 0, "expected patch conflict to fail");
    assert.match(`${conflictRun.stdout}\n${conflictRun.stderr}`, /Local patch failed/);
    assert.equal(originHead(), afterV0341Head);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
