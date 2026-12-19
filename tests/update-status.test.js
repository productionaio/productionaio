'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const updates=require('../src/update-status');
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
