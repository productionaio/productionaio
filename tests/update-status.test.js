'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const updates=require('../src/update-status');
const source=fs.readFileSync(require('node:path').join(__dirname,'../main.js'),'utf8');
function handler({version='1.4.21-beta.1', updater=null, status=200, body='version: 1.4.21-beta.2', networkError=false}={}) {
 let callback,requested;
 const start=source.indexOf("    ipcMain.handle('check-for-updates'");
 const end=source.indexOf('    // IPC: download and install update',start);
 vm.runInNewContext(source.slice(start,end),{
  app:{getVersion:()=>version},appAutoUpdater:updater,PaioUpdates:updates,isNewerVersion:updates.isNewerVersion,safeLog:()=>{},process:{platform:'darwin'},
  ipcMain:{handle:(_,fn)=>{callback=fn;}},
  require:(name)=>{assert.equal(name,'https');return {get(url,cb){
   requested=url;const req=new EventEmitter();req.setTimeout=()=>req;req.destroy=()=>{};
   queueMicrotask(()=>{if(networkError){req.emit('error',Error('private diagnostic'));return;}
    const res=new EventEmitter();res.statusCode=status;cb(res);res.emit('data',body);res.emit('end');});return req;
  }}}
 });
 return {run:()=>callback(),url:()=>requested};
}
test('beta feed errors are quiet on startup and never expose diagnostics',()=>{
 const n=updates.failure(Error('Cannot find channel beta-mac.yml: HTTP 404; headers secret; stack trace'),'1.4.21-beta.1');
 assert.equal(n.code,'BETA_FEED_UNAVAILABLE');assert.equal(n.quietStartup,true);
 assert.doesNotMatch(JSON.stringify(n),/secret|headers|stack trace|https:/);
 assert.equal(updates.resultNotice(n).title,'Beta updates unavailable');
 assert.equal(updates.failure(Error('beta-mac.yml HTTP 401'),'1.4.21-beta.1').code,'UPDATE_UNAVAILABLE');
 assert.equal(updates.failure(Error('beta-mac.yml HTTP 404'),'1.4.20').quietStartup,undefined);
});
test('signature failures stay visible and generic failures use fixed short copy',()=>{
 const n=updates.failure(Error('code signature invalid: /private/path plus headers'));
 assert.equal(n.code,'UPDATE_SIGNATURE');assert.equal(n.type,'error');assert.doesNotMatch(n.message,/private|headers/);
 assert.equal(updates.resultNotice({status:'error',message:'private diagnostic'}).type,'warning');
});
test('beta versions compare numeric prereleases correctly',()=>{
 for(const [a,b] of [['1.4.21-beta.2','1.4.21-beta.1'],['1.4.21-beta.10','1.4.21-beta.2'],['1.4.21','1.4.21-beta.2'],['1.4.22-beta.1','1.4.21']])assert.equal(updates.isNewerVersion(a,b),true);
 assert.equal(updates.isNewerVersion('1.4.21-beta.1','1.4.21'),false);
 assert.equal(updates.isNewerVersion('1.4.21-beta.1','1.4.21-beta.1'),false);
});
test('real packaged check returns unavailable instead of consulting a stable fallback',async()=>{
 const h=handler({updater:{checkForUpdates:async()=>{throw Error('beta-mac.yml HTTP 404');}}});
 const r=await h.run();assert.equal(r.status,'error');assert.equal(r.code,'BETA_FEED_UNAVAILABLE');assert.equal(h.url(),undefined);
});
test('real fallback selects beta feed and detects the next beta',async()=>{
 const h=handler();const r=await h.run();assert.equal(r.status,'update-available');assert.match(h.url(),/\/beta-mac.yml$/);
});
test('unavailable, malformed and failed feeds never report up-to-date',async()=>{
 for(const opts of [{status:404},{status:503},{body:'bad: response'},{networkError:true}]){
  const r=await handler(opts).run();assert.equal(r.status,'error');assert.doesNotMatch(r.message,/private diagnostic/);
 }
 const h=handler({version:'1.4.20',body:'version: 1.4.20'});assert.equal((await h.run()).status,'up-to-date');assert.match(h.url(),/\/latest-mac.yml$/);
});
