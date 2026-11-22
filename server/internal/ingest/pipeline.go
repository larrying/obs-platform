package ingest

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Pipeline is the ingest tier: sharded queues -> batch -> store.
//
// Backpressure policy (important at scale):
//  1. per-tenant token bucket (drop with 429 upstream)
//  2. queue full -> append to disk spool, never block the HTTP handler
//  3. spool replayed by a background goroutine when the store catches up
//
// This keeps ingest latency flat even when ClickHouse is merging.
type Pipeline struct {
	cfg   config.IngestConfig
	st    store.Store
	costs *cost.Table

	queues []chan *model.Span
	stop   chan struct{}
	wg     sync.WaitGroup

	accepted    atomic.Int64
	rejected    atomic.Int64
	dropped     atomic.Int64
	rateLimited atomic.Int64
	flushMs     atomic.Int64 // EWMA-ish counter of flush duration

	rateMu   sync.Mutex
	rateTok  float64
	rateLast time.Time

	secCount       atomic.Int64
	lastQPS        atomic.Int64
	started        time.Time
	spooled        atomic.Int64
	spooledBatches atomic.Int64
	spoolSeq       atomic.Int64
	spoolBytes     atomic.Int64 // 当前 spool 目录已占用字节数（近似）

	redactor             *Redactor
	contentSamplePercent int
}

func NewPipeline(cfg config.IngestConfig, st store.Store, costs *cost.Table, red *Redactor, contentSamplePercent int) *Pipeline {
	if cfg.Shards < 1 {
		cfg.Shards = 8
	}
	if contentSamplePercent <= 0 {
		contentSamplePercent = 100
	}
	p := &Pipeline{cfg: cfg, st: st, costs: costs, redactor: red, stop: make(chan struct{}),
		contentSamplePercent: contentSamplePercent,
		queues:               make([]chan *model.Span, cfg.Shards), started: time.Now()}
	for i := range p.queues {
		p.queues[i] = make(chan *model.Span, cfg.QueueSize)
	}
	return p
}

func (p *Pipeline) Start(ctx context.Context) {
	for i := range p.queues {
		p.wg.Add(1)
		go p.worker(ctx, p.queues[i])
	}
	p.wg.Add(2)
	go p.qpsLoop()
	go p.spoolLoop(ctx)
}

func (p *Pipeline) Stop() {
	close(p.stop)
	p.wg.Wait()
}

func (p *Pipeline) qpsLoop() {
	defer p.wg.Done()
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-p.stop:
			return
		case <-t.C:
			p.lastQPS.Store(p.secCount.Swap(0))
		}
	}
}

func (p *Pipeline) worker(ctx context.Context, q chan *model.Span) {
	defer p.wg.Done()
	batch := make([]*model.Span, 0, p.cfg.BatchRows)
	tick := time.NewTicker(p.cfg.BatchInterval)
	defer tick.Stop()
	flush := func() {
		if len(batch) == 0 {
			return
		}
		start := time.Now()
		err := p.st.InsertSpans(ctx, batch)
		if err != nil {
			p.dropped.Add(int64(len(batch)))
		}
		p.flushMs.Store(time.Since(start).Milliseconds())
		batch = batch[:0]
	}
	for {
		select {
		case <-p.stop:
			// drain what is queued
			for {
				select {
				case s := <-q:
					batch = append(batch, s)
					if len(batch) >= p.cfg.BatchRows {
						flush()
					}
				default:
					flush()
					return
				}
			}
		case s := <-q:
			batch = append(batch, s)
			if len(batch) >= p.cfg.BatchRows {
				flush()
			}
		case <-tick.C:
			flush()
		}
	}
}

// EnqueueResult reports what happened to a batch. The OTLP layer needs more
// than a count: a rate-limited or dropped batch must surface as 429 /
// RESOURCE_EXHAUSTED so the SDK retries, instead of a 200 that silently lies.
type EnqueueResult struct {
	Accepted    int
	Rejected    int // malformed spans (bad ids)
	RateLimited int // dropped by the token bucket
	Spooled     int // spilled to disk because every shard queue was full
	Dropped     int // lost: queue full and the spool write failed
}

