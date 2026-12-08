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
