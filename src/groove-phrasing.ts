import { z } from "zod";
import { decodeWav } from "./audio.js";
import { ToolError } from "./errors.js";
import type { Workspace } from "./workspace.js";

export const grooveSchema = z.object({
  kickFile:z.string().min(1), bassFile:z.string().min(1),
  bpm:z.number().min(40).max(300), startSeconds:z.number().nonnegative().default(0),
}).strict();
type Span = {beat:number; end:number; pitch?:number; confidence?:number; onsetStrength?:number};
type Note = {beat:number;duration:number;pitch:number;velocity:number;channel:number};
type Part = {name:string;lengthBeats:number;notes:Note[]};

// Use periodicity only when a bass pulse contains enough cycles to resolve a note.
function bassPitch(samples:Float32Array,start:number,stop:number,rate:number):{pitch:number;confidence:number}|undefined {
  const stride=Math.max(1,Math.floor(rate/6000));
  const signal:number[]=[];
  for(let i=start;i<stop;i+=stride) signal.push(samples[i]!);
  const hz=rate/stride;
  const scores:number[]=[];
  const maxLag=Math.min(Math.floor(hz/27),Math.floor(signal.length/2));
  for(let lag=Math.max(1,Math.floor(hz/330));lag<=maxLag;lag++){
    let xy=0,xx=0,yy=0;
    for(let i=lag;i<signal.length;i++){
      const x=signal[i]!,y=signal[i-lag]!;
      xy+=x*y; xx+=x*x; yy+=y*y;
    }
    scores[lag]=xy/Math.sqrt(xx*yy || 1);
    const previous=scores[lag-1];
    if(previous!==undefined && previous>.88 && previous>scores[lag-2]! && previous>=scores[lag]!)
      return {pitch:Math.round(69+12*Math.log2(hz/(lag-1)/440)),confidence:Math.min(1,previous)};
  }
  return undefined;
}

// Measure energy envelopes on a straight sixteenth grid using 16 windows per cell.
// The kick detector uses low-frequency energy to reject hats on a drum stem.
export function readPulse(audio:{sampleRate:number;channels:Float32Array[]}, bpm:number, start:number, beats:number, kick:boolean):Span[] {
  const samplesPerBeat=audio.sampleRate*60/bpm;
  const origin=Math.round(start*audio.sampleRate);
  const end=origin+Math.round(beats*samplesPerBeat);
  if(end>audio.channels[0]!.length+1) throw new ToolError("invalid_section","Both stems must cover the complete lead passage");
  const energy:number[]=[];
  const alpha=1-Math.exp(-2*Math.PI*110/audio.sampleRate);
  const low=audio.channels.map(()=>0);
  for(let bin=0;bin<Math.ceil(beats*64);bin++){
    const a=origin+Math.round(bin*samplesPerBeat/64);
    const b=Math.min(end,audio.channels[0]!.length,origin+Math.round((bin+1)*samplesPerBeat/64));
    let power=0;
    for(let i=a;i<b;i++) for(const [c,ch] of audio.channels.entries()){
      const sample=ch[i]!;
      low[c]=low[c]!+alpha*(sample-low[c]!);
      power+=(kick?low[c]!:sample)**2;
    }
    energy.push(Math.sqrt(power/Math.max(1,(b-a)*audio.channels.length)));
  }
  const peak=energy.reduce((a,b)=>Math.max(a,b),0);
  const hits:Span[]=[];
  for(let i=0;i<energy.length;i+=16){
    const attack=Math.max(...energy.slice(i,i+8));
    const before=i?Math.min(...energy.slice(i-2,i)):0;
    if(attack<1e-5 || attack<peak*(kick?.42:.12) || attack<before*1.65) continue;
    let tail=i+4;
    if(!kick) {
      while(tail<energy.length && energy[tail]!>attack*.085) tail++;
    }
    const onset=i/64;
    const next=origin+Math.round(onset*samplesPerBeat);
    const stop=Math.min(end,audio.channels[0]!.length,next+Math.round(Math.min(.25,(tail-i)/64)*samplesPerBeat));
    const pitch=kick?undefined:bassPitch(audio.channels[0]!, next, stop, audio.sampleRate);
    hits.push({beat:onset,end:Math.min(beats,tail/64),onsetStrength:attack/peak,...pitch});
  }
  if(!hits.length) throw new ToolError("groove_unresolved","No clear pulse found in the selected stem passage");
  return hits;
}

export async function measureGroove(ws:Workspace, args:z.infer<typeof grooveSchema>, beats:number) {
  const pulse=async(file:string,kick:boolean)=>readPulse(decodeWav(await ws.read(file,64_000_000)),args.bpm,args.startSeconds,beats,kick);
  return {kick:await pulse(args.kickFile,true),bass:await pulse(args.bassFile,false)};
}

export function phraseAgainstGroove(parts:Part[], groove:{kick:Span[];bass:Span[]}, phraseBeats:number, preserve:number):Part[] {
  const occupied=[...groove.kick,...groove.bass].sort((a,b)=>a.beat-b.beat);
  return parts.map((part,style)=>{
    const notes:Note[]=[];
    for(let from=0;from<part.lengthBeats;from+=phraseBeats){
      const end=from+phraseBeats;
      const motif=part.notes.filter(n=>n.beat>=from && n.beat<end);
      const head=motif.slice(0,preserve), answer=motif.slice(preserve);
      notes.push(...head);
      const last=head.at(-1);
      let cursor=last?last.beat+last.duration:from;
      const limit=style===2?end-1:end;
      if(cursor>limit) throw new ToolError("invalid_motif","The locked opening overlaps the requested final beat of silence");
      let slots:Span[];
      if(style===1){
        slots=[];
        let free=cursor;
        for(const span of occupied){
          if(span.end<=free) continue;
          const next=Math.min(limit,span.beat);
          // Use a straight 32nd subdivision after the kick transient.
          const attack=Math.ceil((free-1e-8)*8)/8;
          if(next-attack>=.10) slots.push({beat:attack,end:next});
          free=Math.max(free,span.end);
          if(free>=limit) break;
        }
        const attack=Math.ceil((free-1e-8)*8)/8;
        if(limit-attack>=.10) slots.push({beat:attack,end:limit});
      } else slots=style===0?groove.bass:groove.kick;
      let written=0;
      for(const [i,slot] of slots.entries()){
        if(slot.beat<cursor-1e-8 || slot.beat>=limit) continue;
        const n=answer[written%answer.length];
        if(!n) break;
        const stop=Math.min(limit,slots[i+1]?.beat??limit,style===2?limit:slot.end);
        const duration=Math.min(n.duration,stop-slot.beat);
        if(duration<=0) continue;
        let pitch=n.pitch;
        if(style===0 && slot.pitch!==undefined){
          const octave=Math.round((n.pitch-slot.pitch)/12);
          pitch=slot.pitch+12*Math.max(Math.ceil(-slot.pitch/12),Math.min(Math.floor((127-slot.pitch)/12),octave));
        }
        notes.push({...n,beat:slot.beat,duration,pitch});
        written++;
        cursor=slot.beat+(style===0?.45:style===1?.48:.98);
      }
      if(!written) throw new ToolError("groove_unresolved","No playable answer fits this phrase; shorten the locked opening or choose another passage");
    }
    if(notes.length>2048) throw new ToolError("limit","Shorten the passage to fit the MIDI insertion limit");
    return {name:["Bass Double","In the Gaps","Leave a Beat"][style]!,lengthBeats:part.lengthBeats,notes};
  });
}
