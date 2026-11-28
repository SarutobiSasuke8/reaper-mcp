import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../dist/src/workspace.js";
import { ReaperService } from "../dist/src/service.js";
import { call } from "../dist/src/server.js";
import { songSchema } from "../dist/src/song/model.js";
import { writeRpp } from "../dist/src/rpp/index.js";
import { decodeWav, encodeWav } from "../vendor/lmms-mcp/audio.mjs";

const ws=await Workspace.open(await mkdtemp(path.join(os.tmpdir(),"passage-check-")));
const service=new ReaperService(ws,true);
process.env.REAPER_MCP_ALLOW_WRITES="true";
async function tool(name,args){
  const result=await call(service,name,{mode:"offline",...args});
  assert.ok(!result.isError,result.content[0].text);
  return result.structuredContent.result;
}
const source="passage.rpp", args={source,region:"Chorus 2",track:"Lead",effect:"JS: PassageGain"};
await mkdir(path.join(ws.root,"Effects"));
await ws.writeNew("Effects/PassageGain","desc:PassageGain\n@sample\nspl0*=.5;spl1*=.5;\n");
await ws.writeNew("Effects/Downstream","desc:Downstream\n@sample\nspl0*=.25;spl1*=.25;\n");
const rate=44100;
const tone=f=>Float32Array.from({length:rate*2},(_,i)=>.2*Math.sin(2*Math.PI*f*i/rate));
for(const [name,f] of [["lead",220],["drums",440]]){
  const samples=tone(f);
  await ws.writeNew(name+".wav",encodeWav({sampleRate:rate,channels:[samples,samples]}));
}
const item=name=>({name,kind:"audio",position:0,length:2,file:name+".wav"});
const project=writeRpp(songSchema.parse({tempo:120,tracks:[
  {name:"Lead",volume_db:20*Math.log10(.8),items:[item("lead")],mainSend:false,sends:[{to:2}],fx:[{kind:"JS",name:"PassageGain"},{kind:"JS",name:"Downstream"}]},
  {name:"Drums",items:[item("drums")]},{name:"Bus",volume_db:20*Math.log10(.5)}
],markers:[{id:1,name:"Chorus",position:0,end:.5},{id:2,name:"Chorus",position:1,end:1.75}]}));
await ws.writeNew(source,project);
await tool("reaper_enable_toolset",{name:"editing"});
const run=dryRun=>tool("reaper_run",{capability:"inspect_audition_passage",args,dryRun});
const preview=await run(true);
assert.equal(preview.clips,undefined);
const result=await run(false);
assert.deepEqual(result.trace.map(t=>t.name),["Lead","Bus"]);
assert.equal(result.region.startSeconds,1);
assert.deepEqual(result.overlappingTracks.map(t=>t.name),["Lead","Drums"]);
assert.equal(await readFile(path.join(ws.root,source),"utf8"),project);
const signals={};
for(const [name,file] of Object.entries(result.clips)){
  const wav=decodeWav(await ws.read(file));
  assert.equal(wav.frames,.75*rate);
  signals[name]=wav.channels[0];
}
const input=decodeWav(await ws.read("lead.wav")).channels[0];
const other=decodeWav(await ws.read("drums.wav")).channels[0];
let maximumError=0;
for(let i=0;i<signals.mix.length;i++){
  const sample=input[rate+i], solo=sample*.5*.25*.5*.8;
  const expected={before:sample,after:sample*.5,solo,mix:solo+other[rate+i]};
  for(const [name,value] of Object.entries(expected))
    maximumError=Math.max(maximumError,Math.abs(signals[name][i]-value));
}
assert.ok(maximumError<.0002,JSON.stringify({maximumError,root:ws.root}));
console.log("Passage across two processors and a bus passed",maximumError);
