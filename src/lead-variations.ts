import { z } from "zod";
import { ToolError } from "./errors.js";

import { TRACK_GUID, type LiveBridge } from "./live.js";

import type { Workspace } from "./workspace.js";
import { grooveSchema, measureGroove, phraseAgainstGroove } from "./groove-phrasing.js";

const note = z.object({
  beat: z.number().nonnegative(), duration: z.number().positive(),
  pitch: z.number().int().min(0).max(127), velocity: z.number().int().min(1).max(127).default(96),
  channel: z.number().int().min(0).max(15).default(0),
}).strict();
const fromNotes = z.object({
    motif: z.array(note).min(2).max(64), phraseBeats: z.number().positive().max(64),
    phrases: z.number().int().min(1).max(16).default(1), preserveNotes: z.number().int().min(0).max(63).default(1),
    groove: grooveSchema.optional().describe("Straight fixed-tempo passage from aligned workspace kick/drum and bass WAVs. Produces bass doubles, gap answers and a final beat of space per phrase."),
    timing: z.enum(["develop","follow_motif"]).default("develop").describe("Use follow_motif to retain source attacks in all three answers without adding subdivisions"),
    tonic: z.number().int().min(0).max(11), scale: z.enum(["minor","phrygian","dorian","major"]),
  }).strict();
export const takeSource=z.object({trackGuid:z.string().regex(new RegExp("^"+TRACK_GUID+"$")),item:z.number().int().nonnegative(),takeGuid:z.string().regex(new RegExp("^"+TRACK_GUID+"$"))}).strict();
const fromTake=fromNotes.omit({motif:true}).extend({source:takeSource});
export const variations = {
  name: "generate_lead_variations", toolset: "editing", modes: ["offline", "live"],
  description: "Develop a monophonic MIDI motif into three editable lead parts: descending syncopation, ascending runs and a spacious answer. Notes use clip-relative quarter-note beats. Supply motif notes directly or read an existing live item using source {trackGuid,item,takeGuid}. Each result can be inserted with live_insert_midi by adding track and startBeat. preserveNotes locks the opening of each phrase. tonic is a MIDI pitch class (C=0).",
  schema: z.union([fromNotes,fromTake]),
};

const intervals = {minor:[0,2,3,5,7,8,10],phrygian:[0,1,3,5,7,8,10],dorian:[0,2,3,5,7,9,10],major:[0,2,4,5,7,9,11]};
export function generateVariations(args: z.infer<typeof fromNotes>) {
  const {phraseBeats, phrases, preserveNotes} = args;
  const motif = [...args.motif].sort((a,b) => a.beat-b.beat);
  if (preserveNotes >= motif.length) throw new ToolError("invalid_input","Leave at least one note available for variation");
  if (motif.some((n,i) => n.beat+n.duration > (motif[i+1]?.beat ?? phraseBeats)+1e-8))
    throw new ToolError("invalid_input","Use a monophonic motif inside the phrase bounds");
  const pitches = Array.from({length:128},(_,i)=>i).filter(p=>intervals[args.scale].includes((p-args.tonic+12)%12));
  return ["Undertow","Ascent","Afterimage"].map((name,style) => {
    const notes: z.infer<typeof note>[] = [];
    for (let phrase=0; phrase<phrases; phrase++) {
      for (const [i,n] of motif.entries()) {
        const beat=phrase*phraseBeats+n.beat;
        if (i<preserveNotes) { notes.push({...n,beat}); continue; }
        const j=i-preserveNotes;
        const base=pitches.reduce((best,p,k)=>Math.abs(p-n.pitch)<Math.abs(pitches[best]!-n.pitch)?k:best,0);
        const degree=(delta:number)=>pitches[Math.max(0,Math.min(pitches.length-1,base+delta))]!;
        const space=(motif[i+1]?.beat ?? phraseBeats)-n.beat;
        if (style===0) {
          const offset=args.timing==="develop" && j%2===0 && space>=.5 ? .25 : 0;
          notes.push({...n,beat:beat+offset,duration:Math.min(n.duration,.70*(space-offset)),pitch:degree(-1-(j+phrase)%3)});
        } else if (style===1) {
          const rise=(j+phrase)%5;
          if (args.timing==="follow_motif" || space<.5) {
            notes.push({...n,beat,pitch:degree(rise)});
            continue;
          }
          const step=space>=1 ? .5 : .25;
          notes.push({...n,beat,duration:.82*step,pitch:degree(rise)},
            {...n,beat:beat+step,duration:Math.min(n.duration,space-step)*.86,pitch:degree(rise+2),velocity:Math.max(1,n.velocity-9)});
        } else if (j%2===0) {
          const next=motif[i+2]?.beat ?? phraseBeats;
          notes.push({...n,beat,duration:Math.min(next-n.beat,1.8)*.88,pitch:degree(phrase%2===0?3:0)});
        }
      }
    }
    return {name,lengthBeats:phrases*phraseBeats,notes};
  });
}

export async function readPhraseTake(source:z.infer<typeof takeSource>,bridge?:LiveBridge){
  if(!bridge) throw new ToolError("unsupported_offline","Reading a take requires live mode");
  const path=`/tracks/${source.trackGuid}/items/${source.item}`;
  const item=await bridge.request("get",{path});
  if (!item.value.isMidi || item.value.looped || item.value.takeGuid!==source.takeGuid)
    throw new ToolError("take_identity","Read the identity of an unlooped MIDI take");
  const events=await bridge.request("get",{path:path+"/notes"});
  if (item.project!==events.project || item.revision!==events.revision)
    throw new ToolError("source_changed","The project changed while reading the motif");
  const notes=z.array(z.object({muted:z.boolean(),pitch:z.number(),velocity:z.number(),channel:z.number(),startBeat:z.number(),endBeat:z.number()})).parse(events.value);
  const start=item.value.startBeat, end=start+item.value.lengthBeats;
  const motif=notes.filter(n=>!n.muted && n.startBeat<end && n.endBeat>start).map(n=>({
    pitch:n.pitch,velocity:n.velocity,channel:n.channel,beat:Math.max(0,n.startBeat-start),
    duration:Math.min(end,n.endBeat)-Math.max(start,n.startBeat),
  }));
  return {motif,startBeat:start,project:item.project,revision:item.revision};
}
async function resolveMotif(args:z.infer<typeof variations.schema>,bridge?:LiveBridge){
  if("motif" in args)return args;
  const {source,...settings}=args;
  return fromNotes.parse({...settings,motif:(await readPhraseTake(source,bridge)).motif});
}

export async function planLeadVariations(args:z.infer<typeof variations.schema>,bridge?:LiveBridge,workspace?:Workspace){
  const input=await resolveMotif(args,bridge);
  if(!input.groove) return generateVariations(input);
  if(!workspace) throw new ToolError("workspace_required","Provide a workspace for the groove stems");
  if(!Number.isInteger(input.phraseBeats) || input.phraseBeats<=1)
    throw new ToolError("invalid_section","Use a whole number of beats greater than one for each groove phrase");
  const parts=generateVariations({...input,timing:"follow_motif",phrases:input.phrases});
  const groove=await measureGroove(workspace,input.groove,input.phrases*input.phraseBeats);
  return phraseAgainstGroove(parts,groove,input.phraseBeats,input.preserveNotes);
}
