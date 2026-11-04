import { spawn } from "node:child_process";
import type { WslDistro, WslSnapshot } from "../shared/contracts";
import { groupApps, parseDf, parseLinuxTop, parsePs, processName, topBy } from "./system";

const WSL_TIMEOUT_MS = 15_000;

/**
 * Runs wsl.exe and resolves with its stdout. WSL_UTF8 makes `wsl --list` print UTF-8; older
 * versions ignore it and print UTF-16, which is decoded by the zero bytes it's full of.
 */
export function wsl(args: string[], input?: string, timeoutMs = WSL_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("wsl.exe", args, {
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`wsl ${args.join(" ")} timed out after ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const text = decode(Buffer.concat(out));
      if (code === 0) return resolve(text);
      const detail = (decode(Buffer.concat(err)) || text).trim().split(/\r?\n/).slice(-2).join(" ");
      reject(new Error(detail || `wsl exited with ${code}`));
    });
    child.stdin.end(input ?? "");
  });
}

function decode(buffer: Buffer): string {
  const utf16 = buffer.length > 1 && buffer.includes(0);
  return buffer.toString(utf16 ? "utf16le" : "utf8").replace(/^﻿/, "").replace(/\0/g, "");
}

/** `wsl --list --verbose`: "* Ubuntu    Running    2"; the star marks the default distro. */
export function parseWslList(text: string): Pick<WslDistro, "name" | "state" | "version" | "isDefault">[] {
  const result: Pick<WslDistro, "name" | "state" | "version" | "isDefault">[] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const match = /^\s*(\*)?\s*(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (match) result.push({ name: match[2], isDefault: !!match[1], state: match[3], version: Number(match[4]) });
  }
  return result;
}

const SEP = "@@paseo-resources@@";

// One round trip per distro. The shell's own children ($$) are left out of the process list.
const PROBE = [
  "echo $$",
  "uname -r",
  "cat /proc/meminfo",
  "cat /proc/loadavg",
  "cat /proc/uptime",
  "nproc",
  "df -kP / 2>/dev/null",
  "ps -axo pid=,ppid=,pcpu=,rss=,user=,comm=",
  "ps -axo pid=,args=",
  "top -b -n 2 -d 0.5 -w 512 2>/dev/null",
]
  .map((command) => `${command}; echo '${SEP}'`)
  .join("\n");

/** Overall CPU from top's last "%Cpu(s): … 92.0 id" line. */
export function topCpuBusy(text: string): number | null {
  const lines = [...text.matchAll(/^%?Cpu\(s\):.*?([\d.]+)\s*id/gm)];
  const idle = Number(lines.at(-1)?.[1]);
  return Number.isFinite(idle) ? Math.max(0, 100 - idle) : null;
}

export function parseDistroProbe(text: string): NonNullable<WslDistro["details"]> {
  const [shellPid, kernel, meminfo, loadavg, uptime, nproc, df, ps, args, top] = text
    .replace(/\r/g, "")
    .split(`${SEP}\n`);
  const m: Record<string, number> = {};
  for (const match of (meminfo ?? "").matchAll(/^(\w+):\s+(\d+)/gm)) m[match[1]] = Number(match[2]) * 1024;
  const self = Number(shellPid);
  const argMap = new Map<number, string>();
  for (const match of (args ?? "").matchAll(/^\s*(\d+)\s+(.*)$/gm)) argMap.set(Number(match[1]), match[2]);
  const recent = parseLinuxTop(top ?? "");
  const all = parsePs(ps ?? "")
    .filter((p) => p.pid !== self && p.ppid !== self)
    .map((p) => ({
      pid: p.pid,
      name: processName(p.command, argMap.get(p.pid) ?? ""),
      user: p.user,
      cpuPct: recent.get(p.pid) ?? p.cpuPct,
      memBytes: p.rssBytes,
    }));
  const load = (loadavg ?? "").trim().split(/\s+/).slice(0, 3).map(Number);
  const total = m.MemTotal ?? 0;
  return {
    kernel: (kernel ?? "").trim(),
    uptimeSec: Number((uptime ?? "").trim().split(/\s+/)[0]) || 0,
    cpuCount: Number((nproc ?? "").trim()) || 0,
    cpuPct: topCpuBusy(top ?? ""),
    load: [load[0] || 0, load[1] || 0, load[2] || 0],
    memory: { totalBytes: total, usedBytes: Math.max(0, total - (m.MemAvailable ?? m.MemFree ?? 0)) },
    swap: m.SwapTotal ? { totalBytes: m.SwapTotal, usedBytes: m.SwapTotal - (m.SwapFree ?? 0) } : null,
    disk: parseDf(df ?? "", new Set(), "linux")[0] ?? null,
    processCount: all.length,
    topCpu: topBy(all, "cpuPct"),
    topMemory: topBy(all, "memBytes"),
    apps: groupApps(all),
  };
}

/**
 * Every installed distro; the running ones with what runs inside. Stopped distros are never
 * started: `wsl -d` would boot them, so only names already listed as Running are probed.
 */
export async function wslSnapshot(vmBytes: number | null): Promise<WslSnapshot> {
  if (process.platform !== "win32") return { available: false, reason: "WSL exists on Windows hosts only" };
  let list: ReturnType<typeof parseWslList>;
  try {
    list = parseWslList(await wsl(["--list", "--verbose"]));
  } catch (error) {
    return { available: false, reason: `WSL isn't set up: ${(error as Error).message}` };
  }
  const distros = await Promise.all(
    list.map(async (d): Promise<WslDistro> => {
      if (d.state !== "Running") return { ...d, details: null, error: null };
      try {
        const text = await wsl(["-d", d.name, "--exec", "sh", "-s"], PROBE);
        return { ...d, details: parseDistroProbe(text), error: null };
      } catch (error) {
        return { ...d, details: null, error: (error as Error).message };
      }
    }),
  );
  return { available: true, vmBytes, distros };
}


export async function wslSignal(distro: string, pid: number, signal: "SIGTERM" | "SIGKILL") {
  const list = parseWslList(await wsl(["--list", "--verbose"]));
  if (!list.some((d) => d.name === distro && d.state === "Running")) throw new Error(`${distro} isn't running`);
  await wsl(["-d", distro, "--exec", "kill", signal === "SIGKILL" ? "-KILL" : "-TERM", String(pid)]);
  return { message: `Sent ${signal} to ${pid} in ${distro}` };
}

export async function wslShutdown() {
  await wsl(["--shutdown"], undefined, 60_000);
  return { message: "WSL shut down; its memory goes back to Windows" };
}
