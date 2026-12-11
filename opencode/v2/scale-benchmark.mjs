#!/usr/bin/env node
// Synthetic scale and incremental-refresh measurement, not a real-repository quality claim.
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { ApexIndex } from './engine/index.mjs';
import { configFromEnv } from './engine/inference.mjs';
const count=Number(process.argv[2]??500);if(!Number.isInteger(count)||count<100||count>1500)throw new Error('Use 100–1500 synthetic files');
const temp=await mkdtemp(path.join(os.tmpdir(),'apex-scale-')),root=path.join(temp,'repo');let index;
try{
  await mkdir(root);execFileSync('git',['init','-q',root]);
  for(let i=0;i<count;i++){const name=String(i).padStart(4,'0'),dir=path.join(root,'modules',name);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'service.ts'),`export function service${name}(input: string) {\n  if (!input) throw new Error("E_SERVICE_${name}(403)");\n  return input.trim();\n}\n`);}
  const cfg=configFromEnv({APEX_V2_AUTO:'0',APEX_V2_SEMANTIC:'1'});let t=performance.now();index=await ApexIndex.open(root,cfg,{cacheDir:path.join(temp,'cache')});const cold=await index.refresh(),coldMs=performance.now()-t;assert.equal(cold.files,count);assert.equal(cold.semantic,'ready');
  t=performance.now();const warm=await index.refresh(),warmMs=performance.now()-t;assert.equal(warm.changed,0);
  const samples=[];for(let n=0;n<12;n++){const id=String(Math.floor((count-1)*n/11)).padStart(4,'0'),prefix=`modules/${id}`,expected=`${prefix}/service.ts`;for(const [mode,query] of [['symbol',`service${id}`],['literal',`E_SERVICE_${id}(403)`],['lexical',`service${id}`]]){t=performance.now();const r=await index.search({query,mode,prefix,limit:3});samples.push({mode,hit:r.results[0]?.path===expected,ms:performance.now()-t});}}
  const rel='modules/0000/service.ts';await writeFile(path.join(root,rel),'export function updatedService() { return "updated"; }\n');index.db.prepare('INSERT OR IGNORE INTO dirty VALUES(?)').run(rel);t=performance.now();const updated=await index.refresh({full:false}),incrementalMs=performance.now()-t;assert.equal(updated.changed,1);assert.equal(updated.refreshKind,'incremental');assert.equal((await index.search({query:'updatedService',mode:'symbol'})).results[0]?.path,rel);assert.equal((await index.search({query:'service0000',mode:'symbol'})).results.length,0);assert.ok(samples.every(s=>s.hit));
  const metrics=['symbol','literal','lexical'].map(mode=>{const a=samples.filter(s=>s.mode===mode),times=a.map(s=>s.ms).sort((x,y)=>x-y);return {mode,hit1:a.filter(s=>s.hit).length/a.length,p50Ms:times[Math.ceil(times.length*.5)-1],p95Ms:times[Math.ceil(times.length*.95)-1]};});
  console.log(JSON.stringify({corpus:'synthetic scale, scoped queries',node:process.version,files:cold.files,chunks:cold.chunks,symbols:cold.symbols,edges:cold.edges,coldMs,warmMs,incrementalMs,changed:updated.changed,refreshKind:updated.refreshKind,rssBytes:process.memoryUsage().rss,metrics,note:'Incremental test injects a durable dirty path explicitly; real watcher behavior is covered by regression tests. Compiler graph is rebuilt after source mutation.'},null,2));
}finally{await index?.close();await rm(temp,{recursive:true,force:true});}
