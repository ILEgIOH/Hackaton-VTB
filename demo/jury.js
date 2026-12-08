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
    const html = Object.entries(input).map(([model, vals]) => {
      const sections = Object.entries(fieldLabels).map(([field,label]) => {
        const rows = (snap[model] || {})[field] || [];
        return '<div style="border-top:1px solid #d6ddd9;padding:12px 0"><b>' + label + '</b><div style="font-size:24px;font-weight:700;margin:3px 0">' + fmt(vals[field]) + '</div><div style="font-size:13px;color:' + (rows.length ? '#1b7259' : '#9d5a21') + '">' + (rows.length ? 'Медиана наблюдений: ' + rows.length : 'Демо-допущение, не рыночная котировка') + '</div>' + source(rows) + '</div>';
      }).join("");
      return '<div class="card" style="padding:24px"><h2>' + esc(model) + '</h2><p class="muted">Сравнительный метод: ' + (vals.comparative === "world" ? "мировой вход" : "вторичный рынок РФ") + '</p>' + sections + '</div>';
    }).join("");
    render("market", '<h1>Рыночные входы модели</h1><p class="sub">Срез фиксируется владельцем стенда. Цены не изменяются случайно и не выдаются за онлайн-котировки.</p><div class="info" style="margin-bottom:20px">Цены за GPU с сопоставимой долей серверной платформы; аренда — ₽ за GPU-час. Источники и дата наблюдения указаны отдельно. Незаполненные входы остаются демонстрационными.</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:16px">' + html + '</div>');
  };
})();
function viewSecurity() {
  render("", '<h1>Безопасность стенда</h1><div class="card" style="padding:30px"><h2>Изолированная песочница</h2><p>Все изменения сделок, ролей и инцидентов остаются в текущей вкладке. Сброс возвращает исходный набор. Нет доступа к банковской базе, реальной почте и настройкам провайдера ИИ.</p><p>Серверный аудит, HMAC и промышленная аутентификация реализованы в основном MVP; этот стенд не является проверкой банковского контура.</p></div>');
}
