import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const executable = path.join(
  root,
  ".ari-build",
  "managed-tools",
  "deployment-health-1.0.1-win32-x64",
  "bin",
  "mcp-server.exe",
);
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: root,
  encoding: "utf8",
  windowsHide: true,
}).trim().toLowerCase();

const passed = await invoke({
  schemaVersion: 1,
  profileId: "ari-loopback-production-v1",
  phase: "pre-deploy",
  expectedCommitSha: commit,
});
assertHealth(passed, commit);

const driftedCommit = `${commit[0] === "a" ? "b" : "a"}${commit.slice(1)}`;
const failed = await invoke({
  schemaVersion: 1,
  profileId: "ari-loopback-production-v1",
  phase: "post-deploy",
  expectedCommitSha: driftedCommit,
});
assertHealth(failed, driftedCommit);
if (failed.structuredContent.status !== "failed" ||
    failed.structuredContent.checks.find((check) => check.id === "git-head-match")?.status !== "failed") {
  throw new Error("Commit drift did not fail closed.");
}

const invalid = await invoke({
  schemaVersion: 1,
  profileId: "user-controlled-profile",
  phase: "pre-deploy",
  expectedCommitSha: commit,
}, true);
if (invalid.code !== -32602) throw new Error("Unknown profile did not fail closed.");

process.stdout.write(JSON.stringify({
  schemaVersion: 1,
  bundleProtocolVerified: true,
  exactCheckIds: passed.structuredContent.checks.map((check) => check.id),
  observedChecks: passed.structuredContent.checks.map((check) => ({
    id: check.id,
    status: check.status,
  })),
  observedCurrentCommitStatus: passed.structuredContent.status,
  commitDriftRejected: true,
  unknownProfileRejected: true,
  installed: false,
  productionReady: false,
}));

async function invoke(argumentsValue, expectError = false) {
  const child = spawn(executable, [], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const output = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => output.push(JSON.parse(line)));
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "health-runner-test", version: "1" },
    },
  })}\n`);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  })}\n`);
  child.stdin.write(`${JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "deployment.health.run", arguments: argumentsValue },
  })}\n`);
  child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  if (exitCode !== 0 || stderr) {
    throw new Error(`Runner process failed (exit=${exitCode}).`);
  }
  if (output.length !== 2 || output[0]?.result?.protocolVersion !== "2025-06-18") {
    throw new Error("Runner initialization contract failed.");
  }
  if (expectError) {
    if (!output[1]?.error) throw new Error("Expected runner error was absent.");
    return output[1].error;
  }
  if (!output[1]?.result) throw new Error("Runner result was absent.");
  return output[1].result;
}

function assertHealth(result, expectedCommitSha) {
  const structured = result?.structuredContent;
  const checkIds = structured?.checks?.map((check) => check.id);
  if (result?.content?.length !== 1 ||
      result.content[0]?.text !== "deployment-health-result" ||
      result.isError !== false || structured?.schemaVersion !== 1 ||
      structured.kind !== "deployment-health-result" ||
      structured.profileId !== "ari-loopback-production-v1" ||
      structured.commitSha !== expectedCommitSha ||
      JSON.stringify(checkIds) !== JSON.stringify([
        "git-head-match",
        "web-loopback-health",
        "agent-host-loopback-health",
      ])) {
    throw new Error("Runner returned an invalid health contract.");
  }
}
