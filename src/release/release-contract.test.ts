import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { releaseIdentity } from "../lib/release-identity";
import { withEnv } from "../test-utils/env";

const repositoryRoot = new URL("../../", import.meta.url);

test("release identity has explicit safe development fallbacks", async () => {
  await withEnv({ APP_RELEASE_VERSION: undefined, APP_RELEASE_COMMIT: undefined }, () => {
    assert.deepEqual(releaseIdentity(), { version: "development", commit: "unknown" });
  });
});

test("Docker runtime carries the same version and commit in env and OCI labels", () => {
  const dockerfile = source("Dockerfile");

  assert.match(dockerfile, /ARG APP_RELEASE_VERSION=development/);
  assert.match(dockerfile, /ARG APP_RELEASE_COMMIT=unknown/);
  assert.match(dockerfile, /org\.opencontainers\.image\.version="\$\{APP_RELEASE_VERSION\}"/);
  assert.match(dockerfile, /org\.opencontainers\.image\.revision="\$\{APP_RELEASE_COMMIT\}"/);
  assert.match(dockerfile, /ENV APP_RELEASE_VERSION="\$\{APP_RELEASE_VERSION\}"/);
  assert.match(dockerfile, /ENV APP_RELEASE_COMMIT="\$\{APP_RELEASE_COMMIT\}"/);
});

test("Docker dependency builds include local packages and cannot download an unpinned Prisma CLI", () => {
  const dockerfile = source("Dockerfile");
  const vendorCopyIndex = dockerfile.indexOf("COPY vendor ./vendor");
  const installIndex = dockerfile.indexOf("RUN npm ci --no-audit --no-fund");

  assert.ok(vendorCopyIndex >= 0 && vendorCopyIndex < installIndex);
  assert.match(dockerfile, /\.\/node_modules\/\.bin\/prisma generate && npm run build/);
  assert.doesNotMatch(dockerfile, /RUN npx prisma generate/);
});

/** @spec spec://common/INFRA-006-continuous-deployment#runtime */
test("setup is built from source and pinned dependencies before web compilation", () => {
  const dockerfile = source("Dockerfile");
  const workflow = source(".github/workflows/deploy-production.yml");
  const stages = [...dockerfile.matchAll(/^FROM (.+) AS ([a-z-]+)$/gm)];
  const setup = stages.find(stage => stage[2] === "setup");
  const builder = stages.find(stage => stage[2] === "builder");

  assert.equal(setup?.[1], "app-source");
  assert.equal(builder?.[1], "app-source");
  assert.match(dockerfile, /^FROM deps AS app-source$/m);
  assert.match(dockerfile, /FROM app-source AS setup\nRUN \.\/node_modules\/\.bin\/prisma generate/);
  assert.match(workflow, /test ! -e \/app\/\.next/);
  assert.match(workflow, /npm run prisma:migrate:deploy -- --help/);
});

/** @spec spec://common/INFRA-006-continuous-deployment#contracts */
test("GitHub source archives include history files and release exports omit them", () => {
  const attributes = source(".gitattributes");
  const archiveScript = source("scripts/archive-release-source.sh");
  const dockerIgnore = source(".dockerignore");

  assert.doesNotMatch(attributes, /(?:^|\s)export-ignore(?:\s|$)/m);
  assert.match(archiveScript, /git archive --format=tar\.gz --output="\$archive" "\$commit" -- \./);
  for (const path of ["docs/archive", "specs/work/evidence"]) {
    assert.ok(archiveScript.includes(`':(exclude)${path}'`), path);
    assert.ok(dockerIgnore.split(/\r?\n/).includes(path), path);
  }
  for (const path of [".cache", ".codex", ".prist", ".mcp.json", "specs/.me"]) {
    assert.ok(dockerIgnore.split(/\r?\n/).includes(path), path);
  }
});

test("production workflow packages committed Git source and never deploys the legacy PM2 checkout", () => {
  const workflow = source(".github/workflows/deploy-production.yml");

  assert.match(workflow, /git merge-base --is-ancestor origin\/main HEAD/);
  assert.match(workflow, /npm run release:verify-source -- --ci/);
  assert.match(workflow, /npm run release:verify-version -- --base origin\/main/);
  assert.match(workflow, /bash scripts\/archive-release-source\.sh "\$commit" "\$archive"/);
  assert.match(workflow, /scripts\/deploy-production-docker\.sh/);
  assert.match(workflow, /Reject production history rollback/);
  assert.doesNotMatch(workflow, /\bgit pull\b/);
  assert.doesNotMatch(workflow, /\bpm2\b/i);
});

