/* Jury-only controls. Browser data is isolated by tab and reset on reload. */
(function () {
  "use strict";
  let code = "";
  const cfg = window.CC_JURY;
  const banner = document.getElementById("jury-banner");
  banner.style.cssText = "background:#e2f3ef;color:#143e48;padding:10px 24px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;font:600 14px/1.4 system-ui,sans-serif";
  const text = document.createElement("span");
  text.style.flex = "1";
  text.textContent = "Песочница для жюри · данные сделок синтетические · изменения только в этой вкладке";
  banner.appendChild(text);
  function button(label, fn) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    b.style.cssText = "border:1px solid #407b7d;border-radius:8px;padding:7px 12px;background:white;color:#143e48;cursor:pointer;font:600 13px system-ui";
    b.onclick = fn; banner.appendChild(b); return b;
  }
  const aiButton = button(cfg.live ? "ИИ: правила / ввести код" : "ИИ: правила (без API)", () => {
    if (!cfg.live) return;
    if (code) {
      code = ""; aiButton.textContent = "ИИ: правила / ввести код"; return;
    }
    const value = window.prompt("Код доступа к реальному ИИ (не API-ключ). Используйте только синтетические данные.");
    if (value) { code = value.trim(); aiButton.textContent = "ИИ: код введён"; }
  });
  if (!cfg.live) aiButton.disabled = true;
  button("Сбросить демо", () => { if (window.confirm("Восстановить исходные демо-сделки в этой вкладке?")) { window.location.hash = "#/portfolio"; window.location.reload(); } });
  window.CC_JURY_AI_ENABLED = () => cfg.live && !!code;
  window.CC_JURY_AI = async function(snapshot, question) {
    if (!window.CC_JURY_AI_ENABLED()) throw new Error("Нет кода доступа");
    if (typeof question !== "string" || question.length > 240) throw new Error("Вопрос должен быть не длиннее 240 символов");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch("/jury-ai", {method:"POST", headers:{"Content-Type":"application/json","X-Jury-Code-Encoded":encodeURIComponent(code)},
        body: JSON.stringify({snapshot,question}), signal:controller.signal, cache:"no-store"});
      let result;
      try { result = await response.json(); }
      catch { throw new Error("Сервер Netlify вернул не JSON (HTTP " + response.status + "). Проверьте журнал Functions."); }
      if (!response.ok) {
        if (response.status === 403) code = "";
        aiButton.textContent = code ? "ИИ: ошибка API" : "ИИ: правила / ввести код";
        throw new Error(result.error || "ИИ недоступен");
      }
      aiButton.textContent = "ИИ: реальный API";
      return result;
    } catch(e) {
      if (e.name === "AbortError") { aiButton.textContent = "ИИ: тайм-аут"; throw new Error("Истекло время ожидания модели"); }
      if (e instanceof TypeError) { aiButton.textContent = "ИИ: ошибка сети"; throw new Error("Браузер не смог отправить запрос к /jury-ai. Проверьте соединение и Network в Safari."); }
      throw e;
    } finally { clearTimeout(timer); }
  };
  window.CC_JURY_MARKET_VIEW = function() {
    const input = window.CC_JURY_INPUTS || {}, snap = cfg.market || {};
    const fieldLabels = {new:"Новые GPU", secondary:"Вторичный рынок РФ", world:"Мировой рынок", rent:"Аренда, ₽/GPU-час"};
    const fmt = v => new Intl.NumberFormat("ru-RU", {maximumFractionDigits:2}).format(v) + " ₽";
    const source = rows => rows.map(r => '<div style="font-size:13px;margin:6px 0"><a target="_blank" rel="noopener noreferrer" href="' + esc(r.url) + '">' + esc(r.label) + '</a> · ' + esc(r.date) + ' · ' + fmt(r.value) + '</div>').join("");
    const observations = [{"model":"H100","kind":"new","label":"ServerMall · NVIDIA DGX H100, новый, 8 × H100 SXM 80 ГБ","total":27015480,"qty":8,"url":"https://servermall.ru/catalog/servers/nvidia-dgx-h100-8-h100-sxm-80gb-2-xeon-platinum-8480c/","basis":"Цена от, с НДС; индексированная копия около 4 месяцев назад"},{"model":"H100","kind":"new","label":"ServerMall · Gigabyte G593-SD2-AAX1, новый, 8 × H100 SXM 80 ГБ","total":44148000,"qty":8,"url":"https://servermall.ru/catalog/servers/gigabyte-g593-sd2-aax1-8-h100-sxm-80gb/","basis":"Цена от, с НДС; индексированная копия около 4 месяцев назад"},{"model":"H200","kind":"new","label":"ServerMall · NVIDIA DGX H200, новый, 8 × H200 141 ГБ","total":64235160,"qty":8,"url":"https://servermall.ru/catalog/servers/nvidia-dgx-h200-8-h200-sxm-141gb-2-xeon-platinum-8480c/","basis":"Цена от, с НДС; индексированная копия около 4 месяцев назад"},{"model":"H200","kind":"new","label":"ServerMall · Gigabyte G893-SD1-AAX3, новый, 8 × H200 HGX","total":34939283,"qty":8,"url":"https://servermall.ru/sets/servery-dlya-ii/","basis":"Цена от, с НДС; индексированная копия около 2 дней назад"},{"model":"A100","kind":"new","label":"ServerMall · Supermicro SYS-420GP-TNAR+, новый, 8 × A100 80 ГБ","total":18616752,"qty":8,"url":"https://servermall.ru/sets/servery-s-8-gpu/","basis":"Цена от, с НДС; индексированная копия около 4 месяцев назад"},{"model":"A100","kind":"secondary","label":"ServerMall · Dell XE9680, refurbished, 8 × A100 80 ГБ SXM","total":17062500,"qty":8,"url":"https://servermall.ru/sets/servery-s-8-gpu/","basis":"Цена от, с НДС; индексированная копия около 4 месяцев назад"},{"model":"L40S","kind":"card","label":"ServerMall · отдельная новая L40S 48 ГБ","total":1066642,"qty":1,"url":"https://servermall.ru/solutions/gpu/","basis":"874 297 ₽ + 192 345 ₽ НДС; без платформы; индексированная копия около 2 месяцев назад"},{"model":"H100","kind":"rent","label":"immers.cloud · h100-1.16.64.160, 1 GPU 80 ГБ","total":341.77,"qty":1,"url":"https://immers.cloud/gpu/h100/","basis":"Цена ВМ за час; НДС не уточнён; индексированная копия около 3 месяцев назад"},{"model":"H200","kind":"rent","label":"immers.cloud · h200-2.24.256.160.nvlink, 2 GPU","total":839.97,"qty":2,"url":"https://immers.cloud/gpu/h200/","basis":"Цена ВМ за час; НДС не уточнён; индексированная копия около 2 месяцев назад"}];
    const purchase = observations.filter(r=>r.model==="H100" && r.kind==="new");
    const kind = {new:"Новый сервер",secondary:"Восстановленный сервер",card:"Отдельная карта",rent:"Аренда ВМ"};
    const refs = observations.map(r=>'<tr><td><b>'+esc(r.model)+'</b><br>'+kind[r.kind]+'</td><td><a href="'+esc(r.url)+'" target="_blank" rel="noopener noreferrer">'+esc(r.label)+'</a><div class="muted" style="font-size:12px">'+esc(r.basis)+'</div></td><td class="r num">'+fmt(r.total)+(r.kind==="rent"?" / ч":"")+'</td><td class="r num">'+r.qty+'</td><td class="r num"><b>'+fmt(r.total/r.qty)+'</b>'+(r.kind==="rent"?" / ч":"")+'</td></tr>').join("");
    const evidenceHtml = '<h2 style="margin-top:30px">Открытые рыночные предложения</h2><p class="muted">Собраны 08.12.2026 по индексированным страницам. Дата прайса не указана; требуется подтверждение у поставщика. Это предложения, а не сделки. Все значения ниже — справочные, не автоматическая оценка залога.</p><div class="card tblwrap" style="overflow:auto"><table class="tbl"><thead><tr><th>GPU / тип</th><th>Источник и конфигурация</th><th class="r">Цена предложения</th><th class="r">GPU</th><th class="r">На 1 GPU</th></tr></thead><tbody>'+refs+'</tbody></table></div><div class="card" style="padding:24px;margin-top:24px"><h2>Чувствительность оценки: Нейрокластер</h2><p class="muted">Выберите цену нового сервера H100. Сценарий заменяет только затратный вход (цена платформы / 8), сохраняя износ, прочие методы и условия кредита. Это не переоценка и не изменение сделки.</p><select class="inp" id="jury-quote" aria-label="Рыночное предложение">'+purchase.map((r,i)=>'<option value="'+i+'">'+esc(r.label)+' — '+fmt(r.total/r.qty)+'/GPU</option>').join("")+'</select><div id="jury-sensitivity" style="margin-top:16px"></div></div>';
    const html = Object.entries(input).map(([model, vals]) => {
      const sections = Object.entries(fieldLabels).map(([field,label]) => {
        const rows = (snap[model] || {})[field] || [];
        return '<div style="border-top:1px solid #d6ddd9;padding:12px 0"><b>' + label + '</b><div style="font-size:24px;font-weight:700;margin:3px 0">' + fmt(vals[field]) + '</div><div style="font-size:13px;color:' + (rows.length ? '#1b7259' : '#9d5a21') + '">' + (rows.length ? 'Медиана наблюдений: ' + rows.length : 'Демо-допущение, не рыночная котировка') + '</div>' + source(rows) + '</div>';
      }).join("");
      return '<div class="card" style="padding:24px"><h2>' + esc(model) + '</h2><p class="muted">Сравнительный метод: ' + (vals.comparative === "world" ? "мировой вход" : "вторичный рынок РФ") + '</p>' + sections + '</div>';
    }).join("");
    render("market", '<h1>Рыночные входы модели</h1><p class="sub">Срез фиксируется владельцем стенда. Цены не изменяются случайно и не выдаются за онлайн-котировки.</p><div class="info" style="margin-bottom:20px">Цены за GPU с сопоставимой долей серверной платформы; аренда — ₽ за GPU-час. Источники и дата наблюдения указаны отдельно. Незаполненные входы остаются демонстрационными.</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:16px">' + html + '</div>' + evidenceHtml);
    const select = $("#jury-quote"), target = $("#jury-sensitivity");
    const calc = () => {
      try {
        const r = purchase[Number(select.value)], a = window.CC_JURY_COST_SCENARIO(r.total/r.qty);
        const metrics = [["Затратный подход","cost"],["Расчётная рыночная стоимость","market"],["Расчётная ликвидационная стоимость","liquidation"],["Рекомендуемый лимит модели","maxLoan"],["Рекомендуемый LTV","ltv"]];
        const show=(v,k)=>k==="ltv"?(v*100).toFixed(1)+" %":fmt(v);
        target.innerHTML='<p class="muted">'+a.cards+' GPU · исходные параметры / сценарий с ценой предложения</p><div class="grid2" style="grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px">'+metrics.map(([label,k])=>'<div style="border:1px solid var(--line);border-radius:12px;padding:14px"><div class="muted">'+label+'</div><div style="font-size:13px;margin-top:6px">Исходно: '+show(a.base[k],k)+'</div><b style="font-size:21px">'+show(a.scenario[k],k)+'</b></div>').join("")+'</div><p class="muted" style="font-size:12px;margin-top:12px">Сценарий не подтверждает рыночную стоимость: необходимо учесть НДС, комплектацию, состояние и затраты на аренду. Данные портфеля не изменены.</p>';
      } catch(e) { target.textContent="Не удалось рассчитать сценарий: "+e.message; }
    };
    select.onchange=calc;calc();
  };
})();
function viewSecurity() {
  render("", '<h1>Безопасность стенда</h1><div class="card" style="padding:30px"><h2>Изолированная песочница</h2><p>Все изменения сделок, ролей и инцидентов остаются в текущей вкладке. Сброс возвращает исходный набор. Нет доступа к банковской базе, реальной почте и настройкам провайдера ИИ.</p><p>Серверный аудит, HMAC и промышленная аутентификация реализованы в основном MVP; этот стенд не является проверкой банковского контура.</p></div>');
}
