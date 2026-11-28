import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ToolError } from "./errors.js";
import { LiveBridge } from "./live.js";
import { stopPrivateReaper } from "./native-observation.js";
import { liveIni } from "./profile.js";
import { locateReaper } from "./render.js";
import type { Workspace } from "./workspace.js";

export async function withSavedProject<T>(
  ws: Workspace,
  file: string,
  inspect: (bridge: LiveBridge) => Promise<T>,
): Promise<T> {
  const exe = await locateReaper();
  if (!exe) throw new ToolError("reaper_not_found", "Install REAPER or set REAPER_PATH");
  const projectPath = await ws.resolve(file);
  const scratch = await mkdtemp(path.join(ws.root, "revision-session-"));
  const ini = path.join(scratch, "private.ini");
  try {
    await writeFile(ini, liveIni(process.platform, "dummy"));
    const bridge = new LiveBridge(path.join(scratch, "bridge"));
    await mkdir(bridge.directory);
    const child = spawn(
      exe,
      [
        "-newinst",
        "-nosplash",
        "-cfgfile",
        ini,
        projectPath,
        fileURLToPath(new URL("../../bridge/reaper-mcp.lua", import.meta.url)),
      ],
      {
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, REAPER_MCP_BRIDGE_DIR: bridge.directory },
      },
    );
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    let completed = false;
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      const deadline = Date.now() + 180000;
      while (!(await bridge.available())) {
        if (Date.now() > deadline || child.exitCode !== null || child.signalCode !== null)
          throw new ToolError(
            "revision_startup",
            "Private REAPER did not open the saved project",
          );
        await delay(200);
      }
      // Reading the active project also primes the bridge revision guard.
      const project = await bridge.get("/project") as { name: string };
      if (project.name !== path.basename(projectPath))
        throw new ToolError("project_identity", "Private REAPER did not open the requested project");
      const result = await inspect(bridge);
      completed = true;
      return result;
    } finally {
      await stopPrivateReaper(child, !completed);
      await exited;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