test("CI requires a synchronized version bump against the base revision", () => {
  const workflow = source(".github/workflows/check.yml");
  const packageManifest = JSON.parse(source("package.json")) as { scripts?: Record<string, string> };
  const gitAttributes = source(".gitattributes");

  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /npm run release:verify-version -- --base "\$VERSION_BASE"/);
  assert.match(packageManifest.scripts?.check ?? "", /^npm run release:verify-version &&/);
  assert.match(gitAttributes, /^\* text=auto eol=lf$/m);
});

test("standalone builds exclude and scrub local state, secrets, and generated QA artifacts", () => {
  const nextConfig = source("next.config.mjs");
  const dockerIgnore = source(".dockerignore");
  const scrubber = source("scripts/sanitize-standalone-output.ts");
  const packageManifest = JSON.parse(source("package.json")) as { scripts?: Record<string, string> };
  const localOnlyPaths = [
    ".codex-tmp",
    ".codex_sheet_work",
    ".playwright-cli",
    ".postgres-data",
    "output",
    "outputs",
    "playwright-report",
    "test-results"
  ];

  assert.match(nextConfig, /outputFileTracingExcludes:\s*\{\s*"\/\*":/);
  assert.match(nextConfig, /"\.\/\.env"/);
  assert.match(nextConfig, /"\.\/\.env\.\*"/);
  assert.match(nextConfig, /"\.\/\.git\/\*\*\/\*"/);
  assert.doesNotMatch(nextConfig, /"\.\/\.next\/\*\*\/\*"/);
  assert.equal(packageManifest.scripts?.postbuild, "npm run khl:build-export && tsx scripts/sanitize-standalone-output.ts");
  assert.match(packageManifest.scripts?.["khl:build-export"] ?? "", /^esbuild scripts\/khl-export-child\.ts .*--outfile=\.next\/standalone\/scripts\/khl-export-child\.cjs$/);
  assert.match(scrubber, /entry === "\.env" \|\| entry\.startsWith\("\.env\."\)/);
  assert.match(scrubber, /Refusing to remove a path outside standalone output/);

  for (const path of localOnlyPaths) {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(nextConfig, new RegExp(`"\\./${escaped}/\\*\\*/\\*"`));
    assert.match(dockerIgnore, new RegExp(`^${escaped}$`, "m"));
    assert.match(scrubber, new RegExp(`"${escaped}"`));
  }
});

test("production fantasy price sync is an exact, non-runtime operator job", () => {
  const workflow = source(".github/workflows/sync-production-fantasy-prices.yml");
  const runner = source("scripts/sync-production-fantasy-prices.sh");
  const entrypoint = source("scripts/sync-production-fantasy-prices.ts");

  assert.match(workflow, /git merge-base --is-ancestor origin\/main HEAD/);
  assert.match(workflow, /bash scripts\/archive-release-source\.sh "\$commit" "\$archive"/);
  assert.match(workflow, /scripts\/sync-production-fantasy-prices\.sh/);
  assert.match(runner, /sha256sum/);
  assert.match(runner, /--target setup/);
  assert.match(runner, /npm run prices:sync-production/);
  assert.match(runner, /--network fantasy-scout_default/);
  assert.match(runner, /--network "container:\$vpn_container"/);
  assert.match(runner, /FPL_RELAY_SOCKET_PATH=\$relay_socket/);
  assert.match(runner, /type=volume,src=\$relay_volume,dst=\/run\/fpl-relay/);
  assert.doesNotMatch(runner, /docker network connect/);
  assert.match(runner, /--cap-drop ALL/);
  assert.match(runner, /--security-opt no-new-privileges:true/);
  assert.match(runner, /scripts\/fpl-vpn-relay\.mjs/);
  assert.match(entrypoint, /syncFplPrices/);
  assert.match(entrypoint, /syncSportsRuFantasy/);
  assert.match(entrypoint, /tournamentHru: "england"/);
  assert.match(entrypoint, /leagueId: 48n/);
  assert.match(entrypoint, /tournamentHru: "championship"/);
  assert.doesNotMatch(runner, /docker container restart/);
  assert.doesNotMatch(runner, /docker compose (up|down)/);
});

/** @spec spec://common/INFRA-006-continuous-deployment#migrations */
test("server promoter keeps the retired route, rehearses migrations, and checks exact runtime commit", () => {
  const promoter = source("scripts/deploy-production-docker.sh");
  const relayLauncher = promoter.slice(promoter.indexOf("start_fpl_relay()"), promoter.indexOf("wait_for_fpl_relay()"));

  assert.match(promoter, /src\/app\/api\/machete\/squads\/formula-adaptations\/route\.ts/);
  assert.match(promoter, /Verified production backup/);
  assert.match(promoter, /Migration rehearsal did not apply the complete migration set/);
  assert.match(promoter, /npm run prisma:migrate:deploy/);
  assert.match(promoter, /docker load --input "\$images_archive"/);
  assert.doesNotMatch(promoter, /docker build/);
  assert.match(promoter, /Runtime digest mismatch/);
  assert.match(promoter, /prepare-online-migration-env\.py" "\$target\/prisma\/migrations" "\$migration_env" "\$migration_run_env"/);
  assert.match(promoter, /--env-file "\$migration_run_env"/);
  assert.match(promoter, /migration_in_list/);
  assert.doesNotMatch(promoter, /cat "\$backup_path" \| docker exec/);
  assert.match(promoter, /run_canary "Pre-migration"/);
  assert.match(promoter, /run_canary "Post-migration"/);
  assert.match(promoter, /docker logs --tail 200 "\$canary"/);
  assert.match(promoter, /FPL_PRICE_SYNC_ENABLED=false/);
  assert.match(promoter, /scripts\/check-online-migrations\.py/);
  assert.match(promoter, /status IN \('queued','running'\)/);
  assert.match(promoter, /p\.release\?\.commit===process\.argv\[1\]/);
  assert.match(promoter, /PRODUCTION_HISTORY\.tsv/);
  assert.match(promoter, /rollback_swap/);
  assert.match(promoter, /start_fpl_relay "\$fpl_relay_candidate" "\$fpl_relay_candidate_volume"/);
  assert.match(promoter, /wait_for_fpl_relay "\$fpl_relay_candidate_volume" 100000/);
  assert.match(promoter, /--network "container:\$fpl_vpn_container"/);
  assert.match(promoter, /FPL_RELAY_SOCKET_PATH=\$fpl_relay_socket/);
  assert.match(relayLauncher, /--log-driver json-file/);
  assert.match(relayLauncher, /--log-opt max-size=20m/);
  assert.match(relayLauncher, /--log-opt max-file=5/);
  assert.match(promoter, /type=volume,src=\$fpl_relay_candidate_volume,dst=\/run\/fpl-relay,readonly/);
  assert.doesNotMatch(promoter, /docker network connect/);
  assert.match(promoter, /fpl_relay_rollback="fantasy-scout-fpl-relay-rollback-pre-\$release"/);
  assert.match(promoter, /old_fpl_relay_renamed/);
  assert.match(promoter, /"\$release" > "\$target\/\.release-name"/);
  assert.match(promoter, /"\$version" > "\$target\/\.release-version"/);
  assert.match(promoter, /if \[\[ "\$phase" == "deployed" \]\]; then\s+exit "\$exit_code"/);
  assert.match(promoter, /mv -Tf "\$link_tmp" "\$current_link"\s+phase="deployed"/);
  assert.match(promoter, /fantasy-scout-current-rollback-\$release/);
  assert.match(promoter, /notifications\.env/);
  assert.match(promoter, /TELEGRAM_\|SPORTS_TRENDS_/);
  assert.match(promoter, /Notification config must be mode 600/);
});

test("release-source verifier requires active release inputs and the retired route", () => {
  const verifier = source("scripts/verify-release-source.mjs");
  assert.ok(verifier.includes('"scripts/archive-release-source.sh"'));

  for (const required of [
    "CHANGELOG.md",
    "package-lock.json",
    "package.json",
    "scripts/verify-release-version.mjs",
    "src/app/api/machete/squads/formula-adaptations/route.ts",
    "scripts/fpl-vpn-relay.mjs"
  ]) {
    assert.match(verifier, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.doesNotMatch(verifier, /formula-adaptation-models|formula_adaptations|FormulaAdaptationHoverCard/);
  assert.match(verifier, /verifyReleaseVersion\(\)/);
  assert.match(verifier, /Release source is dirty/);
  assert.match(verifier, /is not present on an origin remote ref/);
});

test("VPN relay proxies allowlisted Telegram Bot API methods over the shared socket", () => {
  const relay = source("scripts/fpl-vpn-relay.mjs");

  assert.match(relay, /api\.telegram\.org/);
  assert.match(relay, /telegramPathPattern/);
  assert.match(relay, /sendMessage/);
  assert.match(relay, /setWebhook/);
  assert.match(relay, /getMe/);
  assert.match(relay, /getWebhookInfo/);
  assert.match(relay, /getUpdates/);
  assert.match(relay, /method !== "GET" && method !== "POST"/);
  assert.match(relay, /request body too large/);
});

function source(relativePath: string) {
  return readFileSync(new URL(relativePath, repositoryRoot), "utf8");
}
