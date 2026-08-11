import assert from "node:assert/strict";

import {
  evaluateIndependentNotificationService,
} from "./preflight-independent-notification-service.mjs";

const base = {
  platform: "win32",
  agentCloudTaskInstalled: true,
  durableServiceAuthImplemented: true,
  userSessionTaskInstalled: true,
  remoteWebPushRequested: false,
  ac07RemoteReady: false,
  vapidConfigured: false,
  pushSubscriptionConfigured: false,
};

const desktop = evaluateIndependentNotificationService(base);
assert.equal(desktop.ready, true);
assert.equal(desktop.writesPerformed, false);
assert.equal(desktop.secretsRead, false);

const missingAuth = evaluateIndependentNotificationService({
  ...base,
  durableServiceAuthImplemented: false,
});
assert.equal(missingAuth.ready, false);
assert.deepEqual(
  missingAuth.checks.filter((item) => item.status === "blocked")
    .map((item) => item.id),
  ["service_auth"],
);

const remote = evaluateIndependentNotificationService({
  ...base,
  remoteWebPushRequested: true,
});
assert.equal(remote.ready, false);
assert.deepEqual(
  remote.checks.filter((item) => item.status === "blocked")
    .map((item) => item.id),
  ["ac07_remote", "vapid", "push_subscription"],
);
assert.equal(JSON.stringify(remote).includes("credential"), true);
assert.equal(JSON.stringify(remote).includes("token"), false);

process.stdout.write(`${JSON.stringify({
  schemaVersion: 1,
  cases: 3,
  failClosed: true,
  writesPerformed: false,
  secretsRead: false,
})}\n`);
