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
      '$expectedHostVersion = "0.4.7-ac10f-s7"',
    );
    expect(source).toContain("$expectedProtocolVersion = 6");
    expect(source).toContain("$expectedSchemaVersion = 10");
  });

  it("makes the Gateway restart canary fail closed on an exact Host version mismatch", async () => {
    const restartSource = await readFile(
      path.join(process.cwd(), "scripts", "test-agent-host-gateway-restart.mjs"),
      "utf8",
    );

    expect(restartSource).toContain(
      'const expectedHostVersion = "0.4.7-ac10f-s7";',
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

    for (const installer of [serviceInstaller, mcpInstaller]) {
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
