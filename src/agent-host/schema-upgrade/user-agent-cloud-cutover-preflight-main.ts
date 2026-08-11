import { inspectUserAgentCloudCutover } from
  "./user-agent-cloud-cutover-preflight";

void inspectUserAgentCloudCutover().then((report) => {
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.state === "blocked" ? 2 : 0;
}).catch(() => {
  process.stdout.write(`${JSON.stringify({
    schemaVersion: 1,
    readyForActivation: false,
    state: "blocked",
    checks: [{
      id: "database_schema",
      status: "blocked",
      code: "preflight_failed_closed",
    }],
    nextActions: ["inspect_database"],
    writesPerformed: false,
    secretsRead: false,
  })}\n`);
  process.exitCode = 2;
});
