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
