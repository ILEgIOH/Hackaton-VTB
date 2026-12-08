import { test } from "node:test";
import assert from "node:assert/strict";
import { handlerFor, validate, config } from "../netlify/functions/jury-ai.mjs";
const env={CC_AI_API_KEY:"fixture-not-a-real-key", CC_JURY_AI_CODE:"fixture-long-code"};
const snapshot={cards:32,market:93800000,liquidation:67600000,coverage:1.5,covenant:1.25,max_temp:91,hot:3,mismatch:1,offline:0,gap:5800000};
const req=(code=env.CC_JURY_AI_CODE,body={snapshot,question:"Что с залогом?"})=>new Request("https://example.com/jury-ai",{method:"POST",headers:{"X-Jury-Code":code,"Content-Type":"application/json"},body:JSON.stringify(body)});
test("access is gated before any provider call",async()=>{
  let count=0; const h=handlerFor(env,async()=>{count++;return {answer:"test",model:"test"};});
  assert.equal((await h(req("wrong"))).status,403);
  assert.equal((await h(req(undefined,{snapshot:{...snapshot,cards:-1},question:"x"}))).status,400);
  assert.equal(count,0);
  assert.equal((await h(req())).status,200);
  assert.equal(count,1);
});
test("no key or expired access fails closed",async()=>{
  assert.equal((await handlerFor({})(req())).status,503);
  assert.equal((await handlerFor({...env,CC_JURY_AI_UNTIL:"2000-01-01T00:00:00Z"})(req())).status,503);
});
test("provider failure contains no credentials",async()=>{
  const r=await handlerFor(env,async()=>{throw Error(env.CC_AI_API_KEY);})(req());
  assert.equal(r.status,502);assert.ok(!(await r.text()).includes(env.CC_AI_API_KEY));
});
test("bounds, text masking and platform throttling",()=>{
  assert.throws(()=>validate({snapshot:{...snapshot,secret:"x"},question:"x"}));
  assert.equal(validate({snapshot,question:"test@example.com"}).question,"[EMAIL]");
  assert.equal(config.rateLimit.windowLimit,6);
});

test("Unicode access code travels in an ASCII percent-encoded header",async()=>{
  const code="Тестовый-код-доступа-123";
  const h=handlerFor({...env,CC_JURY_AI_CODE:code},async()=>({answer:"test",model:"test"}));
  const r=new Request("https://example.com/jury-ai",{method:"POST",headers:{"X-Jury-Code-Encoded":encodeURIComponent(code),"Content-Type":"application/json"},body:JSON.stringify({snapshot,question:"Тест"})});
  assert.equal((await h(r)).status,200);
});

import { X509Certificate } from "node:crypto";
import { gigaCA } from "../certificates/giga-ca.mjs";
test("Bundled public CA certificates match uploaded SHA256 fingerprints",()=>{
const chain=gigaCA.map(pem=>new X509Certificate(pem));
assert.deepEqual(chain.map(c=>c.fingerprint256),["D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31","BB:BD:E2:10:3E:79:0B:99:9E:C6:2B:D0:3C:F6:25:A5:A2:E7:C3:16:E1:0A:FE:6A:49:0E:ED:EA:D8:B3:FD:9B","21:55:78:50:36:C9:00:DB:B5:F1:BB:2A:15:69:C8:0C:55:59:5B:D6:BF:94:86:7A:29:BB:DD:BC:7D:88:A3:F2"]);
assert.ok(chain.every(c=>c.ca));
assert.ok(chain.every(c=>c.verify(chain[0].publicKey)));
});

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
test("AI tab opens and binds all suggested questions",()=>{
  const src=readFileSync(new URL("../web/js/deal.js",import.meta.url),"utf8");
  const input={value:"",focus(){this.focused=true;}};
  const ask={}, run={}, msgs={};
  const prompts=[{dataset:{aiQuestion:"Какие риски?"}},{dataset:{aiQuestion:"Что делать?"}}];
  const el={innerHTML:""};
  const nodes={"#dt":el,"#run":run,"#qq":input,"#ask":ask,"#msgs":msgs,"[data-ai-question]":prompts[0]};
  const ctx={
    window:{CC_JURY:true},document:{activeElement:null},
    $:key=>nodes[key]||null,
    $$:key=>key==="[data-ai-question]"?prompts:[],
    esc:x=>String(x),can:()=>true
  };
  const ai=src.slice(src.indexOf("function aiTab(D)"));
  runInNewContext(ai+'\naiTab({id:"test",ai_report:null});',ctx);
  assert.match(el.innerHTML,/<textarea/);
  assert.equal(typeof ask.onclick,"function");
  assert.ok(prompts.every(b=>typeof b.onclick==="function"));
  prompts[1].onclick();
  assert.equal(input.value,"Что делать?");
  assert.ok(input.focused);
});

