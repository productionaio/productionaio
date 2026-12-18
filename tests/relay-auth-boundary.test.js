'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const app=fs.readFileSync(path.join(__dirname,'../src/App.jsx'),'utf8');
test('renderer never asks for a relay credential or joins the hosted relay',()=>{
 // 2.0 remote operation is the direct bridge over the tailnet: no hosted
 // relay registration, no join codes, no shared secret in the renderer.
 for(const needle of ['getRelayToken','START_RELAY_BRIDGE','GET_JOIN_CODE',"'connect-relay'",'RELAY.TOKEN','RELAY.WS'])
  assert.equal(app.includes(needle),false,needle);
 assert.ok(app.includes("'connect-remote-bridge'"));
});
