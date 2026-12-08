// Netlify-only GigaChat bridge. No shared application database, no client-provided provider URL.
import { createHash, timingSafeEqual, randomUUID } from "node:crypto";
import https from "node:https";
import { rootCertificates } from "node:tls";
import { gigaCA } from "../../certificates/giga-ca.mjs";

export const config = {
  path: "/jury-ai",
  rateLimit: { windowLimit: 6, windowSize: 60, aggregateBy: ["ip", "domain"] }
};

const BOUNDS = {cards:[0,100000], market:[0,1e12], liquidation:[0,1e12],
  coverage:[0,1000000], covenant:[0,3], max_temp:[-50,200],
  hot:[0,100000], mismatch:[0,100000], offline:[0,100000], gap:[0,1e12]};
const digest = value => createHash("sha256").update(value).digest();
function reply(status, obj) {
  return new Response(JSON.stringify(obj), {status, headers: {
    "content-type":"application/json; charset=utf-8", "cache-control":"no-store", "x-content-type-options":"nosniff"
  }});
}
function mask(q) {
  return q.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,"[EMAIL]")
    .replace(/(?:\+7|8)[\s()-]*(?:\d[\s()-]*){10}/g,"[ТЕЛЕФОН]")
    .replace(/\b\d{10,20}\b/g,"[НОМЕР]");
}
const IMPACT_BOUNDS={debt:[0,1e12],exposed:[0,1e12],haircut:[0,1e12],affected:[0,100000],
  stressed_market:[0,1e12],stressed_liquidation:[0,1e12],stressed_coverage:[0,1e6],
  debt_gap:[0,1e12],covenant_gap:[0,1e12],recommended_loan:[0,1e12],requested_ltv:[0,1e6],
  horizon:[0,12],base_coverage:[0,1e6],pessimistic_coverage:[0,1e6],server_count:[0,100000]};
const SERVER_BOUNDS={id:[1,100000],cards:[0,100000],monitored:[0,100000],hot:[0,100000],
  mismatch:[0,100000],max_temp:[-50,200],market:[0,1e12],haircut:[0,1e12],affected:[0,100000]};
const exact=(obj,keys)=>obj && typeof obj==="object" && !Array.isArray(obj) && Object.keys(obj).sort().join()===keys.sort().join();
function checkNumbers(obj,bounds,nullable=[]){
  for(const [k,[lo,hi]] of Object.entries(bounds)){
    const v=obj[k];
    if(v===null && nullable.includes(k))continue;
    if(typeof v!=="number"||!Number.isFinite(v)||v<lo||v>hi)throw Error("numeric context");
  }
}
function checkImpact(i){
  if(!exact(i,[...Object.keys(IMPACT_BOUNDS),"servers"]))throw Error("impact");
  checkNumbers(i,IMPACT_BOUNDS,["stressed_coverage","base_coverage","pessimistic_coverage"]);
  if(!Array.isArray(i.servers)||i.servers.length>8||i.servers.length>i.server_count)throw Error("servers");
  for(const s of i.servers){
    if(!exact(s,[...Object.keys(SERVER_BOUNDS),"model","online"])||!["H100","H200","A100","L40S"].includes(s.model)||![true,false,null].includes(s.online))throw Error("server");
    checkNumbers(s,SERVER_BOUNDS,["max_temp"]);
  }
}
export function validate(data) {
  if (!data || typeof data !== "object" || Object.keys(data).sort().join() !== "question,snapshot") throw Error("payload");
  const {snapshot,question} = data;
  if (!exact(snapshot,Object.keys(BOUNDS)) && !exact(snapshot,[...Object.keys(BOUNDS),"impact"])) throw Error("snapshot");
  if ("impact" in snapshot) checkImpact(snapshot.impact);
  for (const [k,[min,max]] of Object.entries(BOUNDS)) {
    const v=snapshot[k];
    if (v===null && ["coverage","max_temp"].includes(k)) continue;
    if (typeof v!=="number" || !Number.isFinite(v) || v<min || v>max) throw Error("value");
  }
  if (typeof question!=="string" || !question.trim() || question.length>240) throw Error("question");
  return {snapshot,question:mask(question.trim())};
}

