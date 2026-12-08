// Screen recording of the verified jury build. No secret codes or mocked LLM answers.
import {chromium} from "playwright";
import {createServer} from "node:http";
import {readFileSync,mkdirSync,renameSync} from "node:fs";
import assert from "node:assert/strict";
mkdirSync("backup-recording",{recursive:true});
const html=readFileSync("jury-dist/index.html");
const server=createServer((req,res)=>{
 if(req.url==="/"||req.url==="/index.html"){res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});res.end(html);}
 else{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
const browser=await chromium.launch({headless:true});
const context=await browser.newContext({viewport:{width:1600,height:900},recordVideo:{dir:"backup-recording",size:{width:1600,height:900}},deviceScaleFactor:1});
const page=await context.newPage();
const video=page.video();
const pause=ms=>page.waitForTimeout(ms);
async function caption(title){
 await page.evaluate(title=>{
   let e=document.getElementById("recording-caption");
   if(!e){
     e=document.createElement("div");
     e.id="recording-caption";
     e.style.cssText="position:fixed;right:26px;bottom:26px;z-index:2147483647;pointer-events:none;display:flex;align-items:center;gap:12px;max-width:340px;padding:12px 17px;border-radius:12px;background:#08294f;color:#fff;box-shadow:0 6px 24px #08294f33;border-left:4px solid #21b6bc;font:600 19px/1.3 Arial,sans-serif;opacity:0";
     document.body.appendChild(e);
   }
   e.getAnimations().forEach(a=>a.cancel());
   e.replaceChildren();
   const [number,...words]=title.split(" / ");
   const n=document.createElement("span");
   n.style.cssText="font-size:13px;font-weight:700;color:#9be2e4;letter-spacing:1px";
   n.textContent=number;
   const h=document.createElement("span");
   h.textContent=words.join(" / ");
   e.append(n,h);
   e.animate([
     {transform:"translateX(110%)",opacity:0,offset:0},
     {transform:"translateX(0)",opacity:1,offset:.12},
     {transform:"translateX(0)",opacity:1,offset:.86},
     {transform:"translateX(110%)",opacity:0,offset:1}
   ],{duration:5200,easing:"ease-in-out",fill:"both"});
 },title);
}
// Scroll the actual containing panel using a timed easing curve, not a jump.
async function scrollTo(sel,align="center",duration=1800){
 const el=page.locator(sel).first();await el.waitFor();
 await el.evaluate(async (el,{align,duration})=>{
   const ancestors=[];
   for(let p=el.parentElement;p;p=p.parentElement){
     if(p.scrollHeight>p.clientHeight+5&&/auto|scroll/.test(getComputedStyle(p).overflowY))ancestors.push(p);
   }
   const root=document.scrollingElement;
   if(root&&!ancestors.includes(root))ancestors.push(root);
   for(const p of ancestors){
     const isRoot=p===root,r=el.getBoundingClientRect(),v=isRoot?{top:0,bottom:innerHeight,height:innerHeight}:p.getBoundingClientRect();
     const from=p.scrollTop;
     const offset=align==="start"?r.top-v.top-24:r.top-v.top-(v.height-Math.min(r.height,v.height-48))/2;
     const to=Math.max(0,Math.min(p.scrollHeight-p.clientHeight,from+offset));
     if(Math.abs(to-from)<12)continue;
     const prev=p.style.scrollBehavior;p.style.scrollBehavior="auto";
     await new Promise(resolve=>{
       const begin=performance.now();
       const tick=now=>{
         const t=Math.min(1,(now-begin)/duration),ease=t<.5?2*t*t:1-Math.pow(-2*t+2,2)/2;
         p.scrollTop=from+(to-from)*ease;
         if(t<1)requestAnimationFrame(tick);else resolve();
       };
       requestAnimationFrame(tick);
     });
     p.style.scrollBehavior=prev;
   }
 },{align,duration});
 await pause(250);
}
async function click(sel){
 const el=page.locator(sel).first();await el.waitFor();
 if(!(await el.evaluate(e=>{const r=e.getBoundingClientRect();return r.top>=40&&r.bottom<=innerHeight-35&&r.left>=0&&r.right<=innerWidth;})))await scrollTo(sel);
 const b=await el.boundingBox();
 if(b){const x=b.x+b.width/2,y=b.y+b.height/2;await page.mouse.move(x,y,{steps:24});}
 await pause(550);await el.click();await pause(450);
}

try{
 await page.goto("http://127.0.0.1:"+server.address().port+"/#/portfolio");
 await page.locator('#lf input[name="email"]').fill("e.sokolova@bank.ru");
 await page.locator('#lf input[name="password"]').fill("Compute2026");
 await click("#lf #go");
 await page.locator('[data-id="neurocluster"]').waitFor();
 await page.evaluate(()=>{
   const c=document.createElement("div");c.style.cssText="position:fixed;left:0;top:0;width:17px;height:17px;border-radius:100%;border:3px solid #fff;background:#078f97;box-shadow:0 0 0 2px #078f97;z-index:2147483646;pointer-events:none;transform:translate(-50%,-50%);opacity:0";document.body.append(c);
   document.addEventListener("mousemove",e=>{c.style.left=e.clientX+"px";c.style.top=e.clientY+"px";c.style.opacity="1";});
 });
 await caption("01 / Портфель залогов");
 await pause(9000);
 await click('[data-id="neurocluster"]');
 await page.locator("#h-ltv").waitFor();
 await caption("02 / Стоимость и LTV");
 await pause(10000);
 await scrollTo(".chartpanel","start",2000);
 await pause(9000);
 // Return slowly to the tabs before switching to equipment.
 await scrollTo('[data-tab="equipment"]',"center",1800);
 await click('[data-tab="equipment"]');
 await page.getByText("Серийные номера",{exact:true}).first().waitFor();
 await caption("03 / Сверка GPU");
 await pause(8500);
 await click('[data-tg="1"]');
 await pause(5500);
 await click('[data-tab="ai"]');
 await page.locator("#qq").waitFor();
 await caption("04 / Симуляция подмены");
 await pause(4500);
 await click('[data-inc="swap"]');
 await pause(5000);
 await click("#run");
 await page.getByText("Финансовый стресс-тест",{exact:true}).waitFor();
 await pause(4000);
 await scrollTo(".info:has(h2:text-is('Финансовый стресс-тест'))","start",2100);
 await caption("05 / Финансовый риск");
 await pause(12500);
 const d=await page.evaluate(()=>window.CC_DEMO("/deals/neurocluster"));
 assert.equal(d.ai_report.impact.affected,1);
 // Show the real equipment mismatch produced by the simulated incident.
 await scrollTo('[data-tab="equipment"]',"center",2000);
 await click('[data-tab="equipment"]');
 await page.getByText(/Серийный номер GPU .* не совпадает с договором/).first().waitFor();
 await caption("06 / Подмена обнаружена");
 await pause(10500);
 console.log("RECORDING_OK",JSON.stringify({market:d.detail.valuation.market,impact:d.ai_report.impact.haircut}));
}finally{
 await context.close();await browser.close();await new Promise(r=>server.close(r));
}
renameSync(await video.path(),"backup-recording/demo.webm");
