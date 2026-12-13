package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"

	"github.com/obsplatform/obs/server/web"
)

// ---------------------------------------------------------------------------
// API 文档（spec-first）
//
// api/openapi.yaml 是唯一真源：构建时拷进 server/web/docs/openapi.yaml 并 embed。
//   GET /docs                  Swagger UI（接口清单 + 参数/返回 + Try it out）
//   GET /api/v1/openapi.json   spec 的 JSON（Postman/Apifox 导入、codegen）
//   GET /api/v1/openapi.yaml   spec 原文（评审/diff）
// ---------------------------------------------------------------------------

var (
	specOnce sync.Once
	specJSON []byte
	specErr  error
)

func loadSpec() ([]byte, error) {
	specOnce.Do(func() {
		raw, err := web.FS.ReadFile("ui/openapi.yaml")
		if err != nil {
			specErr = err
			return
		}
		var doc map[string]any
		if err := yaml.Unmarshal(raw, &doc); err != nil {
			specErr = err
			return
		}
		specJSON, specErr = json.Marshal(doc)
	})
	return specJSON, specErr
}

func (s *Server) handleOpenAPISpec(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.HTTP.DocsEnabled {
		http.NotFound(w, r)
		return
	}
	body, err := loadSpec()
	if err != nil {
		writeErr(w, 500, "openapi spec 未就绪："+err.Error())
		return
	}
	if r.URL.Path == "/api/v1/openapi.yaml" {
		raw, _ := web.FS.ReadFile("ui/openapi.yaml")
		w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(raw)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// GET /api-reference —— API 参考（Swagger UI），静态资源走 /api-reference/ 前缀（embed）。
// 旧的 /docs 保留 302，避免书签与文档里的旧链接直接 404。
func (s *Server) handleDocs(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.HTTP.DocsEnabled {
		http.NotFound(w, r)
		return
	}
	if r.URL.Path == "/docs" || r.URL.Path == "/docs/" {
		http.Redirect(w, r, "/api-reference", http.StatusFound)
		return
	}
	if r.URL.Path != "/api-reference" && r.URL.Path != "/api-reference/" {
		name := stringsTrimPrefix(stringsTrimPrefix(r.URL.Path, "/api-reference/"), "/docs/")
		// 新版参考页是自带的 index.html + app.css/js（不依赖 Swagger UI）；
		// 老的 swaggerui 资源路径继续服务，避免历史链接 404。
		b, err := web.FS.ReadFile("ui/api-reference/" + name)
		if err != nil {
			b, err = web.FS.ReadFile("swaggerui/" + name)
		}
		if err == nil {
			switch {
			case hasSuffix(name, ".css"):
				w.Header().Set("Content-Type", "text/css; charset=utf-8")
			case hasSuffix(name, ".js"):
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			}
			// 参考页的 css/js 很小，用 no-cache（每次都协商）换来「改完刷新就生效」；
			// 之前 max-age=86400 会让人以为改动没生效（浏览器还在用旧脚本）。
			if name == "app.js" || name == "app.css" || name == "index.html" {
				w.Header().Set("Cache-Control", "no-cache")
			} else {
				w.Header().Set("Cache-Control", "public, max-age=86400")
			}
			_, _ = w.Write(b)
			return
		}
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if page, err := web.FS.ReadFile("ui/api-reference/index.html"); err == nil {
		// 资源 URL 带构建号：浏览器换了 bundle 就重新取 css/js（否则 max-age 期间改了看不到）
		v := "dev"
		if b, err := web.FS.ReadFile("ui/build.txt"); err == nil {
			// build.txt 形如 "sha-MM-DD HH:MM"：整串参与版本，空格换成 '-'，
			// 否则每次构建的版本号都一样，浏览器永远取旧脚本。
			v = strings.NewReplacer(" ", "-", ":", "").Replace(strings.TrimSpace(string(b)))
			if v == "" {
				v = "dev"
			}
		}
		_, _ = w.Write([]byte(strings.ReplaceAll(string(page), "__V__", v)))
		return
	}
	_, _ = w.Write([]byte(docsHTML))
}

func stringsTrimPrefix(s, p string) string {
	if len(s) >= len(p) && s[:len(p)] == p {
		return s[len(p):]
	}
	return s
}

func hasSuffix(s, suf string) bool {
	return len(s) >= len(suf) && s[len(s)-len(suf):] == suf
}

const docsHTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Obs Platform · API Reference</title>
<link rel="stylesheet" href="/api-reference/swagger-ui.css"/>
<style>
  :root{
    --bg:#fbfcfd; --panel:#ffffff; --ink:#16212b; --muted:#5a6b78; --line:#e3e8ee; --accent:#1f6feb;
  }
  @media (prefers-color-scheme: dark){
    :root{ --bg:#0f151c; --panel:#151d26; --ink:#e8eef4; --muted:#93a3b1; --line:#243140; --accent:#6ea8fe; }
    body{background:var(--bg);color:var(--ink)}
    .swagger-ui{color:var(--ink)}
    .swagger-ui .info .title,.swagger-ui .opblock-tag,.swagger-ui .opblock-summary-description{color:var(--ink)}
    .swagger-ui .scheme-container,.swagger-ui .opblock-tag-section .opblock{background:var(--panel)}
    .swagger-ui .opblock{background:var(--panel);border-color:var(--line)}
    .swagger-ui section.models{background:var(--panel);border-color:var(--line)}
  }
  body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 -apple-system,"Segoe UI","PingFang SC",system-ui,sans-serif}
  .topbar{display:none}
  .hdr{position:sticky;top:0;z-index:20;background:var(--panel);border-bottom:1px solid var(--line);
    padding:12px 24px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
  .hdr h1{margin:0;font-size:18px;font-weight:650;letter-spacing:.2px}
  .hdr .sub{color:var(--muted);font-size:12.5px}
  .hdr .links{margin-left:auto;display:flex;gap:10px;align-items:center;font-size:12.5px}
  .hdr a{color:var(--accent);text-decoration:none}
  .hdr a:hover{text-decoration:underline}
  .tok{display:flex;align-items:center;gap:6px;border:1px solid var(--line);border-radius:6px;padding:2px 6px}
  .tok input{border:0;outline:0;background:transparent;color:var(--ink);width:190px;font:12.5px ui-monospace,Menlo,monospace}
  .tok button{border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:4px;font-size:12px;padding:2px 6px;cursor:pointer}
  .wrap{max-width:1180px;margin:0 auto;padding:8px 24px 64px}
  .swagger-ui .info{margin:18px 0 6px}
  .swagger-ui .info .title{font-size:24px}
  .swagger-ui .opblock-tag{font-size:16px;border-bottom:1px solid var(--line)}
  .swagger-ui .opblock-tag small{color:var(--muted)}
  .swagger-ui .opblock .opblock-summary{border-radius:4px}
  .swagger-ui .btn.try-out__btn{border-color:var(--accent);color:var(--accent)}
  .swagger-ui .btn.execute{background:var(--accent);border-color:var(--accent)}
</style>
</head>
<body>
<div class="hdr">
  <div>
    <h1>Obs Platform · API Reference</h1>
    <div class="sub">链路口径 / 日志 DSL / PromQL 直通 · p95 为最近秩 · namespace 传 ns_xxx · env 是路由不是过滤</div>
  </div>
  <div class="links">
    <span class="tok" title="只存在本机浏览器，用于 Try it out 的 X-Obs-Token">
      <input id="tok" placeholder="X-Obs-Token（可选）" autocomplete="off"/>
      <button id="tok-save">保存</button>
    </span>
    <a href="/api/v1/openapi.yaml" target="_blank" rel="noreferrer">OpenAPI YAML</a>
    <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer">JSON</a>
  </div>
</div>
<div class="wrap"><div id="swagger"></div></div>
<script src="/api-reference/swagger-ui-bundle.js"></script>
<script src="/api-reference/swagger-ui-standalone-preset.js"></script>
<script>
  var TOKEN_KEY = 'obs:apiToken';
  var tokEl = document.getElementById('tok');
  tokEl.value = localStorage.getItem(TOKEN_KEY) || '';
  document.getElementById('tok-save').onclick = function () {
    localStorage.setItem(TOKEN_KEY, tokEl.value.trim());
    location.reload();
  };
  window.addEventListener('load', function () {
    window.ui = SwaggerUIBundle({
      url: '/api/v1/openapi.yaml',
      dom_id: '#swagger',
      deepLinking: true,
      // 默认收起：接口多时首屏只看到分组（对齐 SigNoz 参考页的分区浏览）
      docExpansion: 'none',
      filter: true,
      displayRequestDuration: true,
      defaultModelsExpandDepth: -1,
      defaultModelExpandDepth: 1,
      tryItOutEnabled: true,
      persistAuthorization: true,
      syntaxHighlight: { activated: true, theme: 'agate' },
      // 分组顺序按 spec 里 tags 的书写顺序（不是字母序），与方法顺序：GET → POST → DELETE
      tagsSorter: function () { return 0; },
      operationsSorter: function (a, b) {
        var order = { get: 0, post: 1, put: 2, patch: 3, delete: 4 };
        return (order[a.get('method')] || 9) - (order[b.get('method')] || 9);
      },
      requestInterceptor: function (req) {
        var t = localStorage.getItem(TOKEN_KEY);
        if (t) req.headers['X-Obs-Token'] = t;
        return req;
      },
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
      layout: 'BaseLayout',
    });
  });
</script>
</body>
</html>`
