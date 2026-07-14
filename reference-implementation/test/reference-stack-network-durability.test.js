import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Independent review (2026-07-14, commit eea1689ab) found two durability-fix
// regressions this file exists to lock down:
//  1. docker-neko-network-durability-smoke.sh inherited COMPOSE_PROJECT_NAME
//     / PDPP_NEKO_DOCKER_NETWORK from the caller's shell, so a caller whose
//     environment already pointed at the live project could make the
//     "throwaway" smoke tear down and force-remove the LIVE stack.
//  2. reference-stack.sh's ensure_dynamic_surface_network used a plain
//     `inspect || create` pattern, which is not race-tolerant: a concurrent
//     creator (a parallel deploy invocation, or the allocator's own startup
//     check) creating the network between the inspect and the create makes
//     the create fail even though the network now correctly exists, and
//     `set -euo pipefail` would abort the whole deploy on that failure.

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SMOKE_SCRIPT = join(ROOT, "scripts", "docker-neko-network-durability-smoke.sh");
const REFERENCE_STACK_SCRIPT = join(ROOT, "scripts", "reference-stack.sh");

function makeFakeDockerBin(dir, behaviorScript) {
  const dockerPath = join(dir, "docker");
  writeFileSync(dockerPath, `#!/usr/bin/env bash\n${behaviorScript}\n`);
  chmodSync(dockerPath, 0o755);
  return dir;
}

test("docker-neko-network-durability-smoke.sh never honors an inherited COMPOSE_PROJECT_NAME or PDPP_NEKO_DOCKER_NETWORK", () => {
  // A fake `docker` that fails on `docker info` is enough here: the smoke
  // script exits (via fail()) right after resolving PROJECT_NAME/
  // DYNAMIC_NETWORK and attempting an initial cleanup() pass — which itself
  // calls `docker ps` / `compose down` / `docker network rm` — so every
  // invocation the fake docker would have received from a live-project
  // teardown is captured before the script gives up. None of those captured
  // invocations may reference the poisoned identifiers injected via
  // inherited env, proving they were never read.
  const fakeDockerDir = mkdtempSync(join(tmpdir(), "pdpp-fake-docker-"));
  const logPath = join(fakeDockerDir, "calls.log");
  makeFakeDockerBin(fakeDockerDir, `echo "$*" >> '${logPath}'\nif [[ "$1" == "info" ]]; then exit 1; fi\nexit 0`);

  const poisonedProject = "pdpp-live-production";
  const poisonedNetwork = "pdpp_default";

  const result = spawnSync("bash", [SMOKE_SCRIPT], {
    env: {
      ...process.env,
      PATH: `${fakeDockerDir}:${process.env.PATH}`,
      PDPP_DOCKER_NEKO_NETWORK_DURABILITY_SMOKE: "1",
      COMPOSE_PROJECT_NAME: poisonedProject,
      PDPP_NEKO_DOCKER_NETWORK: poisonedNetwork,
    },
    encoding: "utf8",
  });

  assert.notEqual(result.status, 0, "smoke should fail fast once the fake docker reports unreachable");

  const calls = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  assert.doesNotMatch(
    calls,
    new RegExp(poisonedProject),
    "no docker invocation should ever reference the inherited (poisoned) COMPOSE_PROJECT_NAME"
  );
  assert.doesNotMatch(
    calls,
    new RegExp(poisonedNetwork),
    "no docker invocation should ever reference the inherited (poisoned) PDPP_NEKO_DOCKER_NETWORK"
  );
  rmSync(fakeDockerDir, { recursive: true, force: true });
});

test("docker-neko-network-durability-smoke.sh synthesizes a fresh, non-live project/network name on every invocation", () => {
  const fakeDockerDir = mkdtempSync(join(tmpdir(), "pdpp-fake-docker-names-"));
  const logPath = join(fakeDockerDir, "calls.log");
  makeFakeDockerBin(fakeDockerDir, `echo "$*" >> '${logPath}'\nif [[ "$1" == "info" ]]; then exit 1; fi\nexit 0`);

  const runOnce = () => {
    writeFileSync(logPath, "");
    spawnSync("bash", [SMOKE_SCRIPT], {
      env: {
        ...process.env,
        PATH: `${fakeDockerDir}:${process.env.PATH}`,
        PDPP_DOCKER_NEKO_NETWORK_DURABILITY_SMOKE: "1",
      },
      encoding: "utf8",
    });
    return readFileSync(logPath, "utf8");
  };

  const firstRunCalls = runOnce();
  const secondRunCalls = runOnce();

  // `network rm <name>` is the one call in this flow whose argument IS the
  // synthesized dynamic-network name verbatim (unlike the label filters,
  // which legitimately contain the fixed literal "pdpp-reference" as a
  // Docker label value, not a project/network identifier). Assert on that
  // line specifically to avoid a false positive on the unrelated label text.
  const extractNetworkRmArg = (calls) => {
    const match = calls.match(/^network rm (\S+)$/m);
    assert.ok(match, `expected a "network rm <name>" call in: ${calls}`);
    return match[1];
  };
  const firstNetworkName = extractNetworkRmArg(firstRunCalls);
  const secondNetworkName = extractNetworkRmArg(secondRunCalls);

  const liveOrDefaultRe = /^(pdpp|pdpp_default|pdpp-reference)$/;
  assert.doesNotMatch(firstNetworkName, liveOrDefaultRe, "must never resolve to a live/default identifier");
  assert.doesNotMatch(secondNetworkName, liveOrDefaultRe, "must never resolve to a live/default identifier");
  assert.notEqual(firstNetworkName, secondNetworkName, "two invocations must synthesize distinct throwaway identifiers, not a fixed name");

  rmSync(fakeDockerDir, { recursive: true, force: true });
});

