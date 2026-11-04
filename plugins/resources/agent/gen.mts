import { readFileSync, writeFileSync } from "node:fs";
import { PROBE } from "../server/wsl";
const template = readFileSync(new URL("./paseo-resources-agent.template.py", import.meta.url), "utf8");
writeFileSync(new URL("./paseo-resources-agent.py", import.meta.url), template.replace("@@PROBE@@", () => PROBE), "utf8");
