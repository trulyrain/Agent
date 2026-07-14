import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SystemInfo {
  operatingSystem: string;
  version: string;
  cpu: string;
  memoryGb: number;
  graphics: string[];
  disks: Array<{ name: string; sizeGb: number; freeGb: number }>;
}

/** A fixed, read-only Windows inventory. It accepts no LLM-supplied arguments. */
export async function readSystemInfo(): Promise<SystemInfo> {
  if (process.platform !== "win32") throw new Error("system.info is currently available on Windows only.");
  const script = [
    "$os = Get-CimInstance Win32_OperatingSystem",
    "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1",
    "$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name } | Where-Object { $_ })",
    "$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [PSCustomObject]@{ name=$_.DeviceID; sizeGb=[math]::Round($_.Size / 1GB, 1); freeGb=[math]::Round($_.FreeSpace / 1GB, 1) } })",
    "[PSCustomObject]@{ operatingSystem=$os.Caption; version=$os.Version; cpu=$cpu.Name; memoryGb=[math]::Round($os.TotalVisibleMemorySize / 1MB, 1); graphics=$gpus; disks=$disks } | ConvertTo-Json -Compress -Depth 4",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: 10_000, windowsHide: true, maxBuffer: 256 * 1024 },
  );
  const parsed = JSON.parse(stdout) as SystemInfo;
  if (!parsed.operatingSystem || !parsed.cpu || !Number.isFinite(parsed.memoryGb)) {
    throw new Error("system.info returned an invalid result.");
  }
  return {
    operatingSystem: parsed.operatingSystem,
    version: parsed.version,
    cpu: parsed.cpu,
    memoryGb: parsed.memoryGb,
    graphics: Array.isArray(parsed.graphics) ? parsed.graphics.filter((item) => typeof item === "string") : [],
    disks: Array.isArray(parsed.disks)
      ? parsed.disks.filter((item) => item && typeof item.name === "string" && Number.isFinite(item.sizeGb) && Number.isFinite(item.freeGb))
      : [],
  };
}

export function requestsSystemInfo(message: string) {
  const value = message.toLowerCase();
  return /(?:pc|컴퓨터|시스템).{0,12}(?:정보|사양)|(?:cpu|ram|gpu).{0,12}(?:정보|사양)|현재.{0,12}(?:pc|컴퓨터).{0,12}(?:정보|사양)/i.test(value);
}

export function summarizeSystemInfo(info: SystemInfo) {
  const lines = [
    "서버에서 읽기 전용으로 확인한 현재 PC 정보입니다.",
    "",
    `- 운영체제: ${info.operatingSystem} (${info.version})`,
    `- CPU: ${info.cpu}`,
    `- 메모리: ${info.memoryGb.toLocaleString()} GB`,
    `- GPU: ${info.graphics.length ? info.graphics.join(", ") : "확인되지 않음"}`,
  ];
  if (info.disks.length) {
    lines.push("- 디스크:");
    lines.push(...info.disks.map((disk) => `  - ${disk.name}: ${disk.freeGb.toLocaleString()} GB / ${disk.sizeGb.toLocaleString()} GB 여유`));
  }
  lines.push("", "이 조회는 OS·하드웨어·디스크 용량만 읽었으며 파일, 환경 변수, 계정 정보는 읽지 않았습니다.");
  return lines.join("\n");
}
