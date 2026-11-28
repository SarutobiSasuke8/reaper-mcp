import test from "node:test";
import assert from "node:assert/strict";
import { generateVariations, variations } from "../src/lead-variations.js";
test("three bounded answers retain motif attacks and fit the requested scale",()=>{
  const args=variations.schema.parse({motif:[0,1,3].map((beat,i)=>({beat,duration:.5,pitch:60+i*3})),phraseBeats:4,phrases:4,tonic:0,scale:"minor"});
  assert.ok("motif" in args);
  const parts=generateVariations(args);
  assert.equal(new Set(parts.map(p=>JSON.stringify(p.notes))).size,3);
  for(const part of parts){
    for(const beat of [0,4,8,12]) assert.deepEqual(part.notes.find(n=>n.beat===beat),{...args.motif[0],beat});
    for(const [i,n] of part.notes.entries()){
      assert.ok(n.duration>0 && n.beat+n.duration<=(part.notes[i+1]?.beat??16));
      assert.ok([0,2,3,5,7,8,10].includes(n.pitch%12));
    }
  }
  const locked=generateVariations({...args,timing:"follow_motif"});
  for(const part of locked) assert.ok(part.notes.every(n=>args.motif.some(m=>m.beat===n.beat%4)));
  assert.throws(()=>generateVariations({...args,phraseBeats:2}),/bounds/);
});
import { phraseAgainstGroove, readPulse } from "../src/groove-phrasing.js";

test("answers follow the supplied bassline, preserve the opening and rest before each return",()=>{
  const args=variations.schema.parse({motif:[0,.5,1,2,3].map(beat=>({beat,duration:.2,pitch:62})),phraseBeats:4,phrases:2,preserveNotes:3,tonic:2,scale:"phrygian"});
  assert.ok("motif" in args);
  const parts=generateVariations(args);
  const kick=Array.from({length:8},(_,beat)=>({beat,end:beat+.0625}));
  for(const offset of [.25,.5]){
    const bass=kick.map(n=>({beat:n.beat+offset,end:n.beat+offset+.2,pitch:38}));
    const result=phraseAgainstGroove(parts,{kick,bass},4,3);
    for(const from of [0,4]){
      for(const part of result) assert.deepEqual(part.notes.filter(n=>n.beat>=from).slice(0,3),args.motif.slice(0,3).map(n=>({...n,beat:n.beat+from})));
      const answers=result.map(part=>part.notes.filter(n=>n.beat>=from+1.2 && n.beat<from+4));
      assert.ok(answers.every(notes=>notes.length>0));
      assert.ok(answers[0]!.every(n=>bass.some(b=>n.beat===b.beat && n.pitch%12===b.pitch%12)));
      assert.ok(answers[1]!.every(n=>[...bass,...kick].every(b=>n.beat+n.duration<=b.beat || n.beat>=b.end)));
      assert.ok(answers[2]!.every(n=>n.beat+n.duration<=from+3));
    }
  }
});
test("detects pitched bass attacks from an excerpt and rejects silence",()=>{
  const rate=24000, data=new Float32Array(rate*2);
  for(const t of [.625,1.125]){
    for(let i=0;i<2400;i++) data[Math.round(rate*t)+i]=Math.sin(2*Math.PI*110*i/rate)*.5;
  }
  const spans=readPulse({sampleRate:rate,channels:[data]},120,.5,2,false);
  assert.deepEqual(spans.map(s=>[s.beat,s.pitch]),[[.25,45],[1.25,45]]);
  assert.throws(()=>readPulse({sampleRate:rate,channels:[data]},120,0,.5,false),/pulse/);
});