test("reference-stack.sh ensure_dynamic_surface_network tolerates a concurrent creator racing the same network name", () => {
  const fakeDockerDir = mkdtempSync(join(tmpdir(), "pdpp-fake-docker-race-"));
  const logPath = join(fakeDockerDir, "calls.log");
  const inspectCountPath = join(fakeDockerDir, "inspect-count");
  makeFakeDockerBin(
    fakeDockerDir,
    `echo "$*" >> '${logPath}'
if [[ "\$1" == "network" && "\$2" == "inspect" ]]; then
  n=$(cat '${inspectCountPath}' 2>/dev/null || echo 0)
  n=$((n+1))
  echo "$n" > '${inspectCountPath}'
  # First inspect: not found (network does not exist yet).
  # Second inspect (after our create loses the race): now exists.
  [[ "$n" -eq 1 ]] && exit 1 || exit 0
fi
if [[ "\$1" == "network" && "\$2" == "create" ]]; then
  # Simulate losing a create race to a concurrent creator: Docker reports a
  # name-conflict failure even though the network now correctly exists.
  exit 1
fi
exit 0`
  );

  const result = spawnSync(
    "bash",
    ["-c", `source "${REFERENCE_STACK_SCRIPT}" && ensure_dynamic_surface_network && echo REGRESSION_TEST_ENSURE_NETWORK_OK`],
    {
      env: {
        ...process.env,
        PATH: `${fakeDockerDir}:${process.env.PATH}`,
        PDPP_REFERENCE_STACK_TEST_SOURCE_ONLY: "1",
      },
      encoding: "utf8",
    }
  );

  assert.equal(result.status, 0, `expected success despite a losing create race; stderr: ${result.stderr}`);
  assert.match(result.stdout, /REGRESSION_TEST_ENSURE_NETWORK_OK/);

  const calls = readFileSync(logPath, "utf8");
  assert.match(calls, /network inspect/);
  assert.match(calls, /network create/);
  rmSync(fakeDockerDir, { recursive: true, force: true });
});

test("reference-stack.sh ensure_dynamic_surface_network fails closed when the network can neither be found nor created", () => {
  const fakeDockerDir = mkdtempSync(join(tmpdir(), "pdpp-fake-docker-hard-fail-"));
  makeFakeDockerBin(
    fakeDockerDir,
    `if [[ "\$1" == "network" ]]; then exit 1; fi\nexit 0`
  );

  const result = spawnSync(
    "bash",
    ["-c", `source "${REFERENCE_STACK_SCRIPT}" && ensure_dynamic_surface_network && echo SHOULD_NOT_PRINT`],
    {
      env: {
        ...process.env,
        PATH: `${fakeDockerDir}:${process.env.PATH}`,
        PDPP_REFERENCE_STACK_TEST_SOURCE_ONLY: "1",
      },
      encoding: "utf8",
    }
  );

  assert.notEqual(result.status, 0, "a genuine (non-race) failure to create or confirm the network must still fail closed");
  assert.doesNotMatch(result.stdout, /SHOULD_NOT_PRINT/);
  rmSync(fakeDockerDir, { recursive: true, force: true });
});

test("reference-stack.sh ensure_dynamic_surface_network is a no-op when the network already exists", () => {
  const fakeDockerDir = mkdtempSync(join(tmpdir(), "pdpp-fake-docker-noop-"));
  const logPath = join(fakeDockerDir, "calls.log");
  makeFakeDockerBin(fakeDockerDir, `echo "$*" >> '${logPath}'\nexit 0`);

  const result = spawnSync(
    "bash",
    ["-c", `source "${REFERENCE_STACK_SCRIPT}" && ensure_dynamic_surface_network && echo REGRESSION_TEST_ENSURE_NETWORK_OK`],
    {
      env: {
        ...process.env,
        PATH: `${fakeDockerDir}:${process.env.PATH}`,
        PDPP_REFERENCE_STACK_TEST_SOURCE_ONLY: "1",
      },
      encoding: "utf8",
    }
  );

  assert.equal(result.status, 0);
  assert.match(result.stdout, /REGRESSION_TEST_ENSURE_NETWORK_OK/);
  const calls = readFileSync(logPath, "utf8");
  assert.match(calls, /network inspect/);
  assert.doesNotMatch(calls, /network create/, "must not attempt to create a network that already exists");
  rmSync(fakeDockerDir, { recursive: true, force: true });
});
