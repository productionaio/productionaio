// Manual browser check: serve repository on loopback port 8867, then run with Playwright available.
// Uses only the simulated fixture. No Electron backend or mixer connection.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try {
 const page=await browser.newPage({viewport:{width:1000,height:1300}});
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto((process.env.PAIO_PREVIEW_URL || 'http://127.0.0.1:8867') + '/tests/fixtures/mixing-station-preview.html');
 await page.getByRole('button',{name:'Connect audio',exact:true}).click();
 const bank=page.getByLabel('Audio channel bank');
 await bank.selectOption('1');
 const bankArea=page.getByRole('group',{name:'Channel bank',exact:true});
 await bankArea.getByTitle('FOH L · CH 11',{exact:true}).click();
 await page.getByRole('button',{name:'Pin channel',exact:true}).click();
 await page.getByRole('group',{name:'Pinned audio channels'}).waitFor();
 await bankArea.getByTitle('FOH R · CH 14',{exact:true}).click();
 await page.getByRole('button',{name:'Pin channel',exact:true}).click();
 const pins=page.getByRole('group',{name:'Pinned audio channels'});
 await page.waitForFunction(()=>document.querySelectorAll('.ms-pinned-strips .ms-strip').length===2);
 await page.getByRole('button',{name:'Slow banks',exact:true}).click();
 await bank.selectOption('2');
 await page.getByText('Loading channels…',{exact:true}).waitFor();
 assert.equal(await bank.isDisabled(),true);
 assert.equal(await bankArea.locator('.ms-strip').count(),0);
 const start=await pins.locator('.ms-meter-value').allTextContents();
 await page.waitForTimeout(650);
 assert.equal(await pins.locator('.ms-meter.stale').count(),0);
 assert.equal(await pins.locator('.ms-strip').count(),2);
 assert.notDeepEqual(await pins.locator('.ms-meter-value').allTextContents(),start);
 await page.getByRole('button',{name:'320px',exact:true}).click();
 assert(await page.locator('.ms-audio').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 await page.getByText('Monitoring',{exact:true}).waitFor();
 assert.equal(await bankArea.locator('.ms-strip').count(),8);
 assert.equal(await pins.locator('.ms-strip').count(),2);
 await pins.getByTitle('FOH L · CH 11',{exact:true}).click();
 assert.match(await page.locator('.ms-detail').innerText(),/-1.5 dB/);
 await page.getByRole('button',{name:'Pause updates',exact:true}).click();
 await page.getByText('Unavailable',{exact:true}).waitFor();
 assert.equal(await pins.locator('.ms-meter.stale').count(),2);
 await page.getByRole('button',{name:'Disconnect',exact:true}).click();
 await page.getByRole('button',{name:'Resume updates',exact:true}).click();
 await page.getByRole('button',{name:'Connect audio',exact:true}).click();
 await page.getByText('Monitoring',{exact:true}).waitFor();
 assert.equal(await page.locator('.ms-pinned').count(),0);
 await page.getByRole('button',{name:'Unmount',exact:true}).click();
 await page.waitForFunction(()=>sent.at(-1).type==='MS_AUDIO_DISCONNECT');
 assert.deepEqual(errors,[]);
 console.log('PASS: two live pins through slow bank change; controls locked during transition; no old-bank strips; 320px; stale IPC; reconnect reset; unmount. Simulated data only.');
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
