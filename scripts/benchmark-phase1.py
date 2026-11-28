"""Windows native MCP comparison. Run after npm run build, with Python mcp installed.

python scripts/benchmark-phase1.py PATH_TO_PINNED_TWELVETAKE [--trials 5]
"""
import argparse
import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


REPO = Path(__file__).resolve().parents[1]
FIXTURE = REPO / "test/fixtures/phase1-chorus.rpp"
REGION = {"name": "chorus", "occurrence": 2}
PAGE = {"path": "/project/session/tracks", "region": REGION}
BUS = "Vocal parallel"


async def connect(stack, command, args, env):
    streams = await stack.enter_async_context(stdio_client(StdioServerParameters(
        command=str(command), args=list(map(str, args)), env=env)))
    session = await stack.enter_async_context(ClientSession(*streams))
    await session.initialize()
    return session


async def invoke(session, name, args, trace=None, reject=None):
    start = time.perf_counter()
    reply = await asyncio.wait_for(session.call_tool(name, args), timeout=45)
    if trace is not None:
        trace.append({"tool": name, "ms": round(1000 * (time.perf_counter() - start), 1)})
    if reply.isError:
        message = reply.content[0].text
        if reject and reject.lower() in message.lower():
            return
        raise RuntimeError(f"{name}: {message}")
    assert not reject, f"{name} unexpectedly succeeded"
    value = json.loads(reply.content[0].text)
    if value.get("ok") is False:
        raise RuntimeError(f"{name}: {value}")
    return value.get("result", value)


@asynccontextmanager
async def workstation(root, peer=None):
    root.mkdir()
    project = root / FIXTURE.name
    shutil.copyfile(FIXTURE, project)
    bridge = root / "bridge"
    bridge.mkdir()
    profile = root / "profile"
    profile.mkdir()
    ini = profile / "reaper.ini"
    ini.write_text("[REAPER]\nvstpath64=\n[audioconfig]\nmode=4\ndummy_srate=44100\ndummy_blocksize=1024\n")
    env = {**os.environ, "REAPER_MCP_WORKSPACE": str(root),
           "REAPER_MCP_BRIDGE_DIR": str(bridge), "REAPER_MCP_ALLOW_WRITES": "true",
           "REAPER_MCP_AUTOSTART": "false"}
    scripts = [REPO / "bridge/reaper-mcp.lua"]
    if peer:
        scripts.append(peer / "reaper_mcp_bridge.lua")
    launcher = root / "launch.lua"
    launcher.write_text("\n".join(f"dofile({json.dumps(s.as_posix(), ensure_ascii=False)})" for s in scripts), encoding="utf-8")
    proc = subprocess.Popen([os.environ.get("REAPER_PATH", "C:/Program Files/REAPER (x64)/reaper.exe"),
                             "-newinst", "-nosplash", "-cfgfile", str(ini), str(project), str(launcher)],
                            env=env, creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        until = time.monotonic() + 180
        while not (bridge / "heartbeat.json").exists():
            if proc.poll() is not None or time.monotonic() > until:
                raise RuntimeError("Disposable REAPER startup failed")
            await asyncio.sleep(.2)
        async with AsyncExitStack() as stack:
            entry = [REPO / "dist/src/stdio.js"]
            observer = await connect(stack, "node", entry, {**env, "REAPER_MCP_ALLOW_WRITES": "false"})
            if peer:
                session = await connect(stack, sys.executable, [peer / "reaper_mcp_server.py"],
                                        {**env, "REAPER_BRIDGE_DIR": str(profile / "Scripts/mcp_bridge_data")})
            else:
                session = await connect(stack, "node", entry, env)
                await invoke(session, "reaper_enable_toolset", {"name": "editing", "mode": "live"})
            yield session, observer
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=20)


async def snapshot(observer):
    async def get(path):
        return await invoke(observer, "reaper_get", {"mode": "live", "path": path})
    tracks = await get("/tracks")
    sends = [await get(f"/tracks/{t['guid']}/sends") for t in tracks]
    return tracks, sends


def steps(source):
    return [{"capability": "live_add_track", "args": {"name": BUS}},
            {"capability": "live_add_send", "args": {"source": source, "sourceGuid": source,
             "destinationFromStep": 1, "gainDb": 0, "pair": "1/2"}}]


def run(capability, args, dry=False):
    return {"mode": "live", "capability": capability, "args": args, "dryRun": dry}


