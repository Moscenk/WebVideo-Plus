#!/usr/bin/env node
// Behavioural test for the lazy H.265 capability probe.
// The panel must not probe HEVC while H.264 is selected, must issue exactly one POST after the
// user switches to H.265, and must accept a reply that arrives late (the effect must not cancel
// its own in-flight request -- the regression this test exists to pin down).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source=fs.readFileSync(path.join(root,'browser','export-component.js'),'utf8');

// Extract the pure decision helper and evaluate it standalone.
const start=source.indexOf('function hevcProbeStep(');
assert.ok(start>0,'export-component.js must expose the hevcProbeStep decision helper');
let depth=0,end=-1;
for(let i=source.indexOf('{',start);i<source.length;i++){
  if(source[i]==='{')depth++;
  else if(source[i]==='}'){depth--;if(depth===0){end=i+1;break;}}
}
const context={};
vm.createContext(context);
vm.runInContext(source.slice(start,end),context,{filename:'hevcProbeStep'});
const step=context.hevcProbeStep;
assert.equal(typeof step,'function');

const idle={key:null,codec:null,error:null,inFlight:false};
const env=(patch)=>Object.assign({opened:true,connected:true,videoCodec:'h264',mode:'recommended'},patch);

// 1. Opening the export panel on the default H.264 selection must not ask for H.265.
{
  const result=step(idle,env({videoCodec:'h264'}));
  assert.equal(result.start,null,'opening the panel on H.264 must not probe H.265');
  assert.equal(result.state.inFlight,false);
}
// ... and it must stay quiet while the panel is closed, or before the service answers.
{
  assert.equal(step(idle,env({opened:false,videoCodec:'hevc'})).start,null,'a closed panel must not probe');
  assert.equal(step(idle,env({connected:false,videoCodec:'hevc'})).start,null,'an unconnected panel must not probe');
}
// 2. Selecting H.265 starts exactly one probe.
{
  const first=step(idle,env({videoCodec:'hevc'}));
  assert.ok(first.start,'selecting H.265 must start a probe');
  assert.equal(first.start.mode,'recommended');
  assert.equal(first.state.inFlight,true);

  // Re-running the effect while the request is still in flight must NOT start a second one.
  const again=step(first.state,env({videoCodec:'hevc'}));
  assert.equal(again.start,null,'an in-flight probe must not be restarted (this was the stuck "probing" bug)');
  assert.equal(again.state.inFlight,true);
}
// 3. A reply that arrives late is still accepted, and nothing re-probes afterwards.
{
  const pending=step(idle,env({videoCodec:'hevc'})).state;
  // simulate the component re-rendering (new scope, same ref contents) before the reply lands
  const afterRerender=step(pending,env({videoCodec:'hevc'}));
  assert.equal(afterRerender.start,null);

  const settled={key:pending.key,codec:'hevc_nvenc',error:null,inFlight:false};
  const shown=step(settled,env({videoCodec:'hevc'}));
  assert.equal(shown.start,null,'a resolved probe must not repeat');
  assert.equal(shown.state.codec,'hevc_nvenc','the recommended HEVC encoder must be shown after the reply');
}
// 4. A specific encoder answer survives, and switching back to H.264 clears it.
{
  const settled={key:'quality',codec:'hevc_qsv',error:null,inFlight:false};
  assert.equal(step(settled,env({videoCodec:'hevc',mode:'quality'})).state.codec,'hevc_qsv');
  const cleared=step(settled,env({videoCodec:'h264',mode:'quality'}));
  assert.equal(cleared.state.codec,null,'switching back to H.264 must drop the H.265 answer');
  assert.equal(cleared.state.key,null);
}
// 5. Changing the quality mode re-probes once for the new mode.
{
  const settled={key:'recommended',codec:'hevc_nvenc',error:null,inFlight:false};
  const next=step(settled,env({videoCodec:'hevc',mode:'quality'}));
  assert.ok(next.start,'a different quality mode must probe again');
  assert.equal(next.start.key,'quality');
}
// 6. The source must actually POST JSON, and must not depend on its own probe state.
{
  const probeCall=source.match(/call\('\/api\/codec-probe'[^)]*\)/);
  assert.ok(probeCall,'the panel must call /api/codec-probe');
  assert.ok(probeCall[0].includes('{videoCodec:' ),'the probe must send a JSON body with videoCodec: '+probeCall[0]);
  assert.ok(probeCall[0].includes('mode:'),'the probe must send mode in the JSON body');
  assert.ok(!source.includes('/api/codec-probe?'),'the probe must not put its parameters in the query string');
  assert.ok(!source.includes("'/api/codec-probe',undefined"),'the probe must not be sent as a bodyless GET');

  const deps=source.match(/\},\[opened,connection,settings\.videoCodec,settings\.gpuRawMode\]\);/);
  assert.ok(deps,'the probe effect must depend only on inputs, never on its own state');
  assert.ok(!/\},[^\]]*(?<![A-Za-z0-9_$])hevcProbe(?![A-Za-z0-9_$])[^\]]*\]\);/.test(source),'the probe effect must not depend on the hevcProbe state, or it cancels its own request');
}
console.log('H.265 lazy probe behaviour checks passed.');
