import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SystemInfo {
  hostName: string;
  manufacturer: string;
  deviceModel: string;
  architecture: string;
  operatingSystem: string;
  version: string;
  cpu: string;
  cpuCores: number;
  logicalProcessors: number;
  memoryGb: number;
  freeMemoryGb: number;
  uptimeHours: number;
  graphics: string[];
  disks: Array<{ name: string; fileSystem: string; sizeGb: number; freeGb: number }>;
  networks: Array<{ name: string; ipv4: string[] }>;
  runtime: { node: string; platform: string };
}

/** A fixed, read-only Windows inventory. It accepts no LLM-supplied arguments. */
export async function readSystemInfo(): Promise<SystemInfo> {
  if (process.platform !== "win32") throw new Error("system.info is currently available on Windows only.");
  const script = [
    "$os = Get-CimInstance Win32_OperatingSystem",
    "$cs = Get-CimInstance Win32_ComputerSystem",
    "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1",
    "$gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name } | Where-Object { $_ })",
    "$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [PSCustomObject]@{ name=$_.DeviceID; fileSystem=$_.FileSystem; sizeGb=[math]::Round($_.Size / 1GB, 1); freeGb=[math]::Round($_.FreeSpace / 1GB, 1) } })",
    "$networks = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' | ForEach-Object { [PSCustomObject]@{ name=$_.Description; ipv4=@($_.IPAddress | Where-Object { $_ -match '^\\d+\\.' }) } })",
    "$uptime = ((Get-Date) - $os.LastBootUpTime).TotalHours",
    "[PSCustomObject]@{ hostName=$env:COMPUTERNAME; manufacturer=$cs.Manufacturer; deviceModel=$cs.Model; architecture=$os.OSArchitecture; operatingSystem=$os.Caption; version=$os.Version; cpu=$cpu.Name; cpuCores=$cpu.NumberOfCores; logicalProcessors=$cpu.NumberOfLogicalProcessors; memoryGb=[math]::Round($os.TotalVisibleMemorySize / 1MB, 1); freeMemoryGb=[math]::Round($os.FreePhysicalMemory / 1MB, 1); uptimeHours=[math]::Round($uptime, 1); graphics=$gpus; disks=$disks; networks=$networks } | ConvertTo-Json -Compress -Depth 5",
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
    hostName: parsed.hostName,
    manufacturer: parsed.manufacturer,
    deviceModel: parsed.deviceModel,
    architecture: parsed.architecture,
    operatingSystem: parsed.operatingSystem,
    version: parsed.version,
    cpu: parsed.cpu,
    cpuCores: parsed.cpuCores,
    logicalProcessors: parsed.logicalProcessors,
    memoryGb: parsed.memoryGb,
    freeMemoryGb: parsed.freeMemoryGb,
    uptimeHours: parsed.uptimeHours,
    graphics: Array.isArray(parsed.graphics) ? parsed.graphics.filter((item) => typeof item === "string") : [],
    disks: Array.isArray(parsed.disks)
      ? parsed.disks.filter((item) => item && typeof item.name === "string" && Number.isFinite(item.sizeGb) && Number.isFinite(item.freeGb))
      : [],
    networks: Array.isArray(parsed.networks)
      ? parsed.networks.filter((item) => item && typeof item.name === "string" && Array.isArray(item.ipv4))
      : [],
    runtime: { node: process.version, platform: `${process.platform}/${process.arch}` },
  };
}

export function requestsSystemInfo(message: string) {
  const value = message.toLowerCase();
  return /(?:pc|컴퓨터|시스템).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|(?:cpu|ram|gpu|hardware).{0,18}(?:정보|사양|info(?:rmation)?|spec(?:ification)?s?)|현재.{0,12}(?:pc|컴퓨터).{0,12}(?:정보|사양)|system\s+(?:info(?:rmation)?|spec(?:ification)?s?)/i.test(value);
}

export function summarizeSystemInfo(info: SystemInfo) {
  const lines = [
    "서버에서 읽기 전용으로 확인한 현재 PC 정보입니다.",
    "",
    `- 운영체제: ${info.operatingSystem} (${info.version})`,
    `- 장치: ${info.manufacturer} ${info.deviceModel} · ${info.hostName}`,
    `- 아키텍처: ${info.architecture}`,
    `- CPU: ${info.cpu} (${info.cpuCores}코어 / ${info.logicalProcessors} 논리 프로세서)`,
    `- 메모리: ${info.freeMemoryGb.toLocaleString()} GB 여유 / ${info.memoryGb.toLocaleString()} GB`,
    `- 가동 시간: 약 ${info.uptimeHours.toLocaleString()}시간`,
    `- GPU: ${info.graphics.length ? info.graphics.join(", ") : "확인되지 않음"}`,
  ];
  if (info.disks.length) {
    lines.push("- 디스크:");
    lines.push(...info.disks.map((disk) => `  - ${disk.name} (${disk.fileSystem || "파일시스템 미확인"}): ${disk.freeGb.toLocaleString()} GB / ${disk.sizeGb.toLocaleString()} GB 여유`));
  }
  if (info.networks.length) {
    lines.push("- 네트워크:");
    lines.push(...info.networks.map((network) => `  - ${network.name}: ${network.ipv4.join(", ") || "IPv4 없음"}`));
  }
  lines.push(`- 서버 런타임: Node ${info.runtime.node} (${info.runtime.platform})`);
  lines.push("", "승인된 고정형 읽기 전용 조회입니다. 일반 파일 내용, 환경 변수 값, 브라우저 데이터, 자격 증명과 계정 토큰은 읽지 않았습니다.");
  return lines.join("\n");
}