async def trial(kind, station):
    session, observer = station
    baseline = await snapshot(observer)
    trace = []

    async def call(name, args):
        return await invoke(session, name, args, trace)

    if kind == "ours":
        page = await call("reaper_list", {"mode": "live", **PAGE})
        section = page["region"]
        assert (section["startSeconds"], section["endSeconds"]) == (6, 10)
        assert (section["startBeat"], section["endBeat"]) == (11, 18)
        assert section["startEffectiveBpm"] == 90 and section["tempoChanges"][0]["bpm"] == 120
        source, = [t for t in page["items"] if t["name"] == "Lead vocal" and t["items"]]
        assert source["items"][0]["takeGuid"]
        assert source["sends"][0]["destinationGuid"] == page["items"][2]["guid"]
        assert len(page["items"][2]["receives"]) == 2
        plan = {"steps": steps(source["guid"])}
        preview = await call("reaper_run", run("live_batch", plan, True))
        assert preview["valid"] and preview["steps"][1]["source"] == source["index"]
        assert preview["steps"][1]["destination"] == len(baseline[0])
        assert await snapshot(observer) == baseline
        applied = await call("reaper_run", run("live_batch", {**plan, "previewToken": preview["previewToken"]}))
    else:
        summary = await call("get_project_summary", {})
        chorus = sorted((r for r in summary["regions"] if r["name"].lower() == "chorus"), key=lambda r: r["start"])[1]
        assert (chorus["start"], chorus["end"]) == (6, 10)
        matches = []
        for track in summary["tracks"]:
            if track["name"] == "Lead vocal":
                data = await call("get_track_items", {"track_index": track["index"]})
                if any(i["position"] < chorus["end"] and i["position"] + i["length"] > chorus["start"] for i in data["items"]):
                    matches.append(track["index"])
        source_index, = matches
        # Client can describe this plan. create_bus itself has no dry-run argument.
        await call("create_bus", {"name": BUS, "source_track_indices": [source_index]})
    tracks, sends = await snapshot(observer)
    assert tracks[:-1] == baseline[0] and tracks[-1]["name"] == BUS
    assert sends[0] == baseline[1][0] and sends[1][:-1] == baseline[1][1]
    send = sends[1][-1]
    assert send["destinationGuid"] == tracks[-1]["guid"] and send["gain"] == 1
    assert send["destinationChannel"] == 0 and send["sourceChannel"] == 0 and send["mode"] == 0
    assert sends[2:] == [[], []]
    if kind == "ours":
        await call("reaper_run", run("live_revert_batch", {"undoToken": applied["undoToken"]}))
    else:
        await call("undo", {})
    assert await snapshot(observer) == baseline
    return {"calls": trace, "mcpMs": round(sum(c["ms"] for c in trace), 1),
            "nativePreview": kind == "ours", "midiFlags": send["midiFlags"]}


async def guard_tests(station):
    session, observer = station
    get = lambda region: {"mode": "live", **PAGE, "region": region}
    await invoke(session, "reaper_list", get({"name": "Chorus"}), reject="ambiguous")
    inferred = await invoke(session, "reaper_list", get({"name": "Chorus 2"}))
    assert inferred["region"]["startSeconds"] == 6
    await invoke(session, "reaper_list", get({"name": "Missing section"}), reject="no region")
    await invoke(session, "reaper_list", get({"name": "Chorus", "occurrence": 3}), reject="occurrence")
    page = await invoke(session, "reaper_list", get(REGION))
    plan = {"steps": steps(page["items"][1]["guid"])}
    preview = await invoke(session, "reaper_run", run("live_batch", plan, True))
    changed = {"steps": steps(page["items"][0]["guid"]), "previewToken": preview["previewToken"]}
    await invoke(session, "reaper_run", run("live_batch", changed), reject="preview")
    await invoke(session, "reaper_run", run("live_add_marker", {"name": "Chorus 2", "beat": 20, "endBeat": 24}))
    literal = await invoke(session, "reaper_list", get({"name": "Chorus 2"}))
    assert literal["region"]["startBeat"] == 20
    await invoke(session, "reaper_run", run("live_batch", {**plan, "previewToken": preview["previewToken"]}), reject="changed")
    assert len((await snapshot(observer))[0]) == 3


async def main(peer, trials):
    root = Path(tempfile.mkdtemp(prefix="reaper-phase1-"))
    print(f"Benchmark directory: {root}", flush=True)
    report = {"fixtureSha256": hashlib.sha256(FIXTURE.read_bytes()).hexdigest(), "trials": []}
    async with workstation(root / "ours") as ours, workstation(root / "peer", peer) as theirs:
        for i in range(trials):
            order = [("ours", ours), ("TwelveTake", theirs)]
            for kind, station in (order if i % 2 == 0 else reversed(order)):
                result = await trial(kind, station)
                report["trials"].append({"server": kind, **result})
                print(kind, result, flush=True)
        await guard_tests(ours)
    (root / "results.json").write_text(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("peer", type=Path)
    parser.add_argument("--trials", type=int, default=5)
    args = parser.parse_args()
    if args.trials < 1:
        parser.error("trials must be positive")
    asyncio.run(main(args.peer.resolve(), args.trials))
