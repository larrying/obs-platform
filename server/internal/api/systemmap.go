package api

import (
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
	mu  sync.RWMutex
	at  time.Time
	val map[string]string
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

// applySystemDefaults 给没有 system 的 span 补上映射表里的系统。
func (s *Server) applySystemDefaults(ctx context.Context, spans []*model.Span) {
	need := false
	for _, sp := range spans {
		if sp.System == "" {
			need = true
			break
		}
	}
	if !need {
		return
	}
	m := s.sysCache.get(ctx, s)
	if len(m) == 0 {
		return
	}
	for _, sp := range spans {
		if sp.System == "" {
			if v, ok := m[sp.Service]; ok {
				sp.System = v
			}
		}
	}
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
