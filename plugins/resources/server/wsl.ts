import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WslDistro, WslSnapshot } from "../shared/contracts";
import { groupApps, parseDf, parseLinuxTop, parsePs, processName, topBy } from "./system";
import { systemExe } from "./windows";

const WSL_TIMEOUT_MS = 15_000;

/**
 * Runs wsl.exe and resolves with its stdout. WSL_UTF8 makes `wsl --list` print UTF-8; older
 * versions ignore it and print UTF-16, which is decoded by the zero bytes it's full of.
 */
export function wsl(args: string[], input?: string, timeoutMs = WSL_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(systemExe("wsl.exe"), args, {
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

export const SEP = "@@paseo-resources@@";

// One round trip per distro. The shell's own children ($$) are left out of the process list.
export const PROBE = [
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
  const config = await readFile(agentsFile(), "utf8").catch(() => "");
  const hidden = new Set(parseHidden(config).map((n) => n.toLowerCase()));
  const distros = await Promise.all(
    list
      .filter((d) => !hidden.has(d.name.toLowerCase()))
      .map(async (d): Promise<WslDistro> => {
        if (d.state !== "Running") return { ...d, via: null, details: null, error: null };
        try {
          const text = await wsl(["-d", d.name, "--exec", "sh", "-s"], PROBE);
          return { ...d, via: null, details: parseDistroProbe(text), error: null };
        } catch (error) {
          return { ...d, via: null, details: null, error: (error as Error).message };
        }
      }),
  );
  const remote = await Promise.all(parseAgents(config).map(agentDistro));
  return { available: true, vmBytes, distros: [...distros, ...remote] };
}

/**
 * Another Windows account's WSL (an isolated Kali, say) is a separate VM that wsl.exe of this
 * account can't see. A small read-only agent inside it (agent/) serves the same probe on its
 * 127.0.0.1, which WSL's localhost forwarding makes reachable from here. The config lists them:
 * { "agents": [{ "name": "kali-lab", "url": "http://127.0.0.1:47831", "token": "…" }], "hide": ["Ubuntu"] }
 */
export const agentsFile = () =>
  process.env.PASEO_RESOURCES_AGENTS_FILE ?? path.join(os.homedir(), ".paseo", "resources-agents.json");

type Agent = { name: string; url: string; token: string };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Entries that are well-formed and loopback-only: the token is never sent to another machine. */
export function parseAgents(text: string): Agent[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (raw as { agents?: unknown })?.agents;
  if (!Array.isArray(list)) return [];
  return list.filter((a): a is Agent => {
    if (typeof a?.name !== "string" || typeof a.token !== "string" || typeof a.url !== "string") return false;
    try {
      const url = new URL(a.url);
      return url.protocol === "http:" && LOOPBACK.has(url.hostname) && DISTRO_NAME.test(a.name);
    } catch {
      return false;
    }
  });
}

/** Distro names are shown and sent back as arguments; they can't start with "-". */
export const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

async function agentDistro(agent: Agent): Promise<WslDistro> {
  const offline: WslDistro = {
    name: agent.name,
    state: "Unreachable",
    version: 2,
    isDefault: false,
    via: agent.name,
    details: null,
    error: null,
  };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 8_000);
  try {
    const response = await fetch(new URL("/probe", agent.url), {
      headers: { authorization: `Bearer ${agent.token}` },
      signal: abort.signal,
    });
    if (response.status === 401) return { ...offline, error: "the agent refused the token" };
    if (!response.ok) return { ...offline, error: `the agent answered ${response.status}` };
    const body = (await response.json()) as { distro?: unknown; probe?: unknown };
    if (typeof body.probe !== "string") return { ...offline, error: "unexpected agent reply" };
    const details = parseDistroProbe(body.probe);
    const distro = typeof body.distro === "string" && DISTRO_NAME.test(body.distro) ? body.distro : agent.name;
    return {
      ...offline,
      name: distro,
      state: "Running",
      version: /WSL2/i.test(details.kernel) ? 2 : 1,
      details,
    };
  } catch {
    return offline; // not running, or the agent isn't installed yet
  } finally {
    clearTimeout(timer);
  }
}

/** `"hide": ["Ubuntu"]` in the same file: local distros left off the tab (never probed either). */
export function parseHidden(text: string): string[] {
  try {
    const hide = (JSON.parse(text) as { hide?: unknown })?.hide;
    return Array.isArray(hide) ? hide.filter((n): n is string => typeof n === "string") : [];
  } catch {
    return [];
  }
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
