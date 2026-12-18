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
test('renderer never asks for a relay credential or joins the hosted relay',()=>{
 // 2.0 remote operation is the direct bridge over the tailnet: no hosted
 // relay registration, no join codes, no shared secret in the renderer.
 for(const needle of ['getRelayToken','START_RELAY_BRIDGE','GET_JOIN_CODE',"'connect-relay'",'RELAY.TOKEN','RELAY.WS'])
  assert.equal(app.includes(needle),false,needle);
 assert.ok(app.includes("'connect-remote-bridge'"));
});