// Retryable reports whether the client should back off and resend.
func (r EnqueueResult) Retryable() bool { return r.RateLimited > 0 || r.Dropped > 0 }

// String makes the result loggable in one line.
func (r EnqueueResult) String() string {
	return fmt.Sprintf("accepted=%d rejected=%d rate_limited=%d spooled=%d dropped=%d",
		r.Accepted, r.Rejected, r.RateLimited, r.Spooled, r.Dropped)
}

// Enqueue is non-blocking: it never applies backpressure to the HTTP handler.
func (p *Pipeline) Enqueue(spans []*model.Span) EnqueueResult {
	var res EnqueueResult
	for i, s := range spans {
		if s == nil || s.TraceID == "" || s.SpanID == "" {
			res.Rejected++
			p.rejected.Add(1)
			continue
		}
		if !p.allow() {
			res.RateLimited++
			p.rateLimited.Add(1)
			continue
		}
		p.enrich(s)
		q := p.queues[shardOf(s.TraceID, len(p.queues))]
		select {
		case q <- s:
			res.Accepted++
			p.accepted.Add(1)
			p.secCount.Add(1)
		default:
			// Queue full: spill to disk instead of blocking. Only count as
			// dropped when the disk fallback itself failed.
			rest := spans[i:]
			if p.spool(rest) {
				res.Spooled += len(rest)
				p.spooledBatches.Add(1)
				return res
			}
			res.Dropped += len(rest)
			p.dropped.Add(int64(len(rest)))
			return res
		}
	}
	return res
}

func shardOf(key string, n int) int {
	h := fnv.New32a()
	h.Write([]byte(key))
	return int(h.Sum32() % uint32(n))
}

// allow implements a simple token bucket shared by the whole pipeline.
func (p *Pipeline) allow() bool {
	if p.cfg.RateLimitPerSecond <= 0 {
		return true
	}
	p.rateMu.Lock()
	defer p.rateMu.Unlock()
	now := time.Now()
	if p.rateLast.IsZero() {
		p.rateLast = now
		p.rateTok = float64(p.cfg.RateLimitPerSecond)
	}
	elapsed := now.Sub(p.rateLast).Seconds()
	p.rateLast = now
	p.rateTok += elapsed * float64(p.cfg.RateLimitPerSecond)
	max := float64(p.cfg.RateLimitPerSecond)
	if p.rateTok > max {
		p.rateTok = max
	}
	if p.rateTok < 1 {
		return false
	}
	p.rateTok--
	return true
}

// enrich computes cost, applies content sampling and PII redaction.
func (p *Pipeline) enrich(s *model.Span) {
	if s.CostUSD == 0 && p.costs != nil {
		s.CostUSD = p.costs.Compute(s.Model, s.InputTokens, s.OutputTokens)
	}
	keepContent := true
	if p.contentSamplePercent > 0 && p.contentSamplePercent < 100 {
		keepContent = hashPercent(s.TraceID) < p.contentSamplePercent
	}
	if s.Status == model.StatusError {
		keepContent = true // always keep failing traces for debugging
	}
	if !keepContent {
		s.InputPreview, s.OutputPreview = "", ""
		if s.Attrs != nil {
			delete(s.Attrs, "gen_ai.input.messages")
			delete(s.Attrs, "gen_ai.output.messages")
		}
	}
	if p.redactor != nil {
		s.InputPreview = p.redactor.Apply(s.InputPreview)
		var kinds []string
		s.OutputPreview, kinds = p.redactor.ApplyKinds(s.OutputPreview)
		s.ErrorMsg = p.redactor.Apply(s.ErrorMsg)
		// 预览已经脱敏，pii_leak 评估器再去正则只会永远 ok。
		// 把“命中了哪几类”记在 span 上，评估时直接读这个事实。
		if len(kinds) > 0 {
			if s.Attrs == nil {
				s.Attrs = map[string]any{}
			}
			s.Attrs["obs.pii_redacted"] = strings.Join(kinds, ",")
		}
	}
}

