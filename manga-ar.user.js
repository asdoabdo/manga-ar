// ==UserScript==
// @name         مترجم المانجا للعربي
// @namespace    abdo.manga.arabic
// @version      1.4.0
// @updateURL    https://raw.githubusercontent.com/asdoabdo/manga-ar/main/manga-ar.user.js
// @downloadURL  https://raw.githubusercontent.com/asdoabdo/manga-ar/main/manga-ar.user.js
// @description  يترجم الكلام اللي جوه صور المانجا والويبتون للعربي ويكتبه فوق مكانه في الصفحة، باستخدام Gemini
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @connect      *
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  الإعدادات                                                          */
  /* ------------------------------------------------------------------ */
  const API = 'https://generativelanguage.googleapis.com/v1beta';
  const MIN_IMG = 250;          // أصغر صورة تعتبر صفحة مانجا (بكسل)
  const MAX_W = 1024;           // عرض الصورة اللي بتتبعت لـ Gemini
  const SLICE_RATIO = 3;        // أقصى طول للشريحة = العرض × الرقم ده (كل شريحة طلب لوحدها)
  const OVERLAP = 180;          // تداخل بين الشرائح عشان الفقاعة المقطوعة
  const BATCH = 60;             // الفصل كله في طلب واحد (لحد 60 جزء)
  const PREP_AHEAD = 60;        // نجهّز الفصل كله قبل ما نبعت
  const GAP_MS = 4500;          // المجاني: 15 طلب في الدقيقة، فنسيب 4.5 ثانية بين كل طلب
  const CACHE_MAX = 600;

  const S = {
    get key() { return GM_getValue('apiKey', ''); },
    set key(v) { GM_setValue('apiKey', (v || '').trim()); },
    get dialect() { return GM_getValue('dialect', 'fusha'); },
    set dialect(v) { GM_setValue('dialect', v); },
    get model() { return GM_getValue('model', 'auto'); },
    set model(v) { GM_setValue('model', (v || 'auto').trim() || 'auto'); },
    get sfx() { return GM_getValue('sfx', true); },
    set sfx(v) { GM_setValue('sfx', !!v); },
    get quality() { return GM_getValue('quality', 'fast'); },   // fast = Lite بس (سريع)، high = Flash الأول وبعدين Lite (أبطأ)
    set quality(v) { GM_setValue('quality', v); },
    get sites() { return GM_getValue('sites', {}); },
    set sites(v) { GM_setValue('sites', v); },
  };

  const host = location.hostname;
  const seriesKey = host + '/' + location.pathname.split('/').filter(Boolean).slice(0, 2).join('/');

  let enabled = false;          // بيبقى true بعد ما تدوس «ع» بس، ومفيش أي طلب قبلها
  let pending = 0, done = 0, lastError = '';
  const queue = [];
  let running = 0;
  const seen = new WeakSet();
  const overlays = new Map();   // img -> {layer, items}
  const recentLines = [];       // آخر جمل اتترجمت (للسياق)

  /* ------------------------------------------------------------------ */
  /*  أدوات عامة                                                          */
  /* ------------------------------------------------------------------ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest(Object.assign({}, opts, {
        onload: resolve,
        onerror: () => reject(new Error('network')),
        ontimeout: () => reject(new Error('timeout')),
        timeout: opts.timeout || 240000,
      }));
    });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1]);
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }

  /* ------------------------------------------------------------------ */
  /*  الكاش والقاموس                                                     */
  /* ------------------------------------------------------------------ */
  // مفتاح الكاش من محتوى الصورة نفسها مش من الرابط، عشان المواقع اللي بتغيّر الرابط كل مرة
  function imageKey(bmp) {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0, 16, 16);
    const d = g.getImageData(0, 0, 16, 16).data;
    let str = bmp.width + 'x' + bmp.height + ':';
    for (let i = 0; i < d.length; i += 4) str += ((d[i] >> 4) * 256 + (d[i + 1] >> 4) * 16 + (d[i + 2] >> 4)).toString(36) + ',';
    return hash(str) + hash(str.split('').reverse().join(''));
  }
  function cacheGet(key) { return GM_getValue('c:' + key + '|' + S.dialect, null); }
  function cacheSet(key, items) {
    const k = 'c:' + key + '|' + S.dialect;
    GM_setValue(k, items);
    const idx = GM_getValue('cidx', []);
    idx.push(k);
    while (idx.length > CACHE_MAX) GM_deleteValue(idx.shift());
    GM_setValue('cidx', idx);
  }
  function clearCache() {
    for (const k of GM_listValues()) if (k.startsWith('c:')) GM_deleteValue(k);
    GM_setValue('cidx', []);
  }
  function glossary() { return GM_getValue('g:' + seriesKey, {}); }
  function addGlossary(names) {
    if (!names || typeof names !== 'object') return;
    const g = glossary();
    let n = 0;
    for (const [k, v] of Object.entries(names)) {
      if (k && v && typeof v === 'string' && !g[k]) { g[k] = v; n++; }
    }
    if (n) {
      const keys = Object.keys(g);
      while (keys.length > 250) delete g[keys.shift()];
      GM_setValue('g:' + seriesKey, g);
    }
  }

  // عدّاد الطلبات: الحصة المجانية بتتجدد نص الليل بتوقيت كاليفورنيا (حوالي 10 الصبح في مصر)
  function quotaDay() { return new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10); }
  function usage() { const u = GM_getValue('usage', {}); return u.day === quotaDay() ? u : { day: quotaDay(), n: 0, byModel: {} }; }
  function countRequest(model) { const u = usage(); u.n++; u.byModel[model] = (u.byModel[model] || 0) + 1; GM_setValue('usage', u); }

  /* ------------------------------------------------------------------ */
  /*  اختيار موديل Gemini                                                */
  /* ------------------------------------------------------------------ */
  let modelList = null, modelIdx = 0;

  async function getModels() {
    if (S.model !== 'auto') return [S.model];
    if (modelList) return modelList;
    try {
      const r = await gmRequest({ method: 'GET', url: API + '/models?pageSize=200', headers: { 'x-goog-api-key': S.key } });
      const data = JSON.parse(r.responseText);
      const names = (data.models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m) => m.name.replace(/^models\//, ''))
        .filter((n) => /gemini/.test(n) && /flash/.test(n) && !/image|tts|live|audio|embed|native|robotics|transcribe|translate|computer/.test(n));
      const ver = (n) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1]);
      const score = (n) => ver(n) * 10 - (/preview|exp/.test(n) ? 1 : 0) - (/latest/.test(n) ? 0.5 : 0);
      const full = names.filter((n) => !/lite/.test(n)).sort((a, b) => score(b) - score(a));
      const lite = names.filter((n) => /lite/.test(n)).sort((a, b) => score(b) - score(a));
      // المجاني: Flash-Lite بيسمح بـ 500 طلب في اليوم، وFlash العادي 20 بس، فنبدأ بـ Lite
      // عالية: Flash الأول (20 طلب في اليوم = 20 فصل)، ولما يخلص نكمّل بـ Lite (500 في اليوم)
      modelList = S.quality === 'fast' ? lite : full.concat(lite);
    } catch (e) { /* هنستخدم الافتراضي */ }
    if (!modelList || !modelList.length) modelList = S.quality === 'fast' ? ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] : ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
    return modelList;
  }

  /* ------------------------------------------------------------------ */
  /*  الطلب من Gemini                                                    */
  /* ------------------------------------------------------------------ */
  function buildPrompt(n) {
    const dialect = S.dialect === 'egy'
      ? 'Egyptian colloquial Arabic (عامية مصرية) that sounds natural and alive, like a good Egyptian fan translation.'
      : 'simple, fluent Modern Standard Arabic (فصحى بسيطة) like professional Arabic manga releases.';
    const g = glossary();
    const gl = Object.keys(g).length ? '\nGlossary (always use these Arabic spellings): ' + JSON.stringify(g) : '';
    const ctx = recentLines.length ? '\nPrevious lines from this chapter, for context only: ' + recentLines.slice(-15).join(' | ') : '';
    return `You are a professional manga/manhwa/webtoon translator into Arabic.
You receive ${n} image(s), each labelled "IMAGE n" right before it. They are consecutive parts of the same chapter, in reading order. Treat each image SEPARATELY for coordinates, but use the story context across them.
For EVERY image find every piece of readable story text: speech bubbles, thought bubbles, narration boxes, text written on the art, signs, notes, system windows, and sound effects.
IGNORE: scanlation group credits, website names, watermarks, page numbers, ads.
For each text return:
- "box_2d": [ymin, xmin, ymax, xmax] normalized 0-1000 relative to THAT image only, covering the text block (for a bubble: the inner white area that holds the text)
- "kind": "bubble" | "box" | "art" | "sfx"  (box = narration/caption/system box; art = text drawn on the picture)
- "src": original text
- "ar": Arabic translation in ${dialect} Translate the meaning, tone and emotion of the scene (who is speaking, anger, joke, whisper), never word-for-word. Keep it about as short as the original so it fits the space. For sfx use a short Arabic sound word or a 1-2 word meaning. Use only Arabic letters (no Persian letters).
- "bg": background colour right behind the text as hex (e.g. "#ffffff")
- "fg": text colour as hex
Also return "names": an object mapping any NEW character names, skills, places or titles you met (original -> Arabic spelling).${gl}${ctx}
Answer ONLY with JSON: {"images":[{"n":1,"items":[...]},{"n":2,"items":[...]}],"names":{...}} with exactly ${n} entries in "images", in order, even when an image has no text ("items": []).`;
  }

  function parseJSON(text) {
    let t = (text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    try { return JSON.parse(t); } catch (e) {}
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
    return null;
  }

  let nextSlot = 0;
  async function rateGate() {
    const now = Date.now();
    const wait = Math.max(0, nextSlot - now);
    nextSlot = Math.max(now, nextSlot) + GAP_MS;
    if (wait) await sleep(wait);
  }

  async function askGemini(slicesB64) {
    if (!S.key) throw new Error('NO_KEY');
    const models = await getModels();
    const body = JSON.stringify({
      contents: [{
        role: 'user',
        parts: [{ text: buildPrompt(slicesB64.length) }]
          .concat(...slicesB64.map((d, i) => [{ text: 'IMAGE ' + (i + 1) + ':' }, { inline_data: { mime_type: 'image/jpeg', data: d } }])),
      }],
      generationConfig: { temperature: 0.3, responseMimeType: 'application/json', maxOutputTokens: 60000 },
    });

    let tries = 0;
    while (true) {
      const model = models[Math.min(modelIdx, models.length - 1)];
      await rateGate();
      countRequest(model);
      const r = await gmRequest({
        method: 'POST',
        url: `${API}/models/${model}:generateContent`,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key },
        data: body,
      });
      if (r.status === 200) {
        const data = JSON.parse(r.responseText);
        const text = ((data.candidates || [])[0]?.content?.parts || []).map((p) => p.text || '').join('');
        const out = parseJSON(text);
        if (!out) throw new Error('رد Gemini مش مفهوم');
        return out;
      }
      const msg = (r.responseText || '').slice(0, 600);
      if (r.status === 400 && /API key not valid|API_KEY_INVALID/i.test(msg)) throw new Error('BAD_KEY');
      const daily = r.status === 429 && /limit: 0\b|PerDay|per day/i.test(msg);
      const modelProblem = r.status === 404 || (r.status === 400 && /model|not supported|not found/i.test(msg)) || daily;
      if (modelProblem && S.model === 'auto' && modelIdx < models.length - 1) { modelIdx++; continue; }
      if (daily) throw new Error('خلصت الحصة المجانية النهارده. بتتجدد الساعة 10 الصبح بتوقيت مصر تقريبًا.');
      if (r.status === 503 && tries >= 1 && S.model === 'auto' && modelIdx < models.length - 1) { modelIdx++; tries = 0; continue; }   // الموديل زحمة: نجرب اللي بعده
      if ((r.status === 429 || r.status >= 500) && tries < 6) {
        tries++;
        const m = msg.match(/retryDelay"?\s*:\s*"?(\d+)/i);
        const wait = ((m ? +m[1] : 0) || 15 * tries) * 1000 + 1000;
        nextSlot = Math.max(nextSlot, Date.now() + wait);   // نهدّي كل الطلبات مش ده بس
        await sleep(wait);
        continue;
      }
      throw new Error('Gemini ' + r.status + ': ' + msg.slice(0, 160));
    }
  }

  /* ------------------------------------------------------------------ */
  /*  تجهيز الصورة: تنزيلها وتقطيعها                                    */
  /* ------------------------------------------------------------------ */
  async function loadBitmap(img) {
    const url = img.currentSrc || img.src;
    let blob;
    if (url.startsWith('blob:') || url.startsWith('data:')) {
      // مواقع زي vortexscans بتعرض الصورة من blob: والسكريبت في Firefox مش مسموحله ينزّلها،
      // فناخد الصورة المعروضة نفسها من الصفحة
      if (!img.complete || !img.naturalWidth) await new Promise((r) => img.addEventListener('load', r, { once: true }));
      try { return await createImageBitmap(img); } catch (e) {}
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        return await createImageBitmap(c);
      } catch (e) {}
      blob = await (await fetch(url)).blob();
    } else {
      const r = await gmRequest({ method: 'GET', url, responseType: 'blob', headers: { Referer: location.href } });
      if (r.status && r.status >= 400) throw new Error('مش قادر أنزل الصورة (' + r.status + ')');
      blob = r.response;
    }
    return createImageBitmap(blob);
  }

  function isBlank(c) {
    const t = document.createElement('canvas');
    t.width = 48; t.height = Math.max(8, Math.round(48 * c.height / c.width));
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, t.width, t.height);
    const d = g.getImageData(0, 0, t.width, t.height).data;
    let min = 255, max = 0;
    for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; if (v < min) min = v; if (v > max) max = v; }
    return max - min < 18;
  }

  async function sliceBitmap(bmp) {
    const W = bmp.width, H = bmp.height;
    const s = Math.min(1, MAX_W / W);
    const sliceH = Math.round(Math.min(H, W * SLICE_RATIO));
    const slices = [];
    let y = 0;
    while (true) {
      const h = Math.min(sliceH, H - y);
      const c = document.createElement('canvas');
      c.width = Math.round(W * s); c.height = Math.round(h * s);
      c.getContext('2d').drawImage(bmp, 0, y, W, h, 0, 0, c.width, c.height);
      // الأجزاء الفاضية (لون واحد تقريبًا) مش بنبعتها، توفيرًا للحصة
      if (isBlank(c)) { slices.push({ y, h, b64: null }); }
      else {
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
        slices.push({ y, h, b64: await blobToBase64(blob) });
      }
      if (y + h >= H) break;
      y += sliceH - OVERLAP;
    }
    return { W, H, slices };
  }

  function toHex(c, def) {
    if (Array.isArray(c) && c.length >= 3) return '#' + c.slice(0, 3).map((v) => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('');
    return /^#[0-9a-f]{3,8}$/i.test(c || '') ? c : def;
  }

  // يحوّل إحداثيات الشريحة لنسبة من الصورة كلها، ويشيل المكرر في منطقة التداخل
  function mapSlice(res, W, H, sl, isFirst, isLast) {
    const out = [];
    for (const it of res.items || []) {
      const b = [].concat(it.box_2d || []).flat(3).map(Number);   // ساعات بيرجع [[...]]
      if (!Array.isArray(b) || b.length !== 4 || !it.ar) continue;
      const y1 = sl.y + (b[0] / 1000) * sl.h, y2 = sl.y + (b[2] / 1000) * sl.h;
      const cy = (y1 + y2) / 2;
      if (!isLast && cy > sl.y + sl.h - OVERLAP / 2) continue;
      if (!isFirst && cy < sl.y + OVERLAP / 2) continue;
      out.push({
        x: b[1] / 1000, w: (b[3] - b[1]) / 1000,
        y: y1 / H, h: (y2 - y1) / H,
        kind: (['bubble','box','art','sfx'].includes(it.kind || it.label) ? (it.kind || it.label) : 'bubble'), ar: String(it.ar), src: String(it.src || ''),
        bg: toHex(it.bg, '#ffffff'),
        fg: toHex(it.fg, '#111111'),
      });
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /*  الرسم فوق الصفحة                                                   */
  /* ------------------------------------------------------------------ */
  const root = document.createElement('div');
  root.id = 'mtar-root';
  root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483600;overflow:hidden;';

  const style = document.createElement('style');
  style.textContent = `
  #mtar-root .mtar-layer{position:fixed;pointer-events:none;}
  #mtar-root .mtar-t{position:absolute;pointer-events:auto;display:flex;align-items:center;justify-content:center;
    text-align:center;direction:rtl;unicode-bidi:plaintext;box-sizing:border-box;overflow:hidden;
    font-family:'Noto Naskh Arabic','Noto Sans Arabic','Cairo','Tajawal','Segoe UI',Tahoma,sans-serif;
    font-weight:700;line-height:1.3;word-break:normal;overflow-wrap:break-word;padding:2px;transition:opacity .15s;}
  #mtar-root .mtar-t.bubble{border-radius:38%;}
  #mtar-root .mtar-t.box{border-radius:4px;}
  #mtar-root .mtar-t.art{border-radius:8px;background:rgba(255,255,255,.94)!important;color:#111!important;}
  #mtar-root .mtar-t.sfx{background:transparent!important;color:#fff!important;padding:0!important;overflow:visible;
    text-shadow:-1.5px -1.5px 0 #000,1.5px -1.5px 0 #000,-1.5px 1.5px 0 #000,1.5px 1.5px 0 #000,0 -1.5px 0 #000,0 1.5px 0 #000,-1.5px 0 0 #000,1.5px 0 0 #000;}
  #mtar-root .mtar-t.off{opacity:0;}
  #mtar-btn{position:fixed;left:12px;bottom:84px;z-index:2147483647;width:48px;height:48px;border-radius:50%;
    border:none;font:700 20px Tahoma,sans-serif;color:#fff;background:#555;opacity:.85;pointer-events:auto;
    -webkit-tap-highlight-color:transparent;touch-action:manipulation;}
  #mtar-btn.on{background:#0a8f4e;}
  #mtar-btn .n{position:absolute;top:-6px;right:-6px;min-width:20px;height:20px;border-radius:10px;background:#fff;
    color:#111;font:700 11px Tahoma,sans-serif;line-height:20px;padding:0 4px;}
  #mtar-btn .n:empty{display:none;}
  #mtar-panel{position:fixed;left:8px;right:8px;bottom:140px;z-index:2147483647;background:#fff;color:#111;
    border-radius:14px;padding:14px;direction:rtl;font:15px Tahoma,sans-serif;pointer-events:auto;
    border:1px solid #ddd;max-width:440px;margin:auto;}
  #mtar-panel label{display:block;margin:8px 0 4px;font-weight:700;}
  #mtar-panel input,#mtar-panel select{width:100%;box-sizing:border-box;padding:9px;font-size:15px;border:1px solid #bbb;border-radius:8px;direction:ltr;}
  #mtar-panel select{direction:rtl;}
  #mtar-panel .row{display:flex;gap:8px;margin-top:12px;}
  #mtar-panel button{flex:1;padding:10px;border:none;border-radius:8px;font:700 14px Tahoma,sans-serif;background:#eee;color:#111;}
  #mtar-panel button.p{background:#0a8f4e;color:#fff;}
  #mtar-panel .err{color:#b00020;font-size:13px;margin-top:8px;white-space:pre-wrap;}
  #mtar-panel .hint{color:#555;font-size:12px;margin-top:4px;}
  `;

  function fitText(el, max) {
    let lo = 8, hi = max || 44, best = 8;
    const fits = () => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      el.style.fontSize = mid + 'px';
      if (fits()) { best = mid; lo = mid + 1; } else hi = mid - 1;
    }
    el.style.fontSize = best + 'px';
    // لو العربي أطول من المكان: كبّر المربع لتحت وفوق بالتساوي
    if (best <= 9 && !fits()) {
      const need = el.scrollHeight - el.clientHeight;
      el.style.top = (parseFloat(el.style.top) - need / 2) + 'px';
      el.style.height = (el.clientHeight + need + 4) + 'px';
    }
  }

  function renderOverlay(img, items) {
    const old = overlays.get(img);
    if (old) old.layer.remove();
    const layer = document.createElement('div');
    layer.className = 'mtar-layer';
    root.appendChild(layer);
    const els = items.filter((it) => S.sfx || it.kind !== 'sfx').map((it) => {
      const d = document.createElement('div');
      d.className = 'mtar-t ' + it.kind;
      d.textContent = it.ar;
      d.title = it.src;
      if (it.kind === 'bubble' || it.kind === 'box') { d.style.background = it.bg; d.style.color = it.fg; }
      d.addEventListener('click', (e) => { e.stopPropagation(); d.classList.toggle('off'); });
      layer.appendChild(d);
      return { d, it };
    });
    overlays.set(img, { layer, els, w: 0 });
    positionAll();
  }

  function positionOne(img, o) {
    if (!img.isConnected) { o.layer.remove(); overlays.delete(img); return; }
    const r = img.getBoundingClientRect();
    const vis = r.bottom > -200 && r.top < innerHeight + 200 && r.width > 0 && enabled;
    o.layer.style.display = vis ? '' : 'none';
    if (!vis) return;
    o.layer.style.left = r.left + 'px';
    o.layer.style.top = r.top + 'px';
    o.layer.style.width = r.width + 'px';
    o.layer.style.height = r.height + 'px';
    if (Math.abs(o.w - r.width) > 1 || Math.abs((o.h || 0) - r.height) > 1) {
      o.w = r.width; o.h = r.height;
      for (const { d, it } of o.els) {
        const pad = it.kind === 'bubble' ? 0.04 : 0.03;   // نغطي الكلام الأصلي كويس
        const x = (it.x - pad * it.w) * r.width, w = it.w * (1 + 2 * pad) * r.width;
        const y = (it.y - pad * it.h) * r.height, h = it.h * (1 + 2 * pad) * r.height;
        d.style.left = x + 'px'; d.style.top = y + 'px';
        d.style.width = Math.max(w, 24) + 'px'; d.style.height = Math.max(h, 16) + 'px';
        // الفقاعة بيضاوي: نبعد الكلام عن الحواف عشان الأطراف متتقصش
        d.style.padding = it.kind === 'bubble' ? `${h * 0.07}px ${w * 0.11}px` : '2px 4px';
        fitText(d, it.kind === 'sfx' ? 22 : 24);
      }
    }
  }

  let rafQ = false;
  function positionAll() {
    if (rafQ) return;
    rafQ = true;
    requestAnimationFrame(() => {
      rafQ = false;
      for (const [img, o] of overlays) positionOne(img, o);
    });
  }

  /* ------------------------------------------------------------------ */
  /*  الطابور                                                            */
  /* ------------------------------------------------------------------ */
  function isPage(img) {
    return img.naturalWidth >= MIN_IMG && img.naturalHeight >= MIN_IMG && img.getBoundingClientRect().width >= 180;
  }

  function enqueue(img) {
    if (seen.has(img) || !isPage(img)) return;
    seen.add(img);
    queue.push(img);
    pending++;
    updateBtn();
    pump();
  }

  // الأجزاء الجاهزة للإرسال: {st, i} — st حالة الصورة
  const sliceQueue = [];
  let preparing = false, sending = false;
  const attempts = new WeakMap();

  const prio = (el) => el.getBoundingClientRect().top + scrollY;   // ترتيب الفصل من فوق لتحت

  function pump() { prepLoop(); sendLoop(); }

  // بنجهّز الصور بالترتيب: ننزّلها ونقطّعها، أو نعرضها من الكاش
  async function prepLoop() {
    if (preparing) return;
    preparing = true;
    try {
      while (enabled && queue.length && sliceQueue.length < PREP_AHEAD) {
        queue.sort((a, b) => prio(a) - prio(b));
        const img = queue.shift();
        try {
          const bmp = await loadBitmap(img);
          const key = imageKey(bmp);
          img.dataset.mtarKey = key;
          const cached = cacheGet(key);
          if (cached) {
            img.dataset.mtarDone = '1';
            if (cached.length) renderOverlay(img, cached);
            pending--; updateBtn();
            continue;
          }
          const { W, H, slices } = await sliceBitmap(bmp);
          const real = slices.map((sl, i) => i).filter((i) => slices[i].b64);
          const st = { img, key, W, H, slices, items: [], left: real.length, failed: false };
          if (!real.length) { img.dataset.mtarDone = '1'; cacheSet(key, []); pending--; updateBtn(); continue; }
          real.forEach((i) => sliceQueue.push({ st, i }));
        } catch (e) {
          failImage(img, e.message);
        }
        sendLoop();
      }
    } finally {
      preparing = false;
    }
  }

  // بنبعت كل BATCH أجزاء في طلب واحد
  async function sendLoop() {
    if (sending) return;
    sending = true;
    try {
      while (enabled && sliceQueue.length) {
        // لو فيه صور لسه بتتجهز، نستنى لحظة عشان الطلب يتملي
        // نستنى لحد ما كل صور الفصل تتجهز، عشان تتبعت كلها في طلب واحد
        while (sliceQueue.length < BATCH && (preparing || queue.length)) await sleep(300);
        const batch = sliceQueue.splice(0, BATCH);
        try {
          const res = await askGemini(batch.map((b) => b.st.slices[b.i].b64));
          addGlossary(res.names);
          const arr = Array.isArray(res) ? res : (res.images || (batch.length === 1 && res.items ? [res] : []));
          batch.forEach((b, k) => {
            const entry = arr.find((x) => +x.n === k + 1) || arr[k] || { items: [] };
            const { st, i } = b;
            const part = mapSlice(entry, st.W, st.H, st.slices[i], i === 0, i === st.slices.length - 1);
            st.items = st.items.concat(part);
            for (const it of part) if (it.kind !== 'sfx') recentLines.push(it.src.replace(/\s+/g, ' ').slice(0, 80) + ' => ' + it.ar.slice(0, 80));
            while (recentLines.length > 30) recentLines.shift();
            if (st.items.length) renderOverlay(st.img, st.items);   // نعرض الترجمة أول بأول
            if (--st.left === 0) {
              st.img.dataset.mtarDone = '1';
              cacheSet(st.key, st.items);
              done++; pending--;
              if (lastError && !/الحصة/.test(lastError)) lastError = '';
              updateBtn();
            }
          });
        } catch (e) {
          const m = e.message;
          if (m === 'NO_KEY' || m === 'BAD_KEY') {
            lastError = m === 'NO_KEY' ? 'لازم تحط مفتاح Gemini الأول.' : 'المفتاح غلط. اتأكد إنك نسخته كامل.';
            for (const b of batch.concat(sliceQueue)) seen.delete(b.st.img);
            sliceQueue.length = 0; queue.length = 0; pending = 0;
            openPanel(); updateBtn(true);
            break;
          }
          lastError = m;
          const imgs = [...new Set(batch.map((b) => b.st))];
          for (const st of imgs) {
            if (st.failed) continue;
            // نشيل باقي أجزاء الصورة دي ونعيدها كلها بعدين
            for (let q = sliceQueue.length - 1; q >= 0; q--) if (sliceQueue[q].st === st) sliceQueue.splice(q, 1);
            st.failed = true;
            failImage(st.img, m);
          }
        }
        prepLoop();
      }
    } finally {
      sending = false;
    }
  }

  function failImage(img, m) {
    lastError = m;
    pending--;
    const n = (attempts.get(img) || 0) + 1;
    attempts.set(img, n);
    if (n < 4 && !/الحصة/.test(m)) {
      setTimeout(() => { seen.delete(img); enqueue(img); }, 10000 * n);
    } else {
      seen.delete(img);
    }
    updateBtn(true);
  }

  /* ------------------------------------------------------------------ */
  /*  مراقبة الصفحة                                                      */
  /* ------------------------------------------------------------------ */
  function scan() {}   // مفيش ترجمة تلقائية: كله بيبدأ من زرار «ع»

  const docTop = (el) => el.getBoundingClientRect().top + scrollY;

  // بننزل في الصفحة بنفسنا عشان الصور اللي بتحمّل وانت بتنزل (lazy) تحمّل، وبعدين نرجعك مكانك
  async function loadWholePage() {
    const start = scrollY;
    document.querySelectorAll('img[loading="lazy"]').forEach((i) => { i.loading = 'eager'; });
    btn.querySelector('.n').textContent = '⇣';
    let last = -1, same = 0;
    for (let k = 0; k < 400; k++) {
      scrollBy(0, innerHeight * 0.9);
      await sleep(180);
      const h = document.documentElement.scrollHeight;
      if (scrollY + innerHeight >= h - 5) { if (h === last && ++same >= 3) break; } else same = 0;
      last = h;
    }
    const waiting = [...document.images].filter((i) => !i.complete);
    if (waiting.length) {
      await Promise.race([
        Promise.all(waiting.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
        sleep(8000),
      ]);
    }
    scrollTo(0, start);
    await sleep(150);
  }

  // لمّا تدوس «ع»: نحمّل الفصل كله، ونلم كل صوره بالترتيب ونترجمها
  async function translateAll() {
    lastError = '';
    mount();
    const pageImgs = () => [...document.images].filter((i) => i.isConnected && i.complete && i.naturalWidth && isPage(i));
    // لو كل الصور اللي ظاهرة متترجمة خلاص: الدوسة تخفي/تظهر الترجمة
    const now = pageImgs();
    if (overlays.size && now.length && now.every((i) => overlays.has(i) || (i.dataset.mtarDone === '1')) && !(pending > 0)) {
      enabled = !enabled; updateBtn(); positionAll(); return;
    }
    enabled = true; updateBtn();
    await loadWholePage();
    const list = pageImgs().sort((a, b) => docTop(a) - docTop(b));
    if (!list.length) {
      lastError = 'مفيش صور مانجا في الصفحة دي.';
      updateBtn(true);
      return;
    }
    for (const img of list) enqueue(img);
    updateBtn();
    positionAll();
  }

  /* ------------------------------------------------------------------ */
  /*  الزرار ولوحة الإعدادات                                            */
  /* ------------------------------------------------------------------ */
  const btn = document.createElement('button');
  btn.id = 'mtar-btn';
  btn.innerHTML = 'ع<span class="n"></span>';

  function updateBtn(err) {
    btn.classList.toggle('on', enabled);
    const n = btn.querySelector('.n');
    n.textContent = err && lastError ? '!' : (enabled && pending > 0 ? String(pending) : '');
  }

  let pressT = null, longFired = false;
  btn.addEventListener('pointerdown', () => {
    longFired = false;
    pressT = setTimeout(() => { longFired = true; openPanel(); }, 600);
  });
  btn.addEventListener('pointerup', () => clearTimeout(pressT));
  btn.addEventListener('pointercancel', () => clearTimeout(pressT));
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
  btn.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    if (longFired) return;
    if (!S.key) { openPanel(); return; }
    translateAll();
  });

  function openPanel() {
    let p = document.getElementById('mtar-panel');
    if (p) { p.remove(); return; }
    p = document.createElement('div');
    p.id = 'mtar-panel';
    p.innerHTML = `
      <div style="font-weight:700;font-size:17px">مترجم المانجا للعربي</div>
      <label>مفتاح Gemini</label>
      <input id="mtar-key" type="password" placeholder="AIza..." autocomplete="off">
      <div class="hint">بتجيبه من aistudio.google.com/apikey</div>
      <label>لغة الترجمة</label>
      <select id="mtar-dia">
        <option value="fusha">فصحى بسيطة</option>
        <option value="egy">عامية مصرية</option>
      </select>
      <label>الجودة</label>
      <select id="mtar-q">
        <option value="fast">سريعة (حوالي 15-30 ثانية للفصل، 500 فصل في اليوم)</option>
        <option value="high">عالية (أبطأ، دقيقة لـ 2 للفصل، 20 فصل في اليوم وبعدها سريعة لوحدها)</option>
      </select>
      <label style="display:flex;gap:8px;align-items:center"><input id="mtar-sfx" type="checkbox" style="width:auto"> ترجم المؤثرات الصوتية (BOOM، CRASH...)</label>
      <label>الموديل</label>
      <input id="mtar-model" placeholder="auto">
      <div class="hint">سيبه auto وهو يختار أحسن موديل Flash متاح ليك. الموديل الحالي: <span id="mtar-cur">—</span></div>
      <div class="hint" id="mtar-usage"></div>
      <div class="err" id="mtar-err"></div>
      <div class="row"><button class="p" id="mtar-save">حفظ</button><button id="mtar-close">قفل</button></div>
      <div class="row"><button id="mtar-hide">${enabled ? 'اخفي الترجمة' : 'اظهر الترجمة'}</button><button id="mtar-redo">أعد ترجمة الصفحة</button></div>
      <div class="row"><button id="mtar-clear">امسح الكاش</button></div>
      <div class="hint">دوسة على «ع» = ترجم الفصل كله (الأداة بتنزل في الصفحة لوحدها عشان الصور تحمّل). ولو الفصل متترجم، الدوسة بتخفي/تظهر الترجمة.</div>`;
    (document.body || document.documentElement).appendChild(p);
    p.querySelector('#mtar-key').value = S.key;
    p.querySelector('#mtar-dia').value = S.dialect;
    p.querySelector('#mtar-model').value = S.model;
    p.querySelector('#mtar-sfx').checked = S.sfx;
    p.querySelector('#mtar-q').value = S.quality;
    const u = usage();
    p.querySelector('#mtar-usage').textContent = 'طلبات النهارده: ' + u.n + (Object.keys(u.byModel).length ? '  (' + Object.entries(u.byModel).map(([m, n]) => m.replace('gemini-', '') + ': ' + n).join('، ') + ')' : '') + ' — الحصة بتتجدد حوالي 10 الصبح.';
    p.querySelector('#mtar-err').textContent = lastError;
    p.querySelector('#mtar-cur').textContent = modelList ? modelList[Math.min(modelIdx, modelList.length - 1)] : (S.model === 'auto' ? 'لسه' : S.model);
    p.querySelector('#mtar-save').onclick = () => {
      const oldDia = S.dialect;
      S.key = p.querySelector('#mtar-key').value;
      S.dialect = p.querySelector('#mtar-dia').value;
      S.model = p.querySelector('#mtar-model').value;
      const sfxChanged = S.sfx !== p.querySelector('#mtar-sfx').checked;
      S.sfx = p.querySelector('#mtar-sfx').checked;
      S.quality = p.querySelector('#mtar-q').value;
      modelList = null; modelIdx = 0; lastError = '';
      p.remove();
      if (S.key && overlays.size && (oldDia !== S.dialect || sfxChanged)) redo();
      updateBtn();
    };
    p.querySelector('#mtar-close').onclick = () => p.remove();
    p.querySelector('#mtar-hide').onclick = () => { enabled = !enabled; p.remove(); updateBtn(); positionAll(); };
    p.querySelector('#mtar-redo').onclick = () => { p.remove(); redo(true); };
    p.querySelector('#mtar-clear').onclick = () => { clearCache(); p.querySelector('#mtar-err').textContent = 'اتمسح.'; };
  }

  function redo(dropCache) {
    for (const [img, o] of overlays) {
      o.layer.remove();
      if (dropCache && img.dataset.mtarKey) GM_deleteValue('c:' + img.dataset.mtarKey + '|' + S.dialect);
    }
    overlays.clear();
    for (const img of document.images) { seen.delete(img); delete img.dataset.mtarDone; }
    queue.length = 0; sliceQueue.length = 0; pending = 0; recentLines.length = 0;
    translateAll();
  }

  /* ------------------------------------------------------------------ */
  /*  التشغيل                                                            */
  /* ------------------------------------------------------------------ */
  // بعض المواقع (Next.js / React) بتعيد بناء الصفحة وتشيل أي حاجة اتضافت، فنرجّعها
  function mount() {
    const host = document.body || document.documentElement;
    if (!style.isConnected) (document.head || document.documentElement).appendChild(style);
    if (!root.isConnected) host.appendChild(root);
    if (!btn.isConnected) host.appendChild(btn);
  }

  function boot() {
    mount();
    updateBtn();
    new MutationObserver(() => { mount(); scan(); positionAll(); }).observe(document.documentElement, { childList: true, subtree: true });
    setInterval(mount, 1500);
    addEventListener('scroll', positionAll, { capture: true, passive: true });
    addEventListener('resize', positionAll, { passive: true });
    setInterval(positionAll, 1000);
    scan();
    try { GM_registerMenuCommand('إعدادات مترجم المانجا', openPanel); } catch (e) {}
  }

  boot();
})();
