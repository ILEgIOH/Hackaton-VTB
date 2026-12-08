// Real browser acceptance test of the built static jury sandbox.
// All LLM responses are test fixtures; no provider credentials or real requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { chromium } from "playwright";

test("Jury browser: isolated sessions, valuation, market, incidents, AI fallback and reset", {timeout:120000}, async()=>{
  const html=readFileSync(new URL("../jury-dist/index.html",import.meta.url));
  const server=createServer((req,res)=>{
    if(req.url==="/"||req.url==="/index.html"){
      res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});res.end(html);
    }else{res.writeHead(404);res.end();}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const url="http://127.0.0.1:"+server.address().port+"/";
  let browser;
  try {
    browser=await chromium.launch({headless:true});
    const ca=await browser.newContext(), cb=await browser.newContext();
    const a=await ca.newPage(), b=await cb.newPage(), errors=[];
    for(const p of [a,b])p.on("pageerror",e=>errors.push(e.message));
    const fixtureCode="CI-only-code-123456";
    let unavailable=false, requests=[];
    await ca.route("**/jury-ai", async route=>{
      const req=route.request(), data=req.postDataJSON();
      requests.push({code:req.headers()["x-jury-code-encoded"],data});
      await route.fulfill({status:unavailable?503:200,contentType:"application/json",
        body:JSON.stringify(unavailable?{error:"CI simulated outage"}:{answer:"CI fixture: проверьте затронутый сервер.",model:"CI-mock"})});
    });
    const login=async p=>{
      await p.locator('#lf input[name="email"]').waitFor();
      await p.locator('#lf input[name="email"]').fill("e.sokolova@bank.ru");
      await p.locator('#lf input[name="password"]').fill("Compute2026");
      await p.locator("#lf #go").click();
      await p.locator('[data-id="neurocluster"]').waitFor();
    };
    const get=(p,path)=>p.evaluate(path=>window.CC_DEMO(path),path);
    const post=(p,path,body)=>p.evaluate(({path,body})=>window.CC_DEMO(path,{body}),{path,body});
    const go=async(p,hash,selector)=>{
      await p.evaluate(hash=>location.hash=hash,hash);
      await p.locator(selector).waitFor();
    };
    await Promise.all([a.goto(url+"#/portfolio"),b.goto(url+"#/portfolio")]);
    await Promise.all([login(a),login(b)]);
    const before=await get(a,"/deals/neurocluster"), second=await get(b,"/deals/neurocluster");
    assert.equal(before.detail.valuation.cards,32);
    assert.equal(before.detail.equipment.mismatches.length,0);
    assert.equal(second.detail.equipment.mismatches.length,0);
    const rec=before.detail.recommendation,fc=before.detail.forecast;
    assert.ok(rec.ltv<=.75+1e-9);
    for(const p of fc.points.filter(p=>p.debt>1))
      assert.ok(p.pess+1e-5>=fc.covenant*p.debt*rec.max_loan/fc.amount);
    console.log("BASELINE",JSON.stringify({cards:before.detail.valuation.cards,market:before.detail.valuation.market,liquidation:before.detail.valuation.liquidation,ltv:rec.ltv,max_loan:rec.max_loan,covenant:fc.covenant,debt:before.detail.debt_now}));
    await a.locator('[data-id="neurocluster"]').click();
    await a.locator("#h-ltv").waitFor();
    await a.locator('[data-tab="ai"]').click();
    await a.locator("#qq").waitFor();
    // Rules mode first: apply a simulated mismatch and calculate deterministic stress.
    await a.locator('[data-inc="swap"]').click();
    await a.waitForFunction(async()=> (await window.CC_DEMO("/deals/neurocluster")).detail.equipment.mismatches.length===1);
    await a.locator("#run").click();
    await a.getByText("Финансовый стресс-тест",{exact:true}).waitFor();
    const mismatch=await get(a,"/deals/neurocluster"), independent=await get(b,"/deals/neurocluster");
    assert.equal(mismatch.ai_report.impact.affected,1);
    assert.ok(mismatch.ai_report.impact.haircut>0);
    assert.equal(independent.detail.equipment.mismatches.length,0);
    assert.equal(requests.length,0);
    console.log("SWAP",JSON.stringify(mismatch.ai_report.impact));
    // Check actual editable input, keyboard submission, mock AI and retained chat after analysis.
    a.once("dialog",d=>d.accept(fixtureCode));
    await a.getByRole("button",{name:"ИИ: правила / ввести код",exact:true}).click();
    await a.locator("#qq").fill("Какие риски у сделки?");
    await a.locator("#qq").press("Enter");
    await a.locator("#msgs").getByText(/CI fixture:/).waitFor();
    assert.equal(requests[0].code,encodeURIComponent(fixtureCode));
    assert.equal(requests[0].data.snapshot.impact.affected,1);
    assert.ok(requests[0].data.snapshot.impact.servers.every(s=>Number.isInteger(s.id)&&!Object.hasOwn(s,"serial")&&!Object.hasOwn(s,"name")));
    await a.locator("#qq").fill("Сохранить черновик");
    await a.locator("#run").click();
    await a.getByText("модель CI-mock",{exact:false}).waitFor();
    assert.equal(await a.locator("#qq").inputValue(),"Сохранить черновик");
    assert.ok((await a.locator("#msgs").innerText()).includes("Какие риски у сделки?"));
    unavailable=true;
    await a.locator("#qq").fill("Что делать?");
    await a.locator("#ask").click();
    await a.locator("#msgs").getByText(/Реальный ИИ недоступен/).waitFor();
    // No API calls for market scenario; scenario changes neither terms nor the deal.
    await go(a,"#/market","#jury-quote");
    await a.locator("#jury-sensitivity").getByText("Расчётная рыночная стоимость",{exact:true}).waitFor();
    const first=await a.locator("#jury-sensitivity").innerText();
    await a.locator("#jury-quote").selectOption("1");
    assert.notEqual(await a.locator("#jury-sensitivity").innerText(),first);
    assert.equal((await get(a,"/deals/neurocluster")).loan.amount,before.loan.amount);
    // Export in public demo is deliberately a preview, not a real PDF file.
    await go(a,"#/deal/neurocluster","#exp");
    await a.locator("#exp").click();
    await a.locator('.modal-ov [data-a="ok"]').click();
    await a.locator("iframe#fr").waitFor();
    await a.frameLocator("iframe#fr").getByRole("heading",{name:"Заключение об оценке залога"}).waitFor();
    await a.locator(".modal-ov .modal-x").click();
    // New deal via the browser sandbox API: actual parser and validation, no live data.
    const newId=await a.evaluate(async()=>{
      const post=(path,body)=>window.CC_DEMO(path,{body});
      const parsed=await window.CC_DEMO("/parse-equipment",{body:new Blob([window.CC_DEMO_SAMPLES.template],{type:"text/csv"}),headers:{"X-Filename":"sample.csv"}});
      const d="500100732".split("").map(Number), weights=[2,4,10,3,5,9,4,6,8];
      const inn=d.join("")+String(d.reduce((s,n,i)=>s+n*weights[i],0)%11%10);
      const created=await post("/deals",{name:"ООО Тест CI",inn,application:"КД-2026-0999",location:"Тестовый ЦОД",contact:"Тест",servers:parsed.servers});
      await post("/deals/"+created.id+"/telemetry",{mode:"none"});
      await post("/deals/"+created.id+"/loan",{amount:1000000,term:36,rate:18,covenant:1.25,schedule:"annuity",issue_date:new Date().toISOString().slice(0,10)});
      return created.id;
    });
    const deadline=Date.now()+15000;
    let calc=await get(a,"/deals/"+newId+"/calc");
    while(calc.done!==true && Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,100));
      calc=await get(a,"/deals/"+newId+"/calc");
    }
    assert.equal(calc.done,true,"valuation must complete before checking portfolio");
    const created=await get(a,"/deals/"+newId);
    assert.equal(created.status,"active");
    assert.equal(created.detail.equipment.code,"nodata");
    assert.ok(created.detail.valuation.market>0);
    const pa=await get(a,"/portfolio"),pb=await get(b,"/portfolio");
    assert.ok(pa.rows.some(r=>r.id===newId));
    assert.ok(!pb.rows.some(r=>r.id===newId));
    assert.equal(pa.rows.length,pb.rows.length+1);
    a.once("dialog",d=>d.accept());
    await a.getByRole("button",{name:"Сбросить демо",exact:true}).click();
    await login(a);
    assert.equal((await get(a,"/deals/neurocluster")).detail.equipment.mismatches.length,0);
    assert.equal((await get(a,"/portfolio")).rows.length,(await get(b,"/portfolio")).rows.length);
    assert.deepEqual(errors,[]);
    console.log("ACCEPTANCE: all browser scenarios passed; AI fixture only.");
  } finally {
    if(browser)await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
});
