package api

import (
	"github.com/obsplatform/obs/server/internal/control"
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

// ---------------------------------------------------------------------------
// 业务系统（system）补齐
//
// 优先级：obs.system > service.namespace > sys（都在摄入侧解析好了），
// 三条都缺失时用平台维护的 service → system 映射表补齐。
// 老系统不再改埋点也能有正确的系统维度；映射表 10s 缓存，热路径不做查询。
// ---------------------------------------------------------------------------

type systemCache struct {
	mu    sync.RWMutex
	at    time.Time
	val   map[string]string // name → id
	svc   map[string]string // service → system name（映射表）
	svcAt time.Time
}

func (c *systemCache) get(ctx context.Context, s *Server) map[string]string {
	c.mu.RLock()
	if time.Since(c.at) < 10*time.Second {
		v := c.val
		c.mu.RUnlock()
		return v
	}
	c.mu.RUnlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if s.ctl == nil {
		return nil
	}
	m, err := s.ctl.ServiceSystemMap(ctx)
	if err != nil {
		return c.val
	}
	c.val, c.at = m, time.Now()
	return c.val
}

// applySystemDefaults 把 span 上的“系统名”统一成系统 id：
// 1) 没有系统名 → 用 service→system 映射表补名字；
// 2) 有名字 → 查注册表换成 id（没有就自动登记，id 由名字稳定派生）。
func (s *Server) applySystemDefaults(ctx context.Context, spans []*model.Span) {
	// 应用映射：没有上报 ml_app 的服务（app 退化成服务名）按 service→app 映射归到应用
	s.applyAppDefaults(ctx, spans)
	needSvc, needID := false, false
	for _, sp := range spans {
		if sp.System == "" {
			needSvc = true
		} else {
			needID = true
		}
	}
	if !needSvc && !needID {
		return
	}
	var svcMap map[string]string
	if needSvc {
		svcMap = s.sysCache.get(ctx, s)
	}
	if len(svcMap) > 0 {
		for _, sp := range spans {
			if sp.System == "" {
				if v, ok := svcMap[sp.Service]; ok {
					sp.System = v // 映射表里存的是系统名，下一步换成 id
				}
			}
		}
	}
	// 名字 → id（缓存 10s；未登记的名字在这里自动登记）
	nameToID := s.sysCache.getIDs(ctx, s)
	for _, sp := range spans {
		if sp.System == "" {
			continue
		}
		if id, ok := nameToID[sp.System]; ok {
			sp.System = id
			continue
		}
		if id, err := s.ctl.EnsureSystem(ctx, sp.System, "auto"); err == nil && id != "" {
			sp.System = id
			s.sysCache.invalidate()
		}
	}
}

func (c *systemCache) invalidate() {
	c.mu.Lock()
	c.at = time.Time{}
	c.svcAt = time.Time{}
	c.mu.Unlock()
}

// getIDs 返回 名字 → id 的映射（10s 缓存）。
func (c *systemCache) getIDs(ctx context.Context, s *Server) map[string]string {
	c.mu.RLock()
	if time.Since(c.svcAt) < 10*time.Second && c.val != nil {
		v := c.val
		c.mu.RUnlock()
		return v
	}
	c.mu.RUnlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if s.ctl == nil {
		return nil
	}
	m, err := s.ctl.SystemIDMap(ctx)
	if err != nil {
		return c.val
	}
	c.val, c.svcAt = m, time.Now()
	return c.val
}

// GET/POST/DELETE /api/v1/service-systems — 维护 service → system 映射。
func (s *Server) handleServiceSystems(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		// ?observed=1：从链路数据实际观测到的 service→system（服务列表用）
		if r.URL.Query().Get("observed") == "1" {
			f, err := s.filter(r)
			if err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			list, err := s.st.ObservedServiceSystems(r.Context(), f)
			if err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"observed": list})
			return
		}
		list, err := s.ctl.ListServiceSystems(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if list == nil {
			list = []control.ServiceSystem{}
		}
		writeJSON(w, 200, map[string]any{"mappings": list})
		return
	}
	var in struct {
		Service string `json:"service"`
		System  string `json:"system"`
		Source  string `json:"source"`
		Delete  bool   `json:"delete"`
		Items   []struct {
			Service string `json:"service"`
			System  string `json:"system"`
		} `json:"items"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	ctx := r.Context()
	// 批量导入（JSON 数组），用于三个环境之间同步
	for _, it := range in.Items {
		if err := s.ctl.UpsertServiceSystem(ctx, strings.TrimSpace(it.Service), strings.TrimSpace(it.System), "imported"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	if in.Service != "" {
		if in.Delete {
			if err := s.ctl.DeleteServiceSystem(ctx, in.Service); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
		} else if err := s.ctl.UpsertServiceSystem(ctx, strings.TrimSpace(in.Service), strings.TrimSpace(in.System), in.Source); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	list, _ := s.ctl.ListServiceSystems(ctx)
	s.sysCache.at = time.Time{} // 立即失效，下一次摄入重新加载
	writeJSON(w, 200, map[string]any{"mappings": list})
}

// GET /api/v1/systems —— 系统注册表（id + 中文名），UI 用来把 id 显示成名字。
func (s *Server) handleSystems(w http.ResponseWriter, r *http.Request) {
	list, err := s.ctl.ListSystems(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"systems": list})
}

// ---------------------------------------------------------------------------
// service → app 映射（没有上报 ml_app 的服务，靠它归到应用）
// ---------------------------------------------------------------------------

var appMapCache struct {
	mu sync.RWMutex
	at time.Time
	val map[string]string
}

func (s *Server) serviceAppMap(ctx context.Context) map[string]string {
	c := &appMapCache
	c.mu.RLock()
	if time.Since(c.at) < 10*time.Second && c.val != nil {
		v := c.val
		c.mu.RUnlock()
		return v
	}
	c.mu.RUnlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if s.ctl == nil {
		return c.val
	}
	m, err := s.ctl.ServiceAppMap(ctx)
	if err != nil {
		return c.val
	}
	c.val, c.at = m, time.Now()
	return c.val
}

// applyAppDefaults 给“app 还是服务名”的 span 应用映射表。
func (s *Server) applyAppDefaults(ctx context.Context, spans []*model.Span) {
	need := false
	for _, sp := range spans {
		if sp.App == "" || sp.App == sp.Service {
			need = true
			break
		}
	}
	if !need {
		return
	}
	m := s.serviceAppMap(ctx)
	if len(m) == 0 {
		return
	}
	for _, sp := range spans {
		if (sp.App == "" || sp.App == sp.Service) && m[sp.Service] != "" {
			sp.App = m[sp.Service]
		}
	}
}

// GET/POST /api/v1/service-apps
func (s *Server) handleServiceApps(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		list, err := s.ctl.ListServiceApps(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if list == nil {
			list = []control.ServiceApp{}
		}
		writeJSON(w, 200, map[string]any{"mappings": list})
		return
	}
	var in struct {
		Service string `json:"service"`
		App     string `json:"app"`
		Delete  bool   `json:"delete"`
		Items   []struct {
			Service string `json:"service"`
			App     string `json:"app"`
		} `json:"items"`
	}
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	ctx := r.Context()
	for _, it := range in.Items {
		_ = s.ctl.UpsertServiceApp(ctx, strings.TrimSpace(it.Service), strings.TrimSpace(it.App), "imported")
	}
	if in.Service != "" {
		if in.Delete {
			_ = s.ctl.DeleteServiceApp(ctx, in.Service)
		} else if err := s.ctl.UpsertServiceApp(ctx, strings.TrimSpace(in.Service), strings.TrimSpace(in.App), "manual"); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	appMapCache.mu.Lock()
	appMapCache.at = time.Time{}
	appMapCache.mu.Unlock()
	list, _ := s.ctl.ListServiceApps(ctx)
	writeJSON(w, 200, map[string]any{"mappings": list})
}
