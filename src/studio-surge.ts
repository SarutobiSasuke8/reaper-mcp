import path from "node:path";
import { realpath, readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { chunks, fail, label, namedTrack } from "./studio-project.js";

export const surgeRequest = z
  .object({
    operation: z.literal("load_surge_patch"),
    patch: z.string().min(1).max(1024),
    template: z.string().regex(/\.rpp$/i),
    track: label,
    name: label,
    output: z.string().regex(/\.rpp$/i),
  })
  .strict();
export function surgeRoots() {
  return [
    process.env.LOCALAPPDATA &&
      path.join(
        process.env.LOCALAPPDATA,
        "Programs/Common/VST3/Surge Synth Team/SurgeXTData",
      ),
    process.env.ProgramData && path.join(process.env.ProgramData, "Surge XT"),
    "/usr/share/surge-xt",
    "/Library/Application Support/Surge XT",
  ].filter((r): r is string => Boolean(r));
}
// Substitute the Surge sub3 payload only. Validate both wrappers, retaining REAPER's
// plugin identity, I/O configuration and the JUCE private state around the payload.
export function loadSurgeState(chain: string, fxp: Buffer) {
  if (
    fxp.length < 92 ||
    fxp.toString("ascii", 0, 4) !== "CcnK" ||
    fxp.toString("ascii", 8, 12) !== "FPCh" ||
    fxp.toString("ascii", 16, 20) !== "cjs3" ||
    fxp.readUInt32BE(56) !== fxp.length - 60 ||
    fxp.toString("ascii", 60, 64) !== "sub3"
  )
    fail("Unsupported Surge FXP preset");
  const vst =
    chunks(chain, "VST", 6)[0] ??
    fail("Expected a saved Surge XT VST3 instrument");
  if (!vst.includes("VST3i: Surge XT (") || !vst.includes("566D624153675854"))
    fail("Expected the Surge XT VST3 identity");
  const lines = vst.split("\n"),
    encoded = lines.slice(1, -1).map((s) => s.trim());
  if (encoded.length < 3 || encoded.some((s) => !/^[a-zA-Z0-9+/=]+$/.test(s)))
    fail("Unsupported VST3 state encoding");
  const header = Buffer.from(encoded[0]!, "base64"),
    old = Buffer.concat(
      encoded.slice(1, -1).map((s) => Buffer.from(s, "base64")),
    );
  if (
    header.length !== 92 ||
    header.readUInt32LE(80) !== old.length ||
    old.toString("ascii", 8, 12) !== "sub3" ||
    old.readUInt32LE(0) !== old.length - 16
  )
    fail("Unsupported REAPER/Surge state wrapper");
  const tail = Buffer.concat([
    Buffer.alloc(16),
    Buffer.from("JUCEPrivateData"),
    Buffer.alloc(8),
  ]);
  if (!old.subarray(-tail.length).equals(tail))
    fail("Unknown JUCE private state");
  const chunk = Buffer.concat([old.subarray(0, 8), fxp.subarray(60), tail]);
  chunk.writeUInt32LE(chunk.length - 16, 0);
  header.writeUInt32LE(chunk.length, 80);
  const saved = [lines[0], "        " + header.toString("base64")];
  for (let i = 0; i < chunk.length; i += 96)
    saved.push("        " + chunk.subarray(i, i + 96).toString("base64"));
  saved.push("        " + encoded.at(-1), lines.at(-1));
  return chain.replace(vst, () => saved.join("\n"));
}
export async function loadSurge(
  ws: Workspace,
  a: z.infer<typeof surgeRequest>,
  dry: boolean,
) {
  if (
    !/^(patches_factory|patches_3rdparty)[\\/]/.test(a.patch) ||
    a.patch.split(/[\\/]/).some((s) => s === "..") ||
    !a.patch.toLowerCase().endsWith(".fxp")
  )
    fail("Use a patch path returned by search");
  let file: string | undefined;
  for (const root of surgeRoots()) {
    const actual = await realpath(path.join(root, a.patch)).catch(
      () => undefined,
    );
    if (!actual) continue;
    const rel = path.relative(await realpath(root), actual);
    if (rel.startsWith("..") || path.isAbsolute(rel))
      fail("Patch leaves the installed library");
    file = actual;
    break;
  }
  if (!file) return fail("Installed Surge patch not found");
  if ((await stat(file)).size > 32_000_000)
    fail("Patch exceeds the size limit");
  const p = (await ws.read(a.template)).toString("utf8"),
    t = namedTrack(p, a.track),
    fx = chunks(t, "FXCHAIN", 4)[0] ?? fail("Missing instrument chain");
  const chain = loadSurgeState(fx, await readFile(file));
  const output = [
    '<REAPER_PROJECT 0.1 "7" 1',
    "  <TRACK",
    '    NAME "' + a.name + '"',
    chain,
    "  >",
    ">",
    "",
  ].join("\n");
  if (!dry) await ws.writeNew(a.output, output);
  return { project: a.output, track: a.name, source: a.patch, dryRun: dry };
}