let token=null, tokenUntil=0, tokenKey="";
function post(url, body, headers, timeout, ca) {
  return new Promise((resolve,reject) => {
    const req=https.request(url,{method:"POST",headers:{...headers,"content-length":Buffer.byteLength(body)},ca,rejectUnauthorized:true},res=>{
      let n=0, chunks=[];
      res.on("data",chunk=>{n+=chunk.length;if(n>128000){req.destroy(Error("large response"));return;}chunks.push(chunk);});
      res.on("error",reject);
      res.on("end",()=>{try{if(res.statusCode!==200){const e=Error("provider HTTP "+res.statusCode);e.status=res.statusCode;throw e;}resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));}catch(e){reject(e);}});
    });
    const timer=setTimeout(()=>req.destroy(Error("provider timeout")),timeout);
    req.once("close",()=>clearTimeout(timer));req.on("error",reject);req.end(body);
  });
}
async function callGiga(data, env) {
  // Additional trust roots are supplied by the operator from official NUC sources.
  const pem=(env.CC_GIGA_CA_PEM||"").replace(/\\n/g,"\n");
  const ca=[...rootCertificates, ...gigaCA, ...(pem ? [pem] : [])];
  const scope=env.CC_GIGACHAT_SCOPE||"GIGACHAT_API_PERS";
  if(!["GIGACHAT_API_PERS","GIGACHAT_API_B2B","GIGACHAT_API_CORP"].includes(scope))throw Error("scope");
  const k=digest(env.CC_AI_API_KEY+"|"+scope).toString("hex");
  if(!token || tokenKey!==k || Date.now()+60000>=tokenUntil){
    const auth=await post("https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
      new URLSearchParams({scope}).toString(),{"Content-Type":"application/x-www-form-urlencoded","Accept":"application/json",
      "Authorization":"Basic "+env.CC_AI_API_KEY,"RqUID":randomUUID()},12000,ca);
    if(typeof auth.access_token!=="string"||!auth.access_token)throw Error("oauth");
    token=auth.access_token;tokenKey=k;
    const t=Number(auth.expires_at);
    tokenUntil=Number.isFinite(t)&&t>0?(t<1e12?t*1000:t):Date.now()+1500000;
  }
  const model=env.CC_AI_MODEL||"GigaChat-2-Max";
  const prompt="Ты помощник кредитного аналитика на синтетическом демо. Объясни риски по переданному числовому снимку. Все денежные поля в рублях. impact содержит расчёт движка, не результат модели: haircut — дополнительное стресс-снижение уже оценённой стоимости, exposed — стоимость затронутых GPU, debt_gap — непокрытая ликвидационной стоимостью часть долга при стрессе, covenant_gap — дополнительное рыночное обеспечение до ковенанта. Допущения стресса: несовпадение серийного номера 100%, нет связи 20%, перегрев 10%, берётся максимальная поправка на карту; это не подтверждённая потеря или LGD. servers — до восьми наиболее затронутых обезличенных серверов, id — номер в перечне, null — данных нет. При наличии impact используй готовые суммы, не выдумывай новые. Укажи конкретный сервер, если он есть в данных, затем денежный эффект и действия сотрудника банка. Не меняй расчёты и уровень риска; не утверждай, что данные реальные; не принимай решение за банк. На вопросы вне залога не отвечай.";
  const res=await post("https://api.giga.chat/v1/chat/completions",
    JSON.stringify({model,temperature:0.2,max_tokens:550,messages:[{role:"system",content:prompt},{role:"user",content:JSON.stringify(data)}]}),
    {"Content-Type":"application/json","Accept":"application/json","Authorization":"Bearer "+token},24000,ca);
  const answer=res.choices?.[0]?.message?.content;
  if(typeof answer!=="string"||!answer.trim())throw Error("response");
  return {answer:answer.trim().slice(0,4000),model};
}
export function handlerFor(env, call=callGiga) {
  return async request => {
    if(request.method!=="POST")return reply(405,{error:"Только POST"});
    if(!env.CC_AI_API_KEY || !env.CC_JURY_AI_CODE || env.CC_JURY_AI_CODE.length<16)
      return reply(503,{error:"Реальный ИИ не настроен"});
    if(env.CC_JURY_AI_UNTIL && !(Date.now()<Date.parse(env.CC_JURY_AI_UNTIL)))
      return reply(503,{error:"Срок доступа к ИИ завершён"});
    let provided=request.headers.get("X-Jury-Code")||"";
    try { const encoded=request.headers.get("X-Jury-Code-Encoded"); if(encoded!==null) provided=decodeURIComponent(encoded); }
    catch { return reply(403,{error:"Некорректный код доступа"}); }
    if(!timingSafeEqual(digest(provided),digest(env.CC_JURY_AI_CODE)))
      return reply(403,{error:"Неверный код доступа к ИИ"});
    if(!request.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
      return reply(415,{error:"Ожидается JSON"});
    let data;
    try{
      const body=await request.text();
      if(Buffer.byteLength(body)>8192)return reply(413,{error:"Слишком большой запрос"});
      data=validate(JSON.parse(body));
    }catch{return reply(400,{error:"Некорректный запрос; вопрос до 240 символов"});}
    try{return reply(200,await call(data,env));}
    catch(e){
      const tlsCodes = ["UNABLE_TO_VERIFY_LEAF_SIGNATURE","UNABLE_TO_GET_ISSUER_CERT_LOCALLY","SELF_SIGNED_CERT_IN_CHAIN","DEPTH_ZERO_SELF_SIGNED_CERT","CERT_HAS_EXPIRED","ERR_TLS_CERT_ALTNAME_INVALID"];
      let reason="GigaChat временно недоступен. Проверьте журнал Functions.";
      if(tlsCodes.includes(e?.code)) reason="Ошибка TLS: сертификат GigaChat не прошёл проверку даже с комплектом CA. Проверьте актуальность сертификатов и журнал Functions.";
      else if([401,403].includes(e?.status)) reason="GigaChat отклонил авторизацию (HTTP "+e.status+"). Проверьте Authorization Key, scope и права на модель.";
      else if(e?.status===429) reason="GigaChat ограничил запросы (HTTP 429). Проверьте лимиты провайдера.";
      else if(e?.status===400 || e?.status===404) reason="GigaChat отклонил запрос (HTTP "+e.status+"). Проверьте название и доступность модели.";
      else if(["ETIMEDOUT","ECONNRESET","ENOTFOUND","EAI_AGAIN","ECONNREFUSED"].includes(e?.code)||e?.message==="provider timeout") reason="Сетевое соединение Netlify с GigaChat не установлено или истекло время ожидания.";
      console.warn("jury-ai provider failure", {code:tlsCodes.includes(e?.code)?e.code:undefined,status:Number.isInteger(e?.status)?e.status:undefined});
      return reply(502,{error:reason});
    }
  };
}
export default handlerFor(process.env);
