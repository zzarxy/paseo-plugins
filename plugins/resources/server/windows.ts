import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Windows has no ps, top or df. One long-lived PowerShell answers each probe instead: starting
 * PowerShell costs ~0.3 s and WMI ~2 s, so both are paid once, and only the command lines of new
 * interpreter processes (node, python…) go to WMI. CPU is the delta since the previous probe.
 * Single quotes only: the script must survive Windows argument quoting untouched.
 */
const SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$interp = @('node', 'python', 'pythonw', 'java', 'javaw', 'bun', 'deno', 'ruby', 'perl', 'php')
$prev = @{}; $prevAt = $null; $cmd = @{}
function Times { $m = @{}; foreach ($p in [Diagnostics.Process]::GetProcesses()) { try { $m[$p.Id] = $p.TotalProcessorTime.Ticks } catch {} }; $m }
function Clean([string]$s) { if ($s) { $s -replace '[\t\r\n]', ' ' } else { '' } }
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($null -eq $prevAt -or ([DateTime]::UtcNow - $prevAt).TotalSeconds -gt 60) {
    $prev = Times; $prevAt = [DateTime]::UtcNow; Start-Sleep -Milliseconds 500
  }
  $now = [DateTime]::UtcNow; $ms = [Math]::Max(1, ($now - $prevAt).TotalMilliseconds)
  $procs = [Diagnostics.Process]::GetProcesses()
  $alive = @{}; $need = @()
  foreach ($p in $procs) {
    $key = '' + $p.Id + ':' + $p.ProcessName; $alive[$key] = 1
    if ($interp -contains $p.ProcessName -and -not $cmd.ContainsKey($key)) { $need += $p.Id }
  }
  for ($i = 0; $i -lt $need.Count; $i += 100) {
    $chunk = $need[$i..([Math]::Min($i + 99, $need.Count - 1))]
    foreach ($w in Get-CimInstance Win32_Process -Property ProcessId, Name, CommandLine -Filter ('ProcessId=' + ($chunk -join ' OR ProcessId='))) {
      $cmd['' + $w.ProcessId + ':' + [IO.Path]::GetFileNameWithoutExtension($w.Name)] = Clean $w.CommandLine
    }
  }
  foreach ($k in @($cmd.Keys)) { if (-not $alive.ContainsKey($k)) { $cmd.Remove($k) } }
  $out = New-Object Text.StringBuilder
  $cur = @{}
  foreach ($p in $procs) {
    if ($p.Id -eq 0 -or $p.Id -eq $PID) { continue }
    $c = 0
    try { $t = $p.TotalProcessorTime.Ticks; $cur[$p.Id] = $t; if ($prev.ContainsKey($p.Id)) { $c = ($t - $prev[$p.Id]) / 10000 / $ms * 100 } } catch {}
    $key = '' + $p.Id + ':' + $p.ProcessName
    [void]$out.Append('P').Append("$([char]9)").Append($p.Id).Append("$([char]9)").Append($p.ProcessName).Append("$([char]9)").Append([Math]::Round([Math]::Max(0, $c), 1).ToString([Globalization.CultureInfo]::InvariantCulture)).Append("$([char]9)").Append($p.WorkingSet64).Append("$([char]9)").Append($p.SessionId).Append("$([char]9)").Append($cmd[$key]).Append("$([char]10)")
  }
  $prev = $cur; $prevAt = $now
  foreach ($d in [IO.DriveInfo]::GetDrives()) {
    if ($d.DriveType -eq 'Fixed' -and $d.IsReady) { [void]$out.Append('D').Append("$([char]9)").Append($d.Name.TrimEnd('\')).Append("$([char]9)").Append($d.TotalSize).Append("$([char]9)").Append($d.AvailableFreeSpace).Append("$([char]9)").Append($d.TotalFreeSpace).Append("$([char]10)") }
  }
  foreach ($f in Get-CimInstance Win32_PageFileUsage -Property AllocatedBaseSize, CurrentUsage) {
    [void]$out.Append('S').Append("$([char]9)").Append([long]$f.AllocatedBaseSize * 1MB).Append("$([char]9)").Append([long]$f.CurrentUsage * 1MB).Append("$([char]10)")
  }
  [void]$out.Append('END')
  [Console]::Out.WriteLine($out.ToString()); [Console]::Out.Flush()
}
`;

export type WinProcess = {
  pid: number;
  name: string;
  cpuPct: number;
  memBytes: number;
  session: number;
  commandLine: string;
};
export type WinDisk = { mount: string; totalBytes: number; freeBytes: number; totalFreeBytes: number };
export type WinProbe = {
  processes: WinProcess[];
  disks: WinDisk[];
  swap: { totalBytes: number; usedBytes: number } | null;
};

/** The worker's reply: tab-separated P (process), D (disk) and S (page file) lines. */
export function parseWinProbe(text: string): WinProbe {
  const processes: WinProcess[] = [];
  const disks: WinDisk[] = [];
  let swapTotal = 0;
  let swapUsed = 0;
  for (const line of text.split(/\r?\n/)) {
    const cols = line.split("\t");
    if (cols[0] === "P" && cols.length >= 7) {
      processes.push({
        pid: Number(cols[1]),
        name: cols[2],
        cpuPct: Number(cols[3]) || 0,
        memBytes: Number(cols[4]) || 0,
        session: Number(cols[5]) || 0,
        commandLine: cols.slice(6).join(" ").trim(),
      });
    } else if (cols[0] === "D" && cols.length >= 5) {
      disks.push({
        mount: cols[1],
        totalBytes: Number(cols[2]) || 0,
        freeBytes: Number(cols[3]) || 0,
        totalFreeBytes: Number(cols[4]) || 0,
      });
    } else if (cols[0] === "S" && cols.length >= 3) {
      swapTotal += Number(cols[1]) || 0;
      swapUsed += Number(cols[2]) || 0;
    }
  }
  return { processes, disks, swap: swapTotal > 0 ? { totalBytes: swapTotal, usedBytes: swapUsed } : null };
}

/**
 * A Windows system executable by full path: the daemon's PATH can lack System32 subfolders
 * (seen: no WindowsPowerShell\v1.0 on a laptop), and a bare name then fails with ENOENT.
 */
export function systemExe(...parts: string[]): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  return path.win32.join(root, "System32", ...parts);
}

const PROBE_TIMEOUT_MS = 20_000;
// with nobody looking at the screen the worker exits; the next probe starts a fresh one
const IDLE_EXIT_MS = 90_000;

let worker: ChildProcessWithoutNullStreams | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let lastSwap: WinProbe["swap"] = null;

/** The page file from the latest probe, for the sampler's swap line. */
export const windowsSwap = () => lastSwap;

async function startWorker(): Promise<ChildProcessWithoutNullStreams> {
  const file = path.join(os.tmpdir(), "paseo-resources-probe.ps1");
  await writeFile(file, SCRIPT, "utf8");
  const child = spawn(
    systemExe("WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.on("data", () => {}); // a full stderr pipe would stall the worker
  child.on("exit", () => {
    if (worker === child) worker = null;
  });
  child.on("error", (error) => {
    console.error("windows probe:", error);
    if (worker === child) worker = null;
  });
  return child;
}

export function stopWindowsWorker() {
  clearTimeout(idleTimer);
  worker?.kill();
  worker = null;
}

function ask(child: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const done = (error?: Error) => {
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      if (error) reject(error);
      else resolve(buffer);
    };
    const onData = (chunk: string) => {
      buffer += chunk;
      if (/(^|\n)END\r?\n/.test(buffer)) done();
    };
    const onExit = () => done(new Error("the PowerShell probe exited"));
    const timer = setTimeout(() => {
      child.kill();
      done(new Error(`the PowerShell probe timed out after ${PROBE_TIMEOUT_MS / 1000} s`));
    }, PROBE_TIMEOUT_MS);
    child.stdout.on("data", onData);
    child.once("exit", onExit);
    child.stdin.write("probe\n");
  });
}

/** One probe at a time through the shared worker. */
export function windowsProbe(): Promise<WinProbe> {
  const next = queue.then(async () => {
    clearTimeout(idleTimer);
    worker ??= await startWorker();
    try {
      const probe = parseWinProbe(await ask(worker));
      lastSwap = probe.swap;
      return probe;
    } finally {
      idleTimer = setTimeout(stopWindowsWorker, IDLE_EXIT_MS);
      idleTimer.unref();
    }
  });
  queue = next.catch(() => {});
  return next;
}

/** Splits a Windows command line the way CommandLineToArgvW does, near enough for naming. */
export function splitWindowsArgs(commandLine: string): string[] {
  const words: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const ch of commandLine) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
    } else if (!quoted && /\s/.test(ch)) {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += ch;
      started = true;
    }
  }
  if (started) words.push(current);
  return words;
}

/** Windows process names that say little on their own. */
export const WINDOWS_NAMES: Record<string, string> = {
  chrome: "Google Chrome",
  msedge: "Microsoft Edge",
  msedgewebview2: "Edge WebView2",
  firefox: "Firefox",
  code: "VS Code",
  explorer: "Explorer",
  dwm: "Desktop Window Manager",
  svchost: "Windows services",
  msmpeng: "Microsoft Defender",
  mpdefendercoreservice: "Microsoft Defender",
  csfalconservice: "CrowdStrike Falcon",
  csfalconcontainer: "CrowdStrike Falcon",
  vmmem: "WSL / Hyper-V VM",
  vmmemwsl: "WSL VM",
  "vmware-vmx": "VMware VM",
  searchhost: "Windows Search",
  searchindexer: "Windows Search",
  runtimebroker: "Runtime Broker",
  "memory compression": "Memory Compression",
  wslservice: "WSL service",
  wslhost: "WSL service",
  wslrelay: "WSL service",
};
