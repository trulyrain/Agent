import { readFile } from "node:fs/promises";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

describe("Agent Cloud launcher contract", () => {
  let source = "";

  beforeAll(async () => {
    source = await readFile(
      path.join(process.cwd(), "scripts", "start-agent-cloud.ps1"),
      "utf8",
    );
  });

  it("binds explicit Ari data and workspace roots while preserving compatible defaults", () => {
    expect(source).toContain('[string]$AriDataDir = ""');
    expect(source).toContain('$env:ARI_DATA_DIR = $AriDataDir');
    expect(source).toContain('$env:ARI_WORKSPACE_ROOT = $workspaceRoot');
    expect(source).toContain('Join-Path $repositoryRoot "data"');
    expect(source).toContain('Join-Path $userProfile ".ari\\workspaces"');
    expect(source).toContain(
      'Join-Path $env:LOCALAPPDATA "Ari\\agent-host\\ari-agent-host.db"',
    );
  });

  it("honors ARI_AGENT_HOST_DB before falling back to the local application-data default", () => {
    const parameterFallback = source.indexOf(
      "if ([string]::IsNullOrWhiteSpace($AgentHostDb))",
    );
    const environmentCheck = source.indexOf(
      "if (-not [string]::IsNullOrWhiteSpace($env:ARI_AGENT_HOST_DB))",
      parameterFallback,
    );
    const environmentAssignment = source.indexOf(
      "$AgentHostDb = $env:ARI_AGENT_HOST_DB",
      environmentCheck,
    );
    const defaultAssignment = source.indexOf(
      '$AgentHostDb = Join-Path $env:LOCALAPPDATA "Ari\\agent-host\\ari-agent-host.db"',
      environmentAssignment,
    );

    expect(parameterFallback).toBeGreaterThanOrEqual(0);
    expect(environmentCheck).toBeGreaterThan(parameterFallback);
    expect(environmentAssignment).toBeGreaterThan(environmentCheck);
    expect(defaultAssignment).toBeGreaterThan(environmentAssignment);
  });

  it("keeps the real Codex Runtime opt-in explicit and restores its environment", () => {
    expect(source).toContain("[switch]$EnableCodexRuntime");
    expect(source).toContain(
      '$env:ARI_WINDOWS_RUNTIME_LAUNCH -eq "1"',
    );
    expect(source).toContain(
      '$env:ARI_WINDOWS_RUNTIME_LAUNCH = if ($codexRuntimeLaunchRequested)',
    );
    expect(source).toContain('"ARI_WINDOWS_RUNTIME_LAUNCH"');
  });

  it("makes the standard personal-agent command opt into Codex and local worktrees only", async () => {
    const packageJson = JSON.parse(
      await readFile(path.join(process.cwd(), "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    const command = packageJson.scripts?.["dev:agent-cloud"] ?? "";

    expect(command).toContain("-EnableCodexRuntime");
    expect(command).toContain("-EnableGitRuntime");
    expect(command).not.toContain("-EnableTerminalRuntime");
    expect(command).not.toContain("-EnableForgeRuntime");
    expect(command).not.toContain("-EnableForgeGitPush");
  });

  it("keeps credential-isolated Forge Git push behind a separate explicit opt-in", () => {
    expect(source).toContain("[switch]$EnableForgeGitPush");
    expect(source).toContain(
      '$env:ARI_FORGE_GIT_PUSH_LAUNCH -eq "1"',
    );
    expect(source).toContain(
      '$env:ARI_FORGE_GIT_PUSH_LAUNCH = if ($forgeGitPushLaunchRequested)',
    );
    expect(source).toContain('"ARI_FORGE_GIT_PUSH_LAUNCH"');
    expect(source).toContain(
      "$forgeRuntimeLaunchRequested =",
    );
    expect(source).toContain(
      "$gitRuntimeLaunchRequested =",
    );
  });

  it("supports a user-bound independent notification task without projecting its bootstrap", async () => {
    const installer = await readFile(
      path.join(process.cwd(), "scripts", "install-user-agent-cloud-tasks.ps1"),
      "utf8",
    );
    const consumer = await readFile(
      path.join(
        process.cwd(),
        "src",
        "agent-host",
        "schedules",
        "assistant-notification-desktop-main.ts",
      ),
      "utf8",
    );
    const activation = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "start-installed-user-agent-cloud-tasks.ps1",
      ),
      "utf8",
    );

    expect(source).toContain("[switch]$ExternalDesktopNotification");
    expect(source).toContain("[switch]$ProductionWeb");
    expect(source).toContain("$sessionToken = $env:ARI_AGENT_HOST_TOKEN");
    expect(source).toContain('ARI_DESKTOP_NOTIFICATION_INDEPENDENT = "1"');
    expect(installer).toContain("ProtectedData]::Protect(");
    expect(installer).toContain("DataProtectionScope]::CurrentUser");
    expect(installer).toContain('@("AgentCloud", $agentScript)');
    expect(installer).toContain('@("NotificationConsumer", $notificationScript)');
    expect(installer).toContain("-LogonType Interactive");
    expect(installer).toContain("-RunLevel Limited");
    expect(installer).not.toMatch(/StartPassword|password\s*=/iu);
    expect(consumer).toContain(
      'process.env.ARI_DESKTOP_NOTIFICATION_INDEPENDENT === "1"',
    );
    expect(consumer).toContain(
      "parentPid === undefined || processAlive(parentPid)",
    );
    expect(activation).toContain(
      'ari-agent-host.db.online-writer.*.lock',
    );
    expect(activation).toContain("$expectedHostVersion");
    expect(activation).toContain(
      'Stop-ScheduledTask -TaskPath "\\Ari\\" -TaskName "AgentCloud"',
    );
    expect(activation).toContain(
      'Invoke-RestMethod -Uri "http://127.0.0.1:3100/api/health"',
    );
    expect(activation).toContain("$webHealth.storage -ne \"ready\"");
    const userTask = await readFile(
      path.join(process.cwd(), "scripts", "start-user-agent-cloud-task.ps1"),
      "utf8",
    );
    expect(userTask).toContain("ProductionWeb = $true");
    expect(source).toContain(".tmp-ari-web.err.log");
    expect(source).toContain('"ARI_WEB_PARENT_PID"');
    expect(source).toContain("$env:ARI_WEB_PARENT_PID");
    expect(installer).toContain("& npm.cmd run build");
    expect(source).toContain(".next\\BUILD_ID");
    const stop = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "stop-installed-user-agent-cloud-tasks.ps1",
      ),
      "utf8",
    );
    const restart = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "restart-installed-user-agent-cloud-tasks.ps1",
      ),
      "utf8",
    );
    expect(stop).toContain("/internal/launcher/shutdown");
    expect(stop).toContain("Import-AriUserAgentCloudBootstrap");
    expect(stop).toContain("independent-consumer.stop");
    expect(stop).toContain("Automatic marker deletion is disabled");
    expect(stop).not.toMatch(/Write-(?:Host|Output).*AgentHostToken/iu);
    expect(restart).toContain("stop-installed-user-agent-cloud-tasks.ps1");
    expect(restart).toContain("start-installed-user-agent-cloud-tasks.ps1");
    const webServer = await readFile(
      path.join(process.cwd(), "scripts", "ari-web-server.mjs"),
      "utf8",
    );
    expect(webServer).toContain("process.env.ARI_WEB_PARENT_PID");
    expect(webServer).toContain("processAlive(launcherParentPid)");
  });

  it("requires distinct free loopback ports before starting either process", () => {
    const distinct = source.indexOf("if ($Port -eq $AgentHostPort)");
    const firstWebCheck = source.indexOf(
      'Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"',
    );
    const firstHostCheck = source.indexOf(
      'Assert-LoopbackPortFree -CandidatePort $AgentHostPort -Label "Agent Host"',
    );
    const hostStart = source.indexOf("$hostProcess = Start-Process");
    const webStart = source.indexOf("& npm.cmd run dev");

    expect(distinct).toBeGreaterThanOrEqual(0);
    expect(firstWebCheck).toBeGreaterThan(distinct);
    expect(firstHostCheck).toBeGreaterThan(firstWebCheck);
    expect(hostStart).toBeGreaterThan(firstHostCheck);
    expect(webStart).toBeGreaterThan(hostStart);
    expect(
      source.lastIndexOf(
        'Assert-LoopbackPortFree -CandidatePort $Port -Label "Ari Web"',
        webStart,
      ),
    ).toBeGreaterThan(hostStart);
  });

  it("accepts readiness only from the spawned PID and exact Host contract", () => {
    expect(source).toContain("$health.status -ne \"ok\"");
    expect(source).toContain(
      "[int64]$health.pid -ne [int64]$hostProcess.Id",
    );
    expect(source).toContain(
      "[string]$health.hostVersion -cne $expectedHostVersion",
    );
    expect(source).toContain(
      "[int]$health.protocolVersion -ne $expectedProtocolVersion",
    );
    expect(source).toContain(
      "[int]$health.schemaVersion -ne $expectedSchemaVersion",
    );
    expect(source).toContain(
      '$expectedHostVersion = "0.4.12-ac10g12"',
    );
    expect(source).toContain("$expectedProtocolVersion = 9");
    expect(source).toContain("$expectedSchemaVersion = 11");
  });

  it("makes the Gateway restart canary fail closed on an exact Host version mismatch", async () => {
    const restartSource = await readFile(
      path.join(process.cwd(), "scripts", "test-agent-host-gateway-restart.mjs"),
      "utf8",
    );

    expect(restartSource).toContain(
      'const expectedHostVersion = "0.4.12-ac10g12";',
    );
    expect(restartSource).toContain(
      "health?.hostVersion === expectedHostVersion",
    );
    expect(restartSource).toContain("assertHostVersionMismatchFailsClosed();");
    expect(restartSource).toContain(
      "protocolVersion: expectedProtocolVersion",
    );
    expect(restartSource).toContain("schemaVersion: expectedSchemaVersion");
  });

  it("keeps a bounded work-session restart guard alive for the launcher lifetime", async () => {
    const guardSource = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "windows-work-session-guard.ps1",
      ),
      "utf8",
    );

    expect(source).toContain('"windows-work-session-guard.ps1"');
    expect(source).toContain("-ParentProcessId $PID");
    expect(source).toContain("$workGuardProcess = Start-Process");
    expect(source).toContain("$workGuardProcess.WaitForExit(10000)");
    expect(source).toContain(
      "pending restart cancellation is monitored",
    );
    expect(guardSource).toContain("SetThreadExecutionState");
    expect(guardSource).toContain("AbortSystemShutdown");
    expect(guardSource).toContain("Test-Path -LiteralPath $resolvedStopFile");
    expect(guardSource).toContain("Get-Process");
  });

  it("provides an explicit administrator policy and rollback script", async () => {
    const policySource = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "configure-windows-work-restart-policy.ps1",
      ),
      "utf8",
    );

    expect(policySource).toContain(
      '"NoAutoRebootWithLoggedOnUsers"',
    );
    expect(policySource).toContain('"AlwaysAutoRebootAtScheduledTime"');
    expect(policySource).toContain('"SetActiveHours"');
    expect(policySource).toContain("[switch]$RestoreDefault");
    expect(policySource).toContain("Assert-Administrator");
  });

  it("binds elevated Runtime Broker installs to the explicit Agent Host user SID", async () => {
    const serviceInstaller = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "install-windows-runtime-broker-service.ps1",
      ),
      "utf8",
    );
    const mcpInstaller = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "install-windows-mcp-stdio-canary.ps1",
      ),
      "utf8",
    );
    const deploymentHealthInstaller = await readFile(
      path.join(
        process.cwd(),
        "scripts",
        "install-windows-deployment-health-runner.ps1",
      ),
      "utf8",
    );

    for (const installer of [
      serviceInstaller,
      mcpInstaller,
      deploymentHealthInstaller,
    ]) {
      expect(installer).toContain('[string]$HostSid = ""');
      expect(installer).toContain("$HostSid.Trim()");
      expect(installer).toContain(
        "HostSid must identify the Windows user account that runs Ari Agent Host.",
      );
      expect(installer).toContain(
        "[Security.Principal.SecurityIdentifier]::new($resolvedHostSidValue)",
      );
      expect(installer).toContain(
        "@($hostSecurityIdentifier, [Security.AccessControl.FileSystemRights]::ReadAndExecute)",
      );
      expect(installer).toContain("[IO.File]::WriteAllText(");
      expect(installer).toContain("[Text.UTF8Encoding]::new($false)");
      expect(installer).not.toContain(
        "Set-Content -LiteralPath $ResultPath -Encoding utf8",
      );
    }
    expect(serviceInstaller).toContain(
      "$hostSid = $hostSecurityIdentifier.Value",
    );
    expect(serviceInstaller).toContain(
      "$binaryPath = ('\"{0}\" --service {1}' -f $target, $hostSid)",
    );
    expect(deploymentHealthInstaller).toContain(
      "[Parameter(Mandatory = $true)]",
    );
    expect(deploymentHealthInstaller).toContain(
      "$manifest.manifestHash -cne $ExpectedManifestHash",
    );
    expect(deploymentHealthInstaller).toContain(
      "$catalogSha256 -cne $ExpectedCatalogSha256",
    );
  });

  it("enables the deployment health catalog only from an exact installed receipt", async () => {
    const source = await readFile(
      path.join(process.cwd(), "scripts", "start-user-agent-cloud-task.ps1"),
      "utf8",
    );
    const agentCloudSource = await readFile(
      path.join(process.cwd(), "scripts", "start-agent-cloud.ps1"),
      "utf8",
    );
    expect(source).toContain(
      '".ari-build\\windows-runtime-broker\\deployment-health-install-result.json"',
    );
    expect(source).toContain(
      '"deployment-health-1.0.1-win32-x64"',
    );
    expect(source).toContain(
      '"server-command:mcp:deployment-health"',
    );
    expect(source).toContain("Get-FileHash -LiteralPath $catalogPath");
    expect(source).toContain("$launch.EnableManagedMcpStdio = $true");
    expect(source).toContain(
      "$launch.ManagedMcpCatalogSha256 = [string]$healthReceipt.catalogSha256",
    );
    expect(source).toContain(
      "$launch.DeploymentHealthWorkspaceRoot = $bootstrap.RepositoryRoot",
    );
    expect(agentCloudSource).toContain(
      '"ARI_DEPLOYMENT_HEALTH_WORKSPACE_ROOT"',
    );
    expect(agentCloudSource).toContain(
      "Assert-RuntimeBrokerDeploymentHealthAcl `",
    );
    expect(agentCloudSource).toContain(
      '[Security.AccessControl.FileSystemRights]::Traverse',
    );
    expect(agentCloudSource).toContain(
      '$_.InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]::None',
    );
  });

  it("limits the deployment health Broker ACL to Git identity metadata", async () => {
    const source = await readFile(
      path.join(process.cwd(), "scripts", "install-windows-deployment-health-workspace-acl.ps1"),
      "utf8",
    );
    expect(source).toContain('[string]$RepositoryRoot');
    expect(source).toContain('Join-Path $root ".git"');
    expect(source).toContain('[Security.AccessControl.FileSystemRights]::Traverse');
    expect(source).toContain('[Security.AccessControl.FileSystemRights]::ReadData');
    expect(source).toContain('sourceTreeReadable = $false');
    expect(source).toContain('inheritable = $false');
    expect(source).not.toContain('InheritanceFlags]::ContainerInherit');
    expect(source).not.toContain('InheritanceFlags]::ObjectInherit');
  });

  it("activates the deployment health capability as exact R2 always-approved read runtime", async () => {
    const source = await readFile(
      path.join(process.cwd(), "scripts", "activate-deployment-health-runner.ps1"),
      "utf8",
    );
    for (const expected of [
      '"mcp:deployment-health"',
      '"server-command:mcp:deployment-health"',
      '"deployment.health.run"',
      'risk = "R2"',
      'workspaceAccess = "read"',
      'approvalPolicy = "always"',
      'state -cne "probed"',
      'state -cne "ready"',
      "dispatchReady -ne $true",
    ]) {
      expect(source).toContain(expected);
    }
    expect(source).toContain(
      'if ($origin.Scheme -cne "http"',
    );
  });

  it("fails closed on UNC, symlink, or junction database path components before startup", () => {
    const assertion = source.indexOf(
      "function Assert-NonReparseDatabasePath",
    );
    const firstCall = source.indexOf(
      "Assert-NonReparseDatabasePath -DatabasePath $AgentHostDb",
    );
    const build = source.indexOf("& npm.cmd run build:agent-host");
    const secondCall = source.indexOf(
      "Assert-NonReparseDatabasePath -DatabasePath $AgentHostDb",
      firstCall + 1,
    );
    const hostStart = source.indexOf("$hostProcess = Start-Process");

    expect(assertion).toBeGreaterThanOrEqual(0);
    expect(source).toContain("[System.IO.File]::GetAttributes($current)");
    expect(source).toContain(
      "[System.IO.FileAttributes]::ReparsePoint",
    );
    expect(source).toContain(
      '$root.StartsWith("\\\\", [System.StringComparison]::Ordinal)',
    );
    expect(source).toContain(
      "The Agent Host database path could not be verified as a non-reparse local path.",
    );
    expect(firstCall).toBeGreaterThan(assertion);
    expect(firstCall).toBeLessThan(build);
    expect(secondCall).toBeGreaterThan(build);
    expect(secondCall).toBeLessThan(hostStart);
  });

  it("retries authenticated graceful shutdown and never force-kills or deletes writer markers", () => {
    expect(source).toContain(
      '$launcherShutdownPath = "/internal/launcher/shutdown"',
    );
    expect(source).toContain(
      '-Headers @{ Authorization = "Bearer $Token" }',
    );
    expect(source).toContain(
      "for ($attempt = 0; $attempt -lt 30; $attempt += 1)",
    );
    expect(source).toContain("Test-AgentHostWriterMarkerReleased");
    expect(source).toContain("Automatic stale-marker removal is disabled.");
    expect(source).not.toMatch(/\bStop-Process\b/i);
    expect(source).not.toMatch(/\.Kill\s*\(/i);
    expect(source).not.toMatch(
      /Remove-Item[^\r\n]*(?:online-writer|\.lock)/i,
    );
  });

  it("does not put the bearer token or private paths in user-facing output", () => {
    const outputStatements = source
      .split(/\r?\n/)
      .filter((line) => /\b(?:Write-Host|Write-Warning|Write-Error)\b/.test(line));

    for (const statement of outputStatements) {
      expect(statement).not.toMatch(/sessionToken|AgentHostDb|AriDataDir|workspaceRoot/i);
    }
  });

  it("restores every managed environment entry and location even when Host cleanup throws", () => {
    const primaryCatch = source.indexOf("catch {\n    $primaryFailure = $_\n}");
    const cleanupFinally = source.indexOf("finally {", primaryCatch);
    const cleanupEnd = source.indexOf(
      "\n}\n\nif ($cleanupFailures.Count -gt 0)",
      cleanupFinally,
    );
    const cleanupBody = source.slice(cleanupFinally, cleanupEnd);
    const restore = cleanupBody.indexOf(
      "[System.Environment]::SetEnvironmentVariable(",
    );
    const zeroToken = cleanupBody.indexOf("$sessionToken = $null");
    const popLocation = cleanupBody.indexOf("Pop-Location");

    expect(primaryCatch).toBeGreaterThanOrEqual(0);
    expect(cleanupFinally).toBeGreaterThan(primaryCatch);
    expect(cleanupEnd).toBeGreaterThan(cleanupFinally);
    expect(cleanupBody).toContain(
      "Agent Host cleanup status could not be verified safely.",
    );
    expect(cleanupBody).toContain("foreach ($name in $managedEnvironment)");
    expect(cleanupBody).toContain("$environmentRestoreFailed = $true");
    expect(cleanupBody).toContain("if ($locationPushed)");
    expect(cleanupBody).not.toMatch(/\bthrow\b/);
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(zeroToken).toBeGreaterThan(restore);
    expect(popLocation).toBeGreaterThan(zeroToken);
    expect(source).toContain(
      'Write-Warning "Ari launch cleanup also failed safely. $cleanupSummary"',
    );
    expect(source.indexOf("throw $primaryFailure")).toBeGreaterThan(
      cleanupEnd,
    );
  });

  it("does not exclude the entire project from the Next standalone trace", async () => {
    const nextConfig = await readFile(
      path.join(process.cwd(), "next.config.ts"),
      "utf8",
    );

    expect(nextConfig).not.toMatch(/["']\.\/\*["']/);
    expect(nextConfig).toContain('"./.env*"');
    expect(nextConfig).toContain('"./data/**/*"');
    expect(nextConfig).toContain('"./storage/**/*"');
  });
});