func hashPercent(s string) int {
	h := fnv.New32a()
	h.Write([]byte(s))
	return int(h.Sum32() % 100)
}

// ---------------------------------------------------------------------------
// Disk spool
// ---------------------------------------------------------------------------

func (p *Pipeline) spool(spans []*model.Span) bool {
	if len(spans) == 0 {
		return true
	}
	if p.cfg.SpoolDir == "" {
		return false
	}
	// 磁盘兜底必须有上限：存储跟不上时 spool 会一直涨，把数据卷撑满之后
	// SQLite/ClickHouse 连事务都写不进去。超限就当背压处理（客户端重试）。
	if max := int64(p.cfg.SpoolMaxMB) << 20; max > 0 && p.spoolBytes.Load() > max {
		return false
	}
	if err := os.MkdirAll(p.cfg.SpoolDir, 0o755); err != nil {
		return false
	}
	// Unique name: concurrent spoolers can share a nanosecond, and os.Create
	// would truncate the other file (real data-loss bug).
	seq := p.spoolSeq.Add(1)
	fn := filepath.Join(p.cfg.SpoolDir,
		fmt.Sprintf("%d-%d-%d.jsonl", time.Now().UnixNano(), os.Getpid(), seq))
	f, err := os.OpenFile(fn, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return false
	}
	defer f.Close()
	w := bufio.NewWriter(f)
	enc := json.NewEncoder(w)
	for _, s := range spans {
		if err := enc.Encode(s); err != nil {
			return false
		}
	}
	if err := w.Flush(); err != nil {
		return false
	}
	if fi, err := f.Stat(); err == nil {
		p.spoolBytes.Add(fi.Size())
	}
	p.spooled.Add(1)
	return true
}

func (p *Pipeline) spoolLoop(ctx context.Context) {
	defer p.wg.Done()
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-p.stop:
			p.replaySpool(ctx)
			return
		case <-t.C:
			p.replaySpool(ctx)
		}
	}
}

func (p *Pipeline) replaySpool(ctx context.Context) {
	if p.cfg.SpoolDir == "" {
		return
	}
	entries, err := os.ReadDir(p.cfg.SpoolDir)
	if err != nil || len(entries) == 0 {
		return
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".jsonl") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	for _, name := range names {
		path := filepath.Join(p.cfg.SpoolDir, name)
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		var batch []*model.Span
		ok := true
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 1<<20), 4<<20)
		for sc.Scan() {
			var s model.Span
			if json.Unmarshal(sc.Bytes(), &s) == nil {
				batch = append(batch, &s)
			}
			if len(batch) >= p.cfg.BatchRows {
				if err := p.st.InsertSpans(ctx, batch); err != nil {
					log.Printf("spool replay: %v (file kept for retry)", err)
					ok = false
					break
				}
				batch = batch[:0]
			}
		}
		f.Close()
		if ok && len(batch) > 0 {
			if err := p.st.InsertSpans(ctx, batch); err != nil {
				log.Printf("spool replay: %v (file kept for retry)", err)
				ok = false
			}
		}
		if ok {
			if fi, err := os.Stat(path); err == nil {
				p.spoolBytes.Add(-fi.Size())
			}
			os.Remove(path)
		} else {
			return // retry on the next tick
		}
	}
}

// Stats returns the pipeline health snapshot for the platform view.
func (p *Pipeline) Stats() model.PipelineStats {
	var depth int64
	for _, q := range p.queues {
		depth += int64(len(q))
	}
	return model.PipelineStats{
		AcceptedSpans:  p.accepted.Load(),
		RejectedSpans:  p.rejected.Load(),
		QueueDepth:     depth,
		DroppedSpans:   p.dropped.Load(),
		FlushLatencyMs: float64(p.flushMs.Load()),
		IngestQPS:      float64(p.lastQPS.Load()),
		RateLimited:    p.rateLimited.Load(),
		SpoolBytes:     p.spoolSize(),
		UptimeSeconds:  int64(time.Since(p.started).Seconds()),
	}
}

