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
async function caption(title,sub){
 await page.evaluate(({title,sub})=>{
   let e=document.getElementById("recording-caption");
   if(!e){e=document.createElement("div");e.id="recording-caption";e.style.cssText="position:fixed;bottom:0;left:0;right:0;z-index:2147483647;pointer-events:none;background:#08294f;color:white;padding:13px 30px 15px;font:18px/1.35 Arial,sans-serif;box-shadow:0 -4px 20px #0002";document.body.appendChild(e);}
   e.replaceChildren();
   const h=document.createElement("strong");h.textContent=title;h.style.cssText="display:block;font-size:23px;margin-bottom:3px";
   const d=document.createElement("span");d.textContent=sub;e.append(h,d);
 },{title,sub});
}
async function click(sel){
 const el=page.locator(sel).first();await el.waitFor();await el.scrollIntoViewIfNeeded();
 const b=await el.boundingBox();if(b)await page.mouse.move(b.x+b.width/2,b.y+b.height/2,{steps:10});
 await pause(180);await el.click();
}
async function scrollTo(sel){
 await page.locator(sel).first().evaluate(el=>el.scrollIntoView({block:"start",behavior:"smooth"}));await pause(500);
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
 await caption("01 / Портфель GPU-залогов","Резервная запись • синтетические сделки • проверенный релиз 289b28f");
 await pause(10000);
 await click('[data-id="neurocluster"]');await page.locator("#h-ltv").waitFor();
 await caption("02 / Оценка залога и кредитный лимит","Три метода оценки, прогноз обесценения и рекомендуемый LTV с учётом ковенанта.");
 await pause(12000);
 await scrollTo(".chartpanel");await pause(10000);
 await click('[data-tab="equipment"]');
 await page.getByText("Серийные номера",{exact:true}).first().waitFor();
 await caption("03 / Мониторинг оборудования","32 GPU H100: сверка серийных номеров, температура, загрузка, наработка.");
 await pause(10000);
 await click('[data-tab="ai"]');await page.locator("#qq").waitFor();
 await caption("04 / Инцидент: подмена GPU","Симулируем несовпадение серийного номера. Система обнаруживает проблему.");
 await click('[data-inc="swap"]');await pause(3000);
 await click("#run");await page.getByText("Финансовый стресс-тест",{exact:true}).waitFor();
 await caption("05 / Расчёт финансовых последствий","Детерминированный стресс-тест: стоимость под риском, дефицит покрытия и дополнительный залог.");
 await scrollTo(".info:has(h2:text-is('Финансовый стресс-тест'))").catch(async()=>{await page.getByText("Финансовый стресс-тест",{exact:true}).evaluate(el=>el.scrollIntoView({block:"start"}));});
 await pause(14000);
 const d=await page.evaluate(()=>window.CC_DEMO("/deals/neurocluster"));
 assert.equal(d.ai_report.impact.affected,1);
 await caption("06 / Резервный режим аналитики","Без доступа к внешнему API работают правила мониторинга. Это не ответ GigaChat.");
 await page.locator("#qq").fill("Какие риски у сделки?");
 await click("#ask");await page.locator("#msgs").getByText(/Демо-режим/).waitFor();
 await scrollTo("#jury-chat-card");await pause(13000);
 await page.evaluate(()=>location.hash="#/market");await page.locator("#jury-quote").waitFor();
 await caption("07 / Рыночные источники","Предложения поставщиков отделены от модельных допущений.");
 await scrollTo("#jury-quote");await page.locator("#jury-quote").selectOption("1");await pause(10000);
 await page.evaluate(()=>location.hash="#/deal/neurocluster");await page.locator("#exp").waitFor();
 await click("#exp");await click('.modal-ov [data-a="ok"]');await page.locator("iframe#fr").waitFor();
 await page.frameLocator("iframe#fr").getByRole("heading",{name:"Заключение об оценке залога"}).waitFor();
 await caption("08 / Заключение кредитного аналитика","Предпросмотр документа. Решение о кредите остаётся за сотрудником банка.");
 await pause(12000);
 console.log("RECORDING_OK",JSON.stringify({market:d.detail.valuation.market,impact:d.ai_report.impact.haircut}));
}finally{
 await context.close();await browser.close();await new Promise(r=>server.close(r));
}
renameSync(await video.path(),"backup-recording/demo.webm");
