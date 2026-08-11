import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

export function evaluateIndependentNotificationService(input) {
  const checks = [
    check("windows", input.platform === "win32",
      "독립 desktop 알림은 Windows 사용자 세션에서만 지원합니다."),
    check("agent_cloud_task", input.agentCloudTaskInstalled,
      "현재 사용자 로그온용 Ari Agent Cloud 작업이 설치되어 있지 않습니다."),
    check("service_auth", input.durableServiceAuthImplemented,
      "CurrentUser DPAPI와 제한 ACL로 보호된 서비스 인증 경계가 없습니다."),
    check("user_session_task", input.userSessionTaskInstalled,
      "로그온 사용자 세션의 알림 consumer 작업이 설치되어 있지 않습니다."),
  ];
  if (input.remoteWebPushRequested) {
    checks.push(
      check("ac07_remote", input.ac07RemoteReady,
        "AC-07 실제 DNS/TLS/원격 장치 보안 gate가 통과하지 않았습니다."),
      check("vapid", input.vapidConfigured,
        "Web Push VAPID credential이 OS secret store에 구성되지 않았습니다."),
      check("push_subscription", input.pushSubscriptionConfigured,
        "검증된 원격 Push subscription이 없습니다."),
    );
  }
  return Object.freeze({
    schemaVersion: 1,
    ready: checks.every((item) => item.status === "pass"),
    mode: input.remoteWebPushRequested
      ? "independent-desktop-and-web-push"
      : "independent-desktop",
    checks,
    writesPerformed: false,
    secretsRead: false,
  });
}

async function probe() {
  const platform = process.platform;
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const [agentCloudTaskInstalled, userSessionTaskInstalled, durableServiceAuthImplemented] =
    platform === "win32"
      ? await Promise.all([
          commandSucceeds("schtasks.exe", [
            "/Query",
            "/TN",
            "\\Ari\\AgentCloud",
          ]),
          commandSucceeds("schtasks.exe", [
            "/Query",
            "/TN",
            "\\Ari\\NotificationConsumer",
          ]),
          commandSucceeds("powershell.exe", [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            path.join(scriptDirectory, "test-user-agent-cloud-bootstrap-acl.ps1"),
          ]),
        ])
      : [false, false, false];
  return evaluateIndependentNotificationService({
    platform,
    agentCloudTaskInstalled,
    durableServiceAuthImplemented,
    userSessionTaskInstalled,
    remoteWebPushRequested: process.argv.includes("--with-web-push"),
    ac07RemoteReady: false,
    vapidConfigured: false,
    pushSubscriptionConfigured: false,
  });
}

function check(id, passed, failure) {
  return Object.freeze({
    id,
    status: passed ? "pass" : "blocked",
    ...(passed ? {} : { failure }),
  });
}

async function commandSucceeds(executable, args) {
  try {
    await execFileAsync(executable, args, {
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = await probe();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ready) process.exitCode = 2;
}