func (p *Pipeline) spoolSize() int64 {
	var n int64
	entries, err := os.ReadDir(p.cfg.SpoolDir)
	if err != nil {
		return 0
	}
	for _, e := range entries {
		if info, err := e.Info(); err == nil {
			n += info.Size()
		}
	}
	return n
}

// ---------------------------------------------------------------------------
// PII redaction
// ---------------------------------------------------------------------------

// Redactor applies ordered regex rules. Rules are intentionally conservative:
// false positives are cheaper than leaking customer data. Rules can be swapped
// at runtime (the control plane owns the operator-editable patterns), so the
// rule slice is read under a lock — ingest rewrites span previews concurrently.
type Redactor struct {
	mu    sync.RWMutex
	rules []RedactRule
}

// RedactRule is one named redaction pattern. Name is reported downstream as an
// obs.pii_redacted kind, so the pii_leak evaluator can still tell that the
// original text carried PII.
type RedactRule struct {
	Name string
	Re   *regexp.Regexp
	Repl string
}

var defaultRules = []RedactRule{
	{"email", regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`), "[EMAIL]"},
	{"cn_id", regexp.MustCompile(`\b[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]\b`), "[ID_CARD]"},
	{"cn_phone", regexp.MustCompile(`\b1[3-9]\d{9}\b`), "[PHONE]"},
	{"bank_card", regexp.MustCompile(`\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|62\d{14,17})\b`), "[CARD]"},
	{"openai_key", regexp.MustCompile(`sk-[A-Za-z0-9_\-]{16,}`), "[API_KEY]"},
	{"aws_key", regexp.MustCompile(`AKIA[0-9A-Z]{16}`), "[AWS_KEY]"},
	{"jwt", regexp.MustCompile(`eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}`), "[JWT]"},
	{"bearer", regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._\-]{12,}`), "Bearer [TOKEN]"},
}

func NewRedactor() *Redactor { return &Redactor{rules: defaultRules} }

// DefaultRedactRules returns a copy of the built-in set. The control plane
// merges the operator's patterns with it without mutating the package default.
func DefaultRedactRules() []RedactRule {
	out := make([]RedactRule, len(defaultRules))
	copy(out, defaultRules)
	return out
}

// SetRules replaces the active rule set (control-plane edit). An empty slice
// turns redaction off; callers that want the built-ins must pass them in.
func (r *Redactor) SetRules(rules []RedactRule) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.rules = rules
	r.mu.Unlock()
}

func (r *Redactor) Apply(s string) string {
	out, _ := r.ApplyKinds(s)
	return out
}

// ApplyKinds redacts and reports which rule kinds matched, so downstream
// (the pii_leak evaluator) can still tell that the original text carried PII.
func (r *Redactor) ApplyKinds(s string) (string, []string) {
	if s == "" || r == nil {
		return s, nil
	}
	r.mu.RLock()
	rules := r.rules
	r.mu.RUnlock()
	var kinds []string
	for _, rule := range rules {
		if rule.Re.MatchString(s) {
			kinds = append(kinds, rule.Name)
			s = rule.Re.ReplaceAllString(s, rule.Repl)
		}
	}
	return s, kinds
}

// SetRedactorRules swaps the ingest redaction rules (control-plane edit).
func (p *Pipeline) SetRedactorRules(rules []RedactRule) {
	if p == nil || p.redactor == nil {
		return
	}
	p.redactor.SetRules(rules)
}

// ApplyToAttrs redacts every string value in the attribute map (mutates).
func (r *Redactor) ApplyToAttrs(attrs map[string]any) {
	for k, v := range attrs {
		if s, ok := v.(string); ok {
			attrs[k] = r.Apply(s)
		}
	}
}
