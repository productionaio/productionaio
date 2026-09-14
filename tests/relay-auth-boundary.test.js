'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const app=fs.readFileSync(path.join(__dirname,'../src/App.jsx'),'utf8');
test('real token IPC returns no secret when acquisition throws',async()=>{
 const start=main.indexOf("ipcMain.handle('relay:get-token'");
 const end=main.indexOf('\n});',start)+4;
 let callback;
 vm.runInNewContext(main.slice(start,end),{ipcMain:{handle:(name,fn)=>{callback=fn;}},relayCredential:{getToken:async()=>{throw Error('unavailable');}},safeLog:()=>{}});
 const reply=await callback();assert.equal(reply.token,'');assert.equal(reply.status,'error');
});
test('bridge credential handoff rejects denied, missing and failed IPC instead of using a build secret',async()=>{
 const start=app.indexOf('            const cred = await window.electronAPI?.getRelayToken?.();');
 const end=app.indexOf('            const bridgeData = {',start);
 const run=vm.runInNewContext('(async function(window){'+app.slice(start,end)+'return relayToken;})');
 for(const api of [{getRelayToken:async()=>({token:'',reason:'denied'})},{},{getRelayToken:async()=>{throw Error('IPC failed');}}])await assert.rejects(run({electronAPI:api}));
 assert.equal(await run({electronAPI:{getRelayToken:async()=>({token:'allowed-token'})}}),'allowed-token');
});
