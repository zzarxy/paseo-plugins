import assert from "node:assert/strict";
import test from "node:test";
import { processName, scriptName, windowsProcessName } from "./system";
import { parseWinProbe, splitWindowsArgs } from "./windows";
import { readFileSync } from "node:fs";
import { PROBE, parseAgents, parseHidden, parseDistroProbe, parseWslList, topCpuBusy } from "./wsl";

test("windows probe lines become processes, disks and the page file", () => {
  const probe = parseWinProbe(
    [
      "P\t4\tSystem\t0.4\t147456\t0\t",
      "P\t516\tnode\t12.5\t104857600\t1\t" + String.raw`"C:\Program Files\nodejs\node.exe" C:\x\cli.js`,
      "D\tC:\t1000\t400\t450",
      "S\t2000\t500",
      "END",
    ].join("\r\n"),
  );
  assert.equal(probe.processes.length, 2);
  assert.deepEqual(probe.processes[1], {
    pid: 516,
    name: "node",
    cpuPct: 12.5,
    memBytes: 104857600,
    session: 1,
    commandLine: String.raw`"C:\Program Files\nodejs\node.exe" C:\x\cli.js`,
  });
  assert.deepEqual(probe.disks, [{ mount: "C:", totalBytes: 1000, freeBytes: 400, totalFreeBytes: 450 }]);
  assert.deepEqual(probe.swap, { totalBytes: 2000, usedBytes: 500 });
});

test("windows command lines split on unquoted spaces", () => {
  assert.deepEqual(splitWindowsArgs(String.raw`"C:\Program Files\node.exe"  "C:\a b\x.js" --flag`), [
    String.raw`C:\Program Files\node.exe`,
    String.raw`C:\a b\x.js`,
    "--flag",
  ]);
  assert.deepEqual(splitWindowsArgs('"node"   ""'), ["node", ""]);
});

test("windows names: known apps get labels, interpreters their script", () => {
  assert.equal(windowsProcessName("msedgewebview2", ""), "Edge WebView2");
  assert.equal(windowsProcessName("vmmemWSL", ""), "WSL VM");
  assert.equal(
    windowsProcessName(
      "node",
      String.raw`"C:\Program Files\Volta\node.exe" C:\Users\u\AppData\Local\firefox-devtools-mcp\node_modules\@mozilla\firefox-devtools-mcp\dist\index.js --connectExisting`,
    ),
    "@mozilla/firefox-devtools-mcp",
  );
  assert.equal(
    windowsProcessName("python", String.raw`C:\Python312\python.exe -I C:\Users\u\tools\falcon-mcp-cfg\run.py`),
    "falcon-mcp-cfg",
  );
  assert.equal(
    windowsProcessName("python", String.raw`"C:\t\python.exe" "C:\Tools\windows-mcp\bin\windows-mcp.exe" serve`),
    "windows-mcp",
  );
  assert.equal(windowsProcessName("Paseo", ""), "Paseo");
});

test("generic entry points take their package's name", () => {
  assert.equal(scriptName("/x/node_modules/.bin/../@playwright/mcp/cli.js"), "@playwright/mcp");
  assert.equal(scriptName("/x/node_modules/typescript/lib/tsserver.js"), "tsserver");
  assert.equal(scriptName("/home/u/.gmail-mcp/server.py"), "gmail-mcp");
  assert.equal(scriptName("index.js"), "index");
});

test("linux comm cut at 15 characters is completed from argv[0]", () => {
  assert.equal(processName("openclaw-gatewa", "openclaw-gateway --port 1"), "openclaw-gateway");
  assert.equal(processName("systemd-journal", "/usr/lib/systemd/systemd-journald"), "systemd-journald");
  assert.equal(processName("bash", "-bash"), "bash");
});

test("wsl --list --verbose", () => {
  assert.deepEqual(
    parseWslList("  NAME          STATE           VERSION\r\n* Ubuntu        Running         2\r\n  kali-linux    Stopped         2\r\n"),
    [
      { name: "Ubuntu", isDefault: true, state: "Running", version: 2 },
      { name: "kali-linux", isDefault: false, state: "Stopped", version: 2 },
    ],
  );
});

test("a distro probe leaves out its own shell", () => {
  const sep = "@@paseo-resources@@\n";
  const text = [
    "500\n",
    "6.6.87.2-microsoft-standard-WSL2\n",
    "MemTotal: 1000 kB\nMemAvailable: 400 kB\nSwapTotal: 0 kB\n",
    "0.50 0.20 0.10 1/100 500\n",
    "120.5 2000.1\n",
    "20\n",
    "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sdd 100 40 60 40% /\n",
    "    1     0  0.0  1000 root     systemd\n  500   400  0.0   100 kali     sh\n  501   500  0.0   100 kali     ps\n  312     1 50.0  2000 kali     openclaw-gatewa\n",
    "    1 /sbin/init\n  312 openclaw-gateway\n",
    "%Cpu(s):  5.0 us,  1.0 sy,  0.0 ni, 94.0 id\n   PID USER %CPU\n%Cpu(s): 10.0 us,  2.0 sy,  0.0 ni, 88.0 id\n   PID USER      %CPU\n   312 kali      40.0\n",
  ].join(sep);
  const d = parseDistroProbe(text);
  assert.equal(d.processCount, 2);
  assert.equal(d.topCpu[0].name, "openclaw-gateway");
  assert.equal(d.topCpu[0].cpuPct, 40);
  assert.equal(d.cpuPct, 12);
  assert.deepEqual(d.memory, { totalBytes: 1024000, usedBytes: 614400 });
  assert.equal(d.swap, null);
  assert.equal(d.disk?.freeBytes, 60 * 1024);
  assert.equal(d.cpuCount, 20);
});

test("overall CPU from top's last frame", () => {
  assert.equal(topCpuBusy("%Cpu(s):  1.0 us, 99.0 id\n%Cpu(s): 20.0 us, 75.0 id"), 25);
  assert.equal(topCpuBusy(""), null);
});

test("agents: only well-formed loopback entries are kept", () => {
  const agent = (name: string, url: string) => ({ name, url, token: "t".repeat(24) });
  const kept = parseAgents(
    JSON.stringify({
      agents: [
        agent("kali-lab", "http://127.0.0.1:47831"),
        agent("other", "http://localhost:1"),
        agent("remote", "http://10.0.0.5:47831"), // the token must never leave this machine
        agent("tls", "https://127.0.0.1:47831"),
        agent("-bad", "http://127.0.0.1:1"),
        { name: "notoken", url: "http://127.0.0.1:1" },
      ],
    }),
  );
  assert.deepEqual(
    kept.map((a) => a.name),
    ["kali-lab", "other"],
  );
  assert.deepEqual(parseAgents("not json"), []);
  assert.deepEqual(parseAgents("{}"), []);
});

test("the Kali agent carries the same probe as the plugin", () => {
  const agent = readFileSync(new URL("../agent/paseo-resources-agent.py", import.meta.url), "utf8");
  assert.ok(agent.includes(PROBE), "run `npx tsx agent/gen.mts` after changing PROBE");
});

test("hidden distros come from the agents file", () => {
  assert.deepEqual(parseHidden(JSON.stringify({ hide: ["Ubuntu", 3] })), ["Ubuntu"]);
  assert.deepEqual(parseHidden("{}"), []);
  assert.deepEqual(parseHidden("not json"), []);
});
