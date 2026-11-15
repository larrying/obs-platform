package alert

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/agentobs/obs-platform/server/internal/store"
)

// Notifier delivers alert events to the configured channels.
type Notifier struct {
	st     store.Store
	client *http.Client
	// baseURL is used to build a deep link back into the UI.
	baseURL string
}

func NewNotifier(st store.Store, baseURL string) *Notifier {
	return &Notifier{st: st, baseURL: baseURL, client: &http.Client{
		Timeout: 8 * time.Second,
		// Some internal webhook receivers are single-threaded; keep-alives
		// would wedge them.
		Transport: &http.Transport{DisableKeepAlives: true},
	}}
}

// Send delivers one event to every channel id; returns the first error.
func (n *Notifier) Send(ctx context.Context, ids []string, r *store.AlertRule, a *store.Alert, phase string) error {
	chans, err := n.st.Channels(ctx)
	if err != nil {
		return err
	}
	byID := map[string]store.Channel{}
	for _, c := range chans {
		byID[c.ID] = c
	}
	var firstErr error
	for _, id := range ids {
		c, ok := byID[id]
		if !ok || !c.Enabled {
			continue
		}
		err := n.sendOne(ctx, c, r, a, phase)
		now := time.Now().UnixMilli()
		msg := ""
		if err != nil {
			msg = err.Error()
			if firstErr == nil {
				firstErr = err
			}
		}
		_ = n.st.MarkChannelResult(ctx, c.ID, now, msg)
	}
	return firstErr
}

// Test sends a synthetic event (used by the "test" button in the UI).
func (n *Notifier) Test(ctx context.Context, c store.Channel) error {
	r := &store.AlertRule{ID: "test", Name: "测试告警", Severity: "info", Metric: "error_rate", Threshold: 5, Comparator: ">"}
	a := &store.Alert{ID: "test", Title: "AgentObs 通道测试", Status: "open", Value: 1, Threshold: 5,
		Message: "这是一条测试消息，收到即表示通道配置正确。", StartedMs: time.Now().UnixMilli()}
	err := n.sendOne(ctx, c, r, a, "test")
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	_ = n.st.MarkChannelResult(ctx, c.ID, time.Now().UnixMilli(), msg)
	return err
}

func (n *Notifier) link(a *store.Alert) string {
	if n.baseURL == "" {
		return ""
	}
	return fmt.Sprintf("%s/#/alerts?alert=%s", n.baseURL, a.ID)
}

func (n *Notifier) sendOne(ctx context.Context, c store.Channel, r *store.AlertRule, a *store.Alert, phase string) error {
	link := n.link(a)
	icon := map[string]string{"critical": "🔴", "warning": "🟠", "info": "🔵"}[r.Severity]
	title := fmt.Sprintf("%s [%s] %s", icon, phaseLabel(phase), a.Title)
	body := fmt.Sprintf("%s\n\n- 规则：%s\n- 当前值：%s\n- 阈值：%s %s\n- 窗口：%ds\n- 级别：%s",
		a.Message, r.Name, trimNum(a.Value), r.Comparator, trimNum(r.Threshold), r.WindowS, r.Severity)
	if link != "" {
		body += "\n- 链接：" + link
	}

	switch c.Type {
	case "webhook":
		payload := map[string]any{
			"phase": phase, "title": title, "text": body,
			"severity": r.Severity, "rule": r.Name, "rule_id": r.ID,
			"value": a.Value, "threshold": r.Threshold, "status": a.Status,
			"service": r.Scope["service"], "url": link, "ts_ms": time.Now().UnixMilli(),
		}
		b, _ := json.Marshal(payload)
		return n.post(ctx, c.Config["url"], "application/json", b)
	case "wecom":
		payload := map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{"content": fmt.Sprintf("**%s**\n%s", title, body)},
		}
		b, _ := json.Marshal(payload)
		return n.post(ctx, c.Config["url"], "application/json", b)
	case "dingtalk":
		payload := map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{"title": title, "text": fmt.Sprintf("### %s\n%s", title, body)},
		}
		b, _ := json.Marshal(payload)
		return n.post(ctx, c.Config["url"], "application/json", b)
	case "email":
		return fmt.Errorf("email channel is not implemented in this build")
	}
	return fmt.Errorf("unknown channel type %q", c.Type)
}

func (n *Notifier) post(ctx context.Context, url, contentType string, body []byte) error {
	if url == "" {
		return fmt.Errorf("channel url is empty")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", contentType)
	resp, err := n.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("channel returned %d", resp.StatusCode)
	}
	return nil
}

func phaseLabel(p string) string {
	switch p {
	case "firing":
		return "触发"
	case "resolved":
		return "恢复"
	case "test":
		return "测试"
	}
	return p
}
