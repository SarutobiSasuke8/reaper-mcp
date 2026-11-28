import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { withSavedProject } from "./saved-session.js";
import { ToolError } from "./errors.js";
import { verifyMix } from "./render-worker.js";
import { savedProjectBytes } from "./candidate.js";
import { digest } from "./render-job.js";

const label=z.string().min(1).max(200);
export const passageCapability={
  name:"inspect_audition_passage",toolset:"editing",modes:["offline","live"],
  description:"Inspect a named region in a saved workspace RPP. Returns overlapping takes, mute/solo state and a track's downstream FX, sends, folder buses and master chain. Select a track by exact name or GUID and optionally a serial track effect by name, GUID or zero-based slot. Dry run inspects; apply renders full mix, solo-in-place and before/after track stems as stereo WAVs at session gain.",
  schema:z.object({source:z.string().min(1).regex(/\.rpp$/i),region:label,occurrence:z.number().int().positive().optional(),
    sourceSha256:z.string().regex(/^[0-9a-f]{64}$/).optional(),track:z.union([label,z.number().int().nonnegative()]).optional(),effect:z.union([label,z.number().int().nonnegative()]).optional()}).strict()
    .refine(a=>a.effect===undefined || a.track!==undefined,"An effect needs a track"),
};
const fx=z.object({index:z.number(),guid:z.string(),name:z.string(),enabled:z.boolean()});
const track=z.object({index:z.number(),guid:z.string(),name:z.string(),mute:z.boolean(),solo:z.boolean(),
  mainSend:z.boolean(),parentGuid:z.string(),hardwareSendCount:z.number(),fx:z.array(fx),
  sends:z.array(z.object({destinationGuid:z.string(),muted:z.boolean()}).passthrough()),
  items:z.array(z.object({takeName:z.string(),guid:z.string(),takeGuid:z.string(),muted:z.boolean(),isMidi:z.boolean()}).passthrough())});
const page=z.object({total:z.number(),region:z.object({name:z.string(),startSeconds:z.number(),endSeconds:z.number()}).passthrough(),items:z.array(track)});
type Track=z.infer<typeof track>;

function unique<T extends {name:string;guid:string;index:number}>(items:T[],query:string|number,kind:string):T {
  const matches=items.filter(x=>typeof query==="number"?x.index===query:x.guid===query || x.name.toLowerCase()===query.toLowerCase());
  if(matches.length!==1) throw new ToolError("identity",matches.length?`Ambiguous ${kind}; select by GUID`:`No matching ${kind}; inspect the passage first`);
  return matches[0]!;
}

export function downstream(tracks:Track[],source:Track){
  const byId=new Map(tracks.map(t=>[t.guid,t]));
  const seen=new Set<string>();
  const chain=[];
  const queue=[source];
  while(queue.length){
    const t=queue.pop()!;
    if(seen.has(t.guid)) continue;
    seen.add(t.guid);
    const {items,...node}=t;
    const destination=(id:string)=>id==="master"?"Master":byId.get(id)?.name;
    chain.push({...node,mainOutput:t.mainSend?destination(t.parentGuid):null,
      sends:t.sends.map(send=>({...send,destination:destination(send.destinationGuid)}))});
    const destinations=t.sends.map(s=>s.destinationGuid);
    if(t.mainSend) destinations.push(t.parentGuid);
    for(const id of destinations){
      const next=byId.get(id);
      if(next && !seen.has(id)) queue.push(next);
    }
  }
  return chain;
}

async function excerpt(input:string,output:string,start:number,end:number){
  const {frames,dataOffset}=await verifyMix(input,end);
  const first=Math.round(start*44100);
  const bytes=(frames-first)*6;
  if(bytes<=0) throw new ToolError("invalid_section","Region contains no rendered frames");
  const header=Buffer.alloc(44);
  header.write("RIFF");header.writeUInt32LE(36+bytes,4);header.write("WAVEfmt ",8);header.writeUInt32LE(16,16);
  header.writeUInt16LE(1,20);header.writeUInt16LE(2,22);header.writeUInt32LE(44100,24);header.writeUInt32LE(264600,28);
  header.writeUInt16LE(6,32);header.writeUInt16LE(24,34);header.write("data",36);header.writeUInt32LE(bytes,40);
  await writeFile(output,header,{flag:"wx"});
  await pipeline(createReadStream(input,{start:dataOffset+first*6,end:dataOffset+frames*6-1}),createWriteStream(output,{flags:"a"}));
  return frames-first;
}

export async function inspectPassage(ws:Workspace,args:z.infer<typeof passageCapability.schema>,dry:boolean){
  const fingerprint=digest(await savedProjectBytes(ws,args.source));
  if(args.sourceSha256 && args.sourceSha256!==fingerprint) throw new ToolError("source_changed","Inspect the changed project again");
  return withSavedProject(ws,args.source,async bridge=>{
    const tracks:Track[]=[];
    const regionQuery={name:args.region,occurrence:args.occurrence};
    let region:z.infer<typeof page>["region"];
    let total:number;
    do {
      const p=page.parse(await bridge.list("/project/session/tracks",tracks.length,8,regionQuery));
      tracks.push(...p.items);region=p.region;total=p.total;
      if(!p.items.length && tracks.length<total) throw new ToolError("incomplete_page","Track page ended early");
    }while(tracks.length<total);
    const selected=args.track!==undefined?unique(tracks,args.track,"track"):undefined;
    const effect=selected && args.effect!==undefined?unique(selected.fx,args.effect,"effect"):undefined;
    const inspection={source:args.source,sourceSha256:fingerprint,region,
      overlappingTracks:tracks.filter(t=>t.items.length).map(({name,guid,mute,solo,items})=>({name,guid,mute,solo,items})),
      soloedTracks:tracks.filter(t=>t.solo).map(t=>t.guid),
      trace:selected?downstream(tracks,selected):undefined,masterFx:await bridge.get("/project/master/fx"),effect};
    if(!selected || dry) return inspection;
    await bridge.mutate("passage_listen",{track:selected.guid,fx:effect?.index,fxGuid:effect?.guid,finish:region.endSeconds},false,600000);
    if(digest(await savedProjectBytes(ws,args.source))!==fingerprint) throw new ToolError("source_changed","Saved project changed while rendering");
    const folder=await mkdtemp(path.join(ws.root,"passage-"));
    try {
      const clips:Record<string,string>={};
      let frames=0;
      for(const name of effect?["mix","solo","before","after"]:["mix","solo"]){
        const file=name+".wav";
        const length=await excerpt(path.join(path.dirname(bridge.directory),file),path.join(folder,file),region.startSeconds,region.endSeconds);
        if(frames && length!==frames) throw new ToolError("unaligned_audio","Passage renders have different lengths");
        frames=length;clips[name]=path.basename(folder)+"/"+file;
      }
      return {...inspection,clips,frames,sampleRate:44100};
    }catch(error){
      await rm(folder,{recursive:true,force:true});
      throw error;
    }
  });
}
