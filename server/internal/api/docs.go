package api

import (
	"encoding/json"
	"net/http"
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

// GET /docs —— 单个 HTML 页面，静态资源走 /docs/ 前缀（embed）。
func (s *Server) handleDocs(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.HTTP.DocsEnabled {
		http.NotFound(w, r)
		return
	}
	if r.URL.Path != "/docs" && r.URL.Path != "/docs/" {
		name := stringsTrimPrefix(r.URL.Path, "/docs/")
		if b, err := web.FS.ReadFile("swaggerui/" + name); err == nil {
			switch {
			case hasSuffix(name, ".css"):
				w.Header().Set("Content-Type", "text/css; charset=utf-8")
			case hasSuffix(name, ".js"):
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			}
			w.Header().Set("Cache-Control", "public, max-age=86400")
			_, _ = w.Write(b)
			return
		}
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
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
<title>Obs Platform API 文档</title>
<link rel="stylesheet" href="/docs/swagger-ui.css"/>
<style>
  body{margin:0;background:#fafafa}
  .topbar{display:none}
  .hdr{padding:16px 20px 0;font:600 20px/1.4 system-ui,-apple-system,"PingFang SC",sans-serif;color:#1a2932}
  .hdr small{display:block;font-weight:400;font-size:12.5px;color:#5a6b78;margin-top:6px}
</style>
</head>
<body>
<div class="hdr">Obs Platform API<small>口径约定：/traces 为链路口径；p95 为最近秩 ceil(0.95n)；system 传 sys_xxx；env 是路由不是过滤。</small></div>
<div id="swagger"></div>
<script src="/docs/swagger-ui-bundle.js"></script>
<script src="/docs/swagger-ui-standalone-preset.js"></script>
<script>
  window.addEventListener('load', function () {
    window.ui = SwaggerUIBundle({
      url: '/api/v1/openapi.yaml',
      dom_id: '#swagger',
      deepLinking: true,
      docExpansion: 'list',
      defaultModelsExpandDepth: -1,
      presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
      layout: 'BaseLayout',
      tryItOutEnabled: true,
    });
  });
</script>
</body>
</html>`
