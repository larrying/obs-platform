/* eslint-disable */
// API Reference（零依赖）：读 /api/v1/openapi.json，渲染「左侧目录 + 单页接口」。
// 版式参考 SigNoz API 参考站：一次只看一个接口，参数表 / 请求体 / 响应示例 / 代码示例 / Try it。
(function () {
  var SPEC = null, SPEC_URL = '/api/v1/openapi.json';
  var TOKEN_KEY = 'obs:apiToken';
  var navEl = document.getElementById('nav');
  var mainEl = document.getElementById('main');
  var searchEl = document.getElementById('search');
  var tokEl = document.getElementById('tok');
  tokEl.value = localStorage.getItem(TOKEN_KEY) || '';
  tokEl.onchange = function () { localStorage.setItem(TOKEN_KEY, tokEl.value.trim()); };

  // ---------------- 工具 ----------------
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function resolve(ref) {
    if (!ref || ref.indexOf('#/') !== 0) return null;
    return ref.slice(2).split('/').reduce(function (o, k) { return o && o[k]; }, SPEC);
  }
  function deref(s) {
    var seen = 0;
    while (s && s.$ref && seen++ < 20) s = resolve(s.$ref) || {};
    return s || {};
  }
  function typeName(s) {
    s = deref(s);
    if (s.oneOf || s.anyOf) return 'anyOf';
    if (s.allOf) return 'allOf';
    if (s.type === 'array') return 'array<' + typeName(s.items || {}) + '>';
    if (s.enum) return (s.type || 'string') + ' enum';
    return s.type || (s.properties ? 'object' : (s.additionalProperties ? 'map' : 'any'));
  }
  function inlineMd(s) {
    return esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  }
  // 极简 markdown：标题 / 列表 / 表格 / 代码块 / 段落 / 分隔线
  function md(src) {
    if (!src) return el('div');
    var out = el('div', 'md');
    var lines = String(src).replace(/\r/g, '').split('\n');
    var i = 0;
    function flushTable(rows) {
      if (!rows.length) return;
      var t = el('table');
      var head = rows.shift();
      var thead = el('thead'), tr = el('tr');
      head.forEach(function (c) { tr.appendChild(el('th', null, c.trim())); });
      thead.appendChild(tr); t.appendChild(thead);
      var tb = el('tbody');
      rows.forEach(function (r) {
        var tr2 = el('tr');
        r.forEach(function (c) {
          var td = el('td'); td.innerHTML = inlineMd(c.trim()); tr2.appendChild(td);
        });
        tb.appendChild(tr2);
      });
      t.appendChild(tb); out.appendChild(t);
    }
    while (i < lines.length) {
      var line = lines[i];
      if (/^```/.test(line)) {
        var lang = line.slice(3).trim(), buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        out.appendChild(codeBlock(lang || 'text', buf.join('\n')));
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        var rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          var cells = lines[i].trim().replace(/^\||\|$/g, '').split('|');
          if (!cells.every(function (c) { return /^:?-{2,}:?$/.test(c.trim()); })) rows.push(cells);
          i++;
        }
        flushTable(rows);
        continue;
      }
      if (/^###\s+/.test(line)) { out.appendChild(el('h3', null, line.replace(/^###\s+/, ''))); i++; continue; }
      if (/^##\s+/.test(line)) { out.appendChild(el('h2', null, line.replace(/^##\s+/, ''))); i++; continue; }
      if (/^#\s+/.test(line)) { i++; continue; } // 页面自己已经有 h1
      if (/^---+$/.test(line.trim())) { out.appendChild(el('hr')); i++; continue; }
      if (/^\s*[-*]\s+/.test(line)) {
        var ul = el('ul'), lastLi = null;
        while (i < lines.length) {
          var cur = lines[i];
          if (/^\s*[-*]\s+/.test(cur)) {
            lastLi = el('li');
            lastLi.innerHTML = inlineMd(cur.replace(/^\s*[-*]\s+/, ''));
            ul.appendChild(lastLi); i++;
            continue;
          }
          // 软换行：缩进的续行属于上一条（markdown 里很常见），空行/新块才结束列表
          if (lastLi && cur.trim() && /^\s{2,}/.test(cur)) {
            lastLi.innerHTML += ' ' + inlineMd(cur.trim()); i++;
            continue;
          }
          break;
        }
        out.appendChild(ul); continue;
      }
      if (!line.trim()) { i++; continue; }
      var p = el('p'); p.innerHTML = inlineMd(line); out.appendChild(p); i++;
    }
    return out;
  }
  function highlightJSON(text) {
    // 轻量高亮：键 / 字符串 / 数字 / 布尔 / null（不追求完整 JSON 语法树）
    return esc(text)
      .replace(/(&quot;(?:[^&]|&(?!quot;))*?&quot;)(\s*:)/g, '<i class="j-k">$1</i>$2')
      .replace(/:\s*(&quot;(?:[^&]|&(?!quot;))*?&quot;)/g, ': <i class="j-s">$1</i>')
      .replace(/([:\[,]\s*)(-?\d+(?:\.\d+)?)/g, '$1<i class="j-n">$2</i>')
      .replace(/\b(true|false|null)\b/g, '<i class="j-b">$1</i>');
  }
  function codeBlock(lang, text) {
    var wrap = el('div', 'code');
    var bar = el('div', 'bar');
    bar.appendChild(el('span', null, lang));
    var sp = el('span', 'sp'); bar.appendChild(sp);
    var btn = el('button', 'btn', '复制');
    btn.onclick = function () { copy(text, btn); };
    bar.appendChild(btn);
    var pre = el('pre');
    if (lang === 'json') pre.innerHTML = highlightJSON(text); else pre.textContent = text;
    wrap.appendChild(bar); wrap.appendChild(pre);
    return wrap;
  }
  function copy(text, btn) {
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () {
      if (btn) { var t = btn.textContent; btn.textContent = '已复制'; setTimeout(function () { btn.textContent = t; }, 1200); }
    }).catch(function () {});
  }
  function pretty(v) { try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); } }
  function exampleOf(obj) {
    // 优先 examples（对象里的 value），其次 example，最后 schema 样例
    if (obj && obj.examples) {
      var k = Object.keys(obj.examples)[0];
      if (k) return { name: k, value: obj.examples[k].value !== undefined ? obj.examples[k].value : obj.examples[k] };
    }
    if (obj && obj.example !== undefined) return { name: 'example', value: obj.example };
    return null;
  }
  function sampleFromSchema(s) {
    s = deref(s);
    if (s.example !== undefined) return s.example;
    if (s.default !== undefined) return s.default;
    if (s.enum) return s.enum[0];
    if (s.type === 'array') return [sampleFromSchema(s.items || {})];
    if (s.properties) {
      var o = {};
      Object.keys(s.properties).forEach(function (k) { o[k] = sampleFromSchema(s.properties[k]); });
      return o;
    }
    switch (s.type) {
      case 'integer': case 'number': return 0;
      case 'boolean': return false;
      case 'string': return '';
      case 'object': return {};
      default: return null;
    }
  }

  // ---------------- 路由 ----------------
  function opsOf() {
    var out = [];
    Object.keys(SPEC.paths || {}).forEach(function (p) {
      Object.keys(SPEC.paths[p]).forEach(function (m) {
        if (['get', 'post', 'put', 'patch', 'delete'].indexOf(m) < 0) return;
        var op = SPEC.paths[p][m];
        out.push({ path: p, method: m, op: op, tag: (op.tags && op.tags[0]) || '其它' });
      });
    });
    return out;
  }
  function route() {
    var h = decodeURIComponent(location.hash.replace(/^#/, ''));
    if (!h || h === '/' || h === '/overview') return { view: 'overview' };
    var m = /^\/(get|post|put|patch|delete)(\/.*)$/.exec(h);
    if (m) return { view: 'op', method: m[1], path: m[2] };
    return { view: 'overview' };
  }
  function go(hash) { location.hash = hash; }

  // ---------------- 目录 ----------------
  function buildNav() {
    var groups = {};
    var order = (SPEC.tags || []).map(function (t) { return t.name; });
    opsOf().forEach(function (o) {
      (groups[o.tag] = groups[o.tag] || []).push(o);
    });
    order = order.filter(function (t) { return groups[t]; }).concat(Object.keys(groups).filter(function (t) { return order.indexOf(t) < 0; }));
    navEl.innerHTML = '';

    var ov = el('a', 'overview', '概览');
    ov.href = '#/overview';
    navEl.appendChild(ov);

    order.forEach(function (tag) {
      var list = groups[tag].slice().sort(function (a, b) {
        var r = { get: 0, post: 1, put: 2, patch: 3, delete: 4 };
        return (r[a.method] - r[b.method]) || a.path.localeCompare(b.path);
      });
      var grp = el('div', 'grp');
      grp.dataset.tag = tag;
      var btn = el('button');
      btn.appendChild(el('span', null, tag));
      btn.appendChild(el('span', 'muted', String(list.length)));
      btn.appendChild(el('span', 'caret', '▶'));
      grp.appendChild(btn);
      var ops = el('div', 'ops');
      list.forEach(function (o) {
        var a = el('a', 'op');
        a.href = '#/' + o.method + o.path;
        a.dataset.key = (o.method + ' ' + o.path + ' ' + (o.op.summary || '') + ' ' + tag).toLowerCase();
        a.appendChild(el('span', 'm ' + o.method, o.method.toUpperCase()));
        a.appendChild(el('span', 'p', o.path.replace('/api/v1', '')));
        ops.appendChild(a);
      });
      grp.appendChild(ops);
      btn.onclick = function () { grp.classList.toggle('open'); };
      navEl.appendChild(grp);
    });
    markActive();
  }
  function markActive() {
    var r = route();
    var href = r.view === 'overview' ? '#/overview' : '#/' + r.method + r.path;
    Array.prototype.forEach.call(navEl.querySelectorAll('a'), function (a) {
      var on = a.getAttribute('href') === href;
      a.classList.toggle('on', on);
      if (on) {
        var g = a.closest('.grp');
        if (g) g.classList.add('open');
        if (a.scrollIntoView) a.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  // ---------------- 概览 ----------------
  function renderOverview() {
    var info = SPEC.info || {};
    mainEl.innerHTML = '';
    mainEl.appendChild(el('h1', null, info.title || 'Obs Platform API'));
    var meta = el('div', 'muted');
    meta.textContent = '版本 ' + (info.version || '-') + ' · OpenAPI ' + (SPEC.openapi || '3.1') + ' · ' + opsOf().length + ' 个接口';
    mainEl.appendChild(meta);
    mainEl.appendChild(md(info.description || ''));

    mainEl.appendChild(el('h2', null, 'Servers'));
    var t = el('table');
    var thead = el('thead'), tr = el('tr');
    ['URL', '说明'].forEach(function (h) { tr.appendChild(el('th', null, h)); });
    thead.appendChild(tr); t.appendChild(thead);
    var tb = el('tbody');
    (SPEC.servers || []).forEach(function (s) {
      var r2 = el('tr');
      var c1 = el('td'); c1.innerHTML = '<code>' + esc(s.url) + '</code>'; r2.appendChild(c1);
      r2.appendChild(el('td', null, s.description || ''));
      tb.appendChild(r2);
    });
    t.appendChild(tb); mainEl.appendChild(t);

    mainEl.appendChild(el('h2', null, '从哪里开始'));
    var ul = el('ul');
    [['统一查询（logs / metrics / traces）', 'post/api/v1/query'],
     ['链路列表（链路口径）', 'get/api/v1/traces'],
     ['应用与服务', 'get/api/v1/applications'],
     ['告警规则', 'get/api/v1/alert-rules']].forEach(function (x) {
      var li = el('li');
      var a = el('a', null, x[0]); a.href = '#/' + x[1];
      li.appendChild(a); ul.appendChild(li);
    });
    mainEl.appendChild(ul);
  }

  // ---------------- 接口详情 ----------------
  function renderOp(method, path) {
    var op = (SPEC.paths || {})[path] && SPEC.paths[path][method];
    mainEl.innerHTML = '';
    if (!op) { mainEl.appendChild(el('p', null, '接口不存在：' + method.toUpperCase() + ' ' + path)); return; }

    var tag = (op.tags && op.tags[0]) || '其它';
    var crumb = el('div', 'crumb');
    var a = el('a', null, tag); a.href = '#'; a.onclick = function (e) { e.preventDefault(); var g = navEl.querySelector('.grp[data-tag="' + tag + '"]'); if (g) { g.classList.add('open'); g.scrollIntoView({ block: 'center' }); } };
    crumb.appendChild(a);
    crumb.appendChild(document.createTextNode(' / ' + (op.operationId || (method.toUpperCase() + ' ' + path.replace('/api/v1', '')))));
    mainEl.appendChild(crumb);

    mainEl.appendChild(el('h1', null, op.summary || op.operationId || path));
    var sig = el('div', 'sig');
    sig.appendChild(el('span', 'm ' + method, method.toUpperCase()));
    sig.appendChild(el('span', 'path', path));
    var cp = el('button', 'btn copy', '复制路径');
    cp.onclick = function () { copy(path, cp); };
    sig.appendChild(cp);
    mainEl.appendChild(sig);

    // 章节快捷跳转：参数多、示例长时不用一路滚（参考站点的 on-page nav）
    var jump = el('div', 'jump');
    var secs = [];
    if (((op.parameters || []).length)) secs.push(['参数', 'sec-params']);
    if (op.requestBody) secs.push(['请求体', 'sec-body']);
    secs.push(['响应', 'sec-responses']);
    secs.push(['调用示例', 'sec-samples']);
    secs.push(['Try it', 'sec-try']);
    secs.forEach(function (x) {
      var a2 = el('a', 'pill', x[0]);
      a2.href = 'javascript:void 0';
      a2.onclick = function (e) {
        e.preventDefault();
        var t2 = document.getElementById(x[1]);
        if (t2) t2.scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      jump.appendChild(a2);
    });
    mainEl.appendChild(jump);

    if (op.description) mainEl.appendChild(md(op.description));

    // 参数
    var params = (op.parameters || []).concat(pathParams(op));
    if (params.length) {
      var hp = el('h2', null, '参数'); hp.id = 'sec-params'; mainEl.appendChild(hp);
      mainEl.appendChild(paramTable(params));
    }

    // 请求体
    var rb = op.requestBody;
    if (rb) {
      var media = rb.content && (rb.content['application/json'] || rb.content[Object.keys(rb.content)[0]]);
      var hb = el('h2', null, '请求体' + (rb.required ? '（必填）' : '')); hb.id = 'sec-body'; mainEl.appendChild(hb);
      if (media && media.schema) mainEl.appendChild(schemaTable(media.schema));
      var exs = media && media.examples ? Object.keys(media.examples) : [];
      if (exs.length > 1) {
        mainEl.appendChild(exampleTabs(media.examples, exs));
      } else {
        var ex = media && exampleOf(media);
        var bodyText = ex ? pretty(ex.value) : pretty(sampleFromSchema(media && media.schema));
        mainEl.appendChild(codeBlock('json', bodyText));
      }
    }

    // 响应
    var responses = op.responses || {};
    var hr = el('h2', null, '响应'); hr.id = 'sec-responses'; mainEl.appendChild(hr);
    Object.keys(responses).forEach(function (code) {
      var resp = deref(responses[code]);
      var head = el('div', 'sig');
      head.appendChild(el('span', 'pill ' + (code[0] === '2' ? 'ok' : (code[0] === '4' || code[0] === '5' ? 'bad' : '')), code));
      head.appendChild(el('span', null, resp.description || ''));
      mainEl.appendChild(head);
      var m2 = resp.content && (resp.content['application/json'] || resp.content[Object.keys(resp.content)[0]]);
      if (!m2) return;
      if (m2.schema) mainEl.appendChild(schemaTable(m2.schema, true));
      var ex2 = exampleOf(m2);
      if (ex2) mainEl.appendChild(codeBlock('json', pretty(ex2.value)));
      else if (m2.schema) mainEl.appendChild(codeBlock('json', pretty(sampleFromSchema(m2.schema))));
    });

    // 代码示例 + Try it
    var hs = el('h2', null, '调用示例'); hs.id = 'sec-samples'; mainEl.appendChild(hs);
    mainEl.appendChild(codeTabs(method, path, op));
    var ht = el('h2', null, 'Try it'); ht.id = 'sec-try'; mainEl.appendChild(ht);
    mainEl.appendChild(tryPanel(method, path, op));
  }

  function pathParams(op) {
    var out = [];
    (op.parameters || []).forEach(function (p) { if (p.in === 'path') out.push(p); });
    return [];
  }
  function collectParams(op, path) {
    var list = (op.parameters || []).slice();
    var names = (path.match(/\{([^}]+)\}/g) || []).map(function (s) { return s.slice(1, -1); });
    names.forEach(function (n) {
      if (!list.some(function (p) { return p.name === n; })) list.push({ name: n, in: 'path', required: true, schema: { type: 'string' } });
    });
    return list;
  }
  function paramTable(params) {
    var t = el('table');
    var thead = el('thead'), tr = el('tr');
    ['名称', '位置', '类型', '说明'].forEach(function (h) { tr.appendChild(el('th', null, h)); });
    thead.appendChild(tr); t.appendChild(thead);
    var tb = el('tbody');
    params.forEach(function (p) {
      var r = el('tr');
      var c1 = el('td');
      c1.innerHTML = '<code>' + esc(p.name) + '</code>' + (p.required ? '<span class="req">*</span>' : '');
      r.appendChild(c1);
      r.appendChild(el('td', 'muted', p.in || ''));
      r.appendChild(el('td', 'muted', typeName(p.schema || {})));
      var c4 = el('td'); c4.innerHTML = inlineMd(p.description || '');
      if (p.example !== undefined) c4.innerHTML += ' <span class="muted">例：<code>' + esc(pretty(p.example)) + '</code></span>';
      r.appendChild(c4);
      tb.appendChild(r);
    });
    t.appendChild(tb);
    return t;
  }
  function schemaTable(schema, compact) {
    var s = deref(schema);
    var props = s.properties || (s.items && deref(s.items).properties) || null;
    var req = s.required || [];
    var wrap = el('div');
    if (!props) {
      wrap.appendChild(el('p', 'muted', '类型：' + typeName(s)));
      return wrap;
    }
    var t = el('table');
    var thead = el('thead'), tr = el('tr');
    ['字段', '类型', '说明'].forEach(function (h) { tr.appendChild(el('th', null, h)); });
    thead.appendChild(tr); t.appendChild(thead);
    var tb = el('tbody');
    Object.keys(props).forEach(function (k) {
      var p = deref(props[k]);
      var r = el('tr');
      var c1 = el('td');
      c1.innerHTML = '<code>' + esc(k) + '</code>' + (req.indexOf(k) >= 0 ? '<span class="req">*</span>' : '');
      r.appendChild(c1);
      r.appendChild(el('td', 'muted', typeName(p)));
      var c3 = el('td'); c3.innerHTML = inlineMd(p.description || '');
      if (p.enum) c3.innerHTML += ' <span class="muted">可选：<code>' + esc(p.enum.join(' | ')) + '</code></span>';
      if (p.default !== undefined) c3.innerHTML += ' <span class="muted">默认：<code>' + esc(pretty(p.default)) + '</code></span>';
      r.appendChild(c3);
      tb.appendChild(r);
    });
    t.appendChild(tb);
    wrap.appendChild(t);
    return wrap;
  }

  function bodyFor(op) {
    var rb = op.requestBody;
    if (!rb) return null;
    var media = rb.content && (rb.content['application/json'] || rb.content[Object.keys(rb.content)[0]]);
    if (!media) return null;
    var ex = exampleOf(media);
    return ex ? ex.value : sampleFromSchema(media.schema);
  }
  function codeSamples(method, path, op) {
    var base = location.origin;
    var body = bodyFor(op);
    var qs = (op.parameters || []).filter(function (p) { return p.in === 'query'; }).map(function (p) {
      var v = p.example !== undefined ? p.example : sampleFromSchema(p.schema || {});
      return p.name + '=' + encodeURIComponent(typeof v === 'object' ? '' : v);
    }).filter(function (s) { return !/=($|0$)/.test(s); });
    var url = base + path + (qs.length ? '?' + qs.join('&') : '');
    var headers = { 'X-Obs-Token': '$OBS_TOKEN' };
    var curl = 'curl -s -X ' + method.toUpperCase() + ' "' + url + '" \\\n' +
      '  -H "X-Obs-Token: $OBS_TOKEN"' + (body ? ' \\\n  -H "Content-Type: application/json" \\\n  -d \'' + JSON.stringify(body) + '\'' : '');
    var py = 'import requests\n\nresp = requests.' + method + '(\n    "' + url + '",\n' +
      '    headers={"X-Obs-Token": "' + '" + token + "' + '"},\n' +
      (body ? '    json=' + JSON.stringify(body) + ',\n' : '') + ')\nprint(resp.status_code, resp.json())';
    var go = 'req, _ := http.NewRequest("' + method.toUpperCase() + '", "' + url + '", ' +
      (body ? 'strings.NewReader(`' + JSON.stringify(body) + '`)' : 'nil') + ')\n' +
      'req.Header.Set("X-Obs-Token", token)\n' +
      (body ? 'req.Header.Set("Content-Type", "application/json")\n' : '') +
      'resp, err := http.DefaultClient.Do(req)\nif err != nil { log.Fatal(err) }\ndefer resp.Body.Close()\nbody, _ := io.ReadAll(resp.Body)';
    return [
      { id: 'curl', label: 'curl', text: curl },
      { id: 'python', label: 'Python', text: py },
      { id: 'go', label: 'Go', text: go },
    ];
  }
  function exampleTabs(examples, keys) {
    var wrap = el('div', 'code');
    var bar = el('div', 'bar');
    var tabs = el('div', 'tabs');
    var pre = el('pre');
    function val(k) {
      var e = examples[k];
      return pretty(e && e.value !== undefined ? e.value : e);
    }
    pre.innerHTML = highlightJSON(val(keys[0]));
    keys.forEach(function (k, i) {
      var b = el('button', i === 0 ? 'on' : '', (examples[k] && examples[k].summary) || k);
      b.onclick = function () {
        Array.prototype.forEach.call(tabs.children, function (x) { x.classList.remove('on'); });
        b.classList.add('on'); pre.innerHTML = highlightJSON(val(k));
      };
      tabs.appendChild(b);
    });
    bar.appendChild(tabs);
    var sp = el('span', 'sp'); bar.appendChild(sp);
    var cp = el('button', 'btn', '复制');
    cp.onclick = function () { copy(pre.textContent, cp); };
    bar.appendChild(cp);
    wrap.appendChild(bar); wrap.appendChild(pre);
    return wrap;
  }

  function codeTabs(method, path, op) {
    var samples = codeSamples(method, path, op);
    var wrap = el('div', 'code');
    var bar = el('div', 'bar');
    var tabs = el('div', 'tabs');
    samples.forEach(function (s, i) {
      var b = el('button', i === 0 ? 'on' : '', s.label);
      b.onclick = function () {
        Array.prototype.forEach.call(tabs.children, function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        pre.textContent = s.text;
      };
      tabs.appendChild(b);
    });
    bar.appendChild(tabs);
    var sp = el('span', 'sp'); bar.appendChild(sp);
    var pre = el('pre'); pre.textContent = samples[0].text;
    var cp = el('button', 'btn', '复制');
    cp.onclick = function () { copy(pre.textContent, cp); };
    bar.appendChild(cp);
    wrap.appendChild(bar); wrap.appendChild(pre);
    return wrap;
  }

  function tryPanel(method, path, op) {
    var box = el('div', 'try');
    var params = collectParams(op, path).filter(function (p) { return p.in !== 'header'; });
    var inputs = {};
    var url = el('div', 'sig');
    url.appendChild(el('span', 'm ' + method, method.toUpperCase()));
    var pathText = el('span', 'path', path);
    url.appendChild(pathText);
    box.appendChild(url);

    params.forEach(function (p) {
      var row = el('div', 'row');
      row.appendChild(el('label', null, p.name + (p.in === 'path' ? '（路径）' : p.in === 'query' ? '（query）' : '')));
      var inp = el('input');
      inp.placeholder = p.in === 'body' ? '' : (p.example !== undefined ? String(p.example) : (p.description || ''));
      inputs[p.name] = { p: p, el: inp };
      inp.oninput = function () { sync(); };
      row.appendChild(inp);
      box.appendChild(row);
    });
    var hasBody = !!bodyFor(op);
    var bodyEl = null;
    if (hasBody) {
      var row = el('div', 'row');
      row.appendChild(el('label', null, '请求体 JSON'));
      bodyEl = el('textarea');
      bodyEl.value = pretty(bodyFor(op));
      row.appendChild(bodyEl);
      box.appendChild(row);
    }
    var actions = el('div', 'actions');
    var send = el('button', 'btn primary', '发送请求');
    var meta = el('span', 'meta');
    actions.appendChild(send); actions.appendChild(meta);
    box.appendChild(actions);
    var result = el('div', 'result');
    box.appendChild(result);

    function sync() {
      var p = path;
      Object.keys(inputs).forEach(function (k) {
        var it = inputs[k];
        if (it.p.in === 'path') p = p.replace('{' + k + '}', encodeURIComponent(it.el.value || ''));
      });
      pathText.textContent = p;
    }
    send.onclick = function () {
      var p = path;
      var qs = [];
      Object.keys(inputs).forEach(function (k) {
        var it = inputs[k], v = it.el.value.trim();
        if (it.p.in === 'path') p = p.replace('{' + k + '}', encodeURIComponent(v));
        else if (it.p.in === 'query' && v) qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      });
      var url2 = location.origin + p + (qs.length ? '?' + qs.join('&') : '');
      var opt = { method: method.toUpperCase(), headers: {} };
      var t = localStorage.getItem(TOKEN_KEY);
      if (t) opt.headers['X-Obs-Token'] = t;
      if (bodyEl) {
        try { JSON.parse(bodyEl.value); } catch (e) { meta.textContent = '请求体不是合法 JSON'; return; }
        opt.body = bodyEl.value;
        opt.headers['Content-Type'] = 'application/json';
      }
      send.disabled = true; meta.textContent = '请求中…'; result.innerHTML = '';
      var t0 = performance.now();
      fetch(url2, opt).then(function (r) {
        return r.text().then(function (txt) {
          var ms = Math.round(performance.now() - t0);
          send.disabled = false;
          meta.innerHTML = '<span class="pill ' + (r.ok ? 'ok' : 'bad') + '">' + r.status + ' ' + esc(r.statusText) + '</span> · ' + ms + 'ms';
          var prettyTxt = txt;
          try { prettyTxt = pretty(JSON.parse(txt)); } catch (e) {}
          result.appendChild(codeBlock('json', prettyTxt));
        });
      }).catch(function (e) {
        send.disabled = false;
        meta.textContent = '请求失败：' + e.message;
      });
    };
    sync();
    return box;
  }

  // ---------------- 搜索 ----------------
  searchEl.oninput = function () {
    var q = searchEl.value.trim().toLowerCase();
    Array.prototype.forEach.call(navEl.querySelectorAll('.grp'), function (g) {
      var any = false;
      Array.prototype.forEach.call(g.querySelectorAll('.op'), function (a) {
        var hit = !q || (a.dataset.key || '').indexOf(q) >= 0;
        a.style.display = hit ? '' : 'none';
        if (hit) any = true;
      });
      g.style.display = any ? '' : 'none';
      if (q && any) g.classList.add('open');
    });
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && document.activeElement !== searchEl && !/input|textarea/i.test(document.activeElement.tagName)) {
      e.preventDefault(); searchEl.focus();
    }
    if (e.key === 'Escape' && document.activeElement === searchEl) searchEl.blur();
  });

  // ---------------- 启动 ----------------
  function render() {
    var r = route();
    if (r.view === 'op') renderOp(r.method, r.path); else renderOverview();
    markActive();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', render);
  fetch(SPEC_URL).then(function (r) { return r.json(); }).then(function (spec) {
    SPEC = spec;
    buildNav();
    render();
  }).catch(function (e) {
    mainEl.innerHTML = '';
    mainEl.appendChild(el('h1', null, 'OpenAPI 未就绪'));
    mainEl.appendChild(el('p', null, '无法加载 ' + SPEC_URL + '：' + e.message));
  });
})();