test("Cost sensitivity does not mutate base valuation inputs",()=>{
  const src=readFileSync(new URL("../demo/demo.js",import.meta.url),"utf8");
  const a=src.indexOf("function valuation("), b=src.indexOf("function scenFactor(",a);
  const ctx={MODELS:{H100:{new:3190000,dealers:9,secondary:2962500}},WEIGHTS:{cost:.3,comparative:.4,income:.3},LOW_W:{cost:.4,comparative:.25,income:.35},LIQ:.28,dealWear:()=>.05,incomePerCard:()=>2500000};
  const v=runInNewContext(src.slice(a,b)+'\n({base:valuation({servers:[{model:"H100",gpus:Array(32)}]},1),alt:valuation({servers:[{model:"H100",gpus:Array(32)}]},1,{H100:3376935}),again:valuation({servers:[{model:"H100",gpus:Array(32)}]},1)})',ctx);
  assert.equal(v.alt.cost,3376935*32);
  assert.equal(v.base.cost,v.again.cost);
  assert.equal(v.base.comparative,v.alt.comparative);
  assert.equal(v.base.income,v.alt.income);
  assert.ok(Math.abs((v.alt.market-v.base.market)-(v.alt.cost-v.base.cost)*.3*.95)<.01);
});

test("Stress discounts do not double count and covenant/debt gaps are distinct",()=>{
  const src=readFileSync(new URL("../demo/demo.js",import.meta.url),"utf8");
  const a=src.indexOf("function juryImpact("),b=src.indexOf("function jurySnapshot(",a);
  const d={telemetry_mode:"agent",servers:[{model:"H100",online:true,gpus:[{temp:91,serial:"a",actual_serial:"b"},{temp:90,serial:"c",actual_serial:"c"}]},{model:"H100",online:false,gpus:[{temp:91,serial:"d",actual_serial:"d"},{temp:60,serial:"e",actual_serial:"e"}]}]};
  const detail={valuation:{market:4000000,liquidation_discount:.25,per_model:{H100:{cards:4,market:4000000}}},debt_now:2500000,forecast:{covenant:1.25,points:[{m:0,debt:2500000,base:4000000,pess:4000000},{m:12,debt:1000000,base:2000000,pess:900000}]},recommendation:{max_loan:2400000,requested_ltv:.625}};
  const ctx={d,detail,isOnline:s=>s.online};
  const x=runInNewContext(src.slice(a,b)+"\njuryImpact(d,detail,1)",ctx);
  assert.equal(x.haircut,1500000);
  assert.equal(x.exposed,4000000);
  assert.equal(x.stressed_market,2500000);
  assert.equal(x.stressed_liquidation,1875000);
  assert.equal(x.debt_gap,625000);
  assert.equal(x.covenant_gap,625000);
  assert.equal(x.servers[1].max_temp,null);
  assert.equal(x.servers[0].hot,2);
  assert.equal(x.pessimistic_coverage,.9);
  assert.equal(detail.valuation.market,4000000);
  const clean=JSON.parse(JSON.stringify(x));
  assert.equal(validate({snapshot:{...snapshot,impact:clean},question:"Тест"}).snapshot.impact.haircut,1500000);
  assert.throws(()=>validate({snapshot:{...snapshot,impact:{...clean,servers:[{...clean.servers[0],serial:"secret"}]}},question:"Тест"}));
});

test("LTV respects covenant, cap and zero collateral",()=>{
  const src=readFileSync(new URL("../demo/demo.js",import.meta.url),"utf8");
  const a=src.indexOf("function recommend("),b=src.indexOf("const halfYear",a);
  const fc={amount:60e6,covenant:1.25,points:[{debt:60e6,pess:72e6,pess_liq:51.84e6},{debt:0,pess:1e6,pess_liq:720000}]};
  const ctx={fc,LTV_CAP:.75};
  const x=runInNewContext(src.slice(a,b)+"\n[recommend(fc,100e6),recommend(fc,100e6,'pess','liquidation'),recommend(fc,0)]",ctx);
  assert.equal(x[0].max_loan,57.6e6);
  assert.equal(x[1].max_loan,41.472e6);
  assert.equal(x[2].max_loan,0);
});
test("Loan validation rejects malformed inputs and preserves unspecified schedule",()=>{
  const src=readFileSync(new URL("../demo/demo.js",import.meta.url),"utf8");
  const a=src.indexOf("const LIMITS ="),b=src.indexOf("const needPerm",a);
  const ctx={todayIso:()=>"2026-12-08",err:(msg,status,extra)=>Object.assign(Error(msg),extra),good:{amount:60000000,term:36,rate:18,issue_date:"2027-01-01"}};
  const validateLoan=runInNewContext(src.slice(a,b)+"\nvalidateLoan",ctx);
  for(const bad of [{amount:"60000000abc"},{term:36.7},{issue_date:"2027-02-31"},{schedule:"invalid"}])assert.throws(()=>validateLoan({...ctx.good,...bad},true,1.25));
  assert.equal(validateLoan(ctx.good,true,1.25).term,36);
  assert.equal(validateLoan(ctx.good,false,1.25).schedule,undefined);
});
