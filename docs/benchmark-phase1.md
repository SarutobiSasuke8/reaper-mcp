# Second chorus routing benchmark

On 28 November 2026, both servers found the intended lead vocal, added a parallel bus and stereo send at unity gain, preserved the shared reverb sends, and restored the original tracks and sends with one undo. REAPER MCP validated the proposed route before applying it and rejected an intervening project edit in a separate guard test.

| Measured workflow | REAPER MCP, Phase 1 | TwelveTake 1.11.0 |
|---|---:|---:|
| Correct lookup, route and undo | 5/5 | 5/5 |
| Producer-facing MCP calls per trial | 4 | 5 |
| Median cumulative MCP time | 220.6 ms | 252.5 ms |
| Range | 207.0–252.4 ms | 249.5–339.8 ms |
| Preview before apply | Bridge validates source, planned bus, channels and gain against the project | Client infers the plan from reads. The tested `create_bus` tool applies directly |
| Send MIDI behaviour observed in REAPER | Disabled, flags 31 | Default all channels, flags 0 |

## Brief and measurements

Find the lead vocal with an item overlapping the second chorus. Preview a new parallel bus and post-fader stereo send, apply it, then undo it. The routing change covers the whole track. The [stock project](../test/fixtures/phase1-chorus.rpp) has two regions named Chorus, a point marker named Chorus 2, two tracks named Lead vocal, and a shared return. The target region spans 6–10 seconds and quarter notes 11–18. Tempo changes from 90 to 120 BPM inside the region. One clip ends at its start and the other overlaps it.

REAPER MCP used a region-scoped track page, a batch preview, a guarded apply and a guarded undo. TwelveTake used its combined project summary, an item read for each candidate, its dedicated bus tool, and undo. A separate read-only MCP client checked track and send state before and after application and undo. It also checked immutability across the REAPER MCP preview. The peer's returned send used the same audio routing with a different MIDI default.

Five warm trials per server ran on one Windows x64 workstation, build 26200, using REAPER 7.86, Node 22.22.1, and Python 3.12.10 with the Python MCP SDK 1.30.0. Each server had a separate native instance, profile and copy of the fixture. Both remained open across trials. Server order alternated. Timings sum the scripted client calls and exclude launch, setup and observer checks. These numbers describe this fixture and machine. They do not measure agent reasoning, listening quality, or clean-install performance. [Per-call results](benchmark-phase1-results.json) · [Pinned TwelveTake source](https://github.com/TwelveTake-Studios/reaper-mcp/tree/3718e0158db96ca59aa9b5c982417770368bde0e)

## Reproduce

Build this checkout with `npm ci` and `npm run build`. On Windows with REAPER installed, unpack the pinned TwelveTake source and install its requirements into a Python 3.12 environment. From this checkout, run the following with that environment's interpreter.

```powershell
python scripts/benchmark-phase1.py C:/path/to/pinned-TwelveTake --trials 5
```

The runner prints its temporary evidence directory and writes `results.json` there after all trials and guard checks pass. Set `REAPER_PATH` for a non-default installation.
