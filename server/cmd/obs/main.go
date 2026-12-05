// Command obs is the single binary that runs every tier of the platform:
// ingest, writer, query/UI, and the diagnostic analyzer.
//
//	obs --role=all                       # local validation (SQLite)
//	obs --role=ingest  --bus=kafka       # production ingest tier
//	obs --role=writer  --bus=kafka       # production writer tier
//	obs --role=query   --storage=clickhouse
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	// Embed the IANA time zone database: the runtime image is distroless/alpine
	// and ships no /usr/share/zoneinfo, so TZ had no effect and every timestamp
	// was UTC.
	"time"
	_ "time/tzdata"

	"github.com/obsplatform/obs/server/internal/alert"
	"github.com/obsplatform/obs/server/internal/analyzer"
	"github.com/obsplatform/obs/server/internal/api"
	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/clickhouse"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

var version = "0.1.0-dev"

// runHealthCheck lets container healthchecks work in distroless images (no
// shell, no curl). Exit 0 when /healthz answers 200.
func runHealthCheck() int {
	addr := os.Getenv("OBS_HEALTH_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8686"
	}
	cl := &http.Client{Timeout: 3 * time.Second}
	resp, err := cl.Get("http://" + addr + "/healthz")
	if err != nil {
		fmt.Fprintln(os.Stderr, "health:", err)
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		fmt.Fprintln(os.Stderr, "health: status", resp.StatusCode)
		return 1
	}
	return 0
}

func main() {
	// `obs prune` 是独立子命令：手动按小时裁剪历史数据（演示/小机器必备）。
	if len(os.Args) > 1 && os.Args[1] == "prune" {
		os.Exit(runPrune(os.Args[2:]))
	}

	var (
		cfgPath   = flag.String("config", "", "path to config.yaml")
		role      = flag.String("role", "", "all|ingest|query|writer")
		storage   = flag.String("storage", "", "sqlite|clickhouse")
		addr      = flag.String("addr", "", "HTTP listen address")
		otlpAddr  = flag.String("otlp-addr", "", "OTLP/HTTP listen address")
		grpcAddr  = flag.String("grpc-addr", "", "OTLP/gRPC listen address (empty disables it)")
		showVer   = flag.Bool("version", false, "print version")
		healthChk = flag.Bool("health-check", false, "probe the local /healthz and exit 0/1")
	)
	flag.Parse()
	if *showVer {
		log.Println("obs", version)
		return
	}
	if *healthChk {
		os.Exit(runHealthCheck())
	}

	loadDotEnv(".judge.env")
	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	if *role != "" {
		cfg.Role = *role
	}
	if *storage != "" {
		cfg.Storage.Driver = *storage
	}
	if *addr != "" {
		cfg.HTTP.Addr = *addr
	}
	if *otlpAddr != "" {
		cfg.Ingest.OTLPAddr = *otlpAddr
	}
	if *grpcAddr != "" {
		cfg.Ingest.GRPCAddr = *grpcAddr
	}
	if err := cfg.Validate(); err != nil {
		log.Fatalf("config: %v", err)
	}

	st, err := openStore(cfg)
	if err != nil {
		log.Fatalf("storage: %v", err)
	}
	defer st.Close()
	// ClickHouse 的 TTL 在 schema 里是默认值：这里按配置的保留期覆盖，
	// 否则 OBS_RETENTION_KEEP 对 CH 后端不生效（数据永远留 30/400 天）。
	if cfg.Storage.Driver == "clickhouse" {
		if r, ok := st.(interface {
			ApplyRetention(context.Context, int, int) error
		}); ok {
			// Keep（如 6h/7d）优先；换成天数给 CH 的 TTL 用
			days := cfg.Retention.MetadataDays
			if cfg.Retention.Keep != "" {
				if d, err := time.ParseDuration(cfg.Retention.Keep); err == nil && d > 0 {
					days = int(d.Hours()/24) + 1
				}
			}
			content := cfg.Retention.ContentDays
			if content > days {
				content = days
			}
			if err := r.ApplyRetention(context.Background(), content, days); err != nil {
				log.Printf("clickhouse retention: %v", err)
			}
		}
	}
	selfCheck(cfg, st)

	costs := cost.New(cfg.Ingest.CostTable)
	pipe := ingest.NewPipeline(cfg.Ingest, st, costs, ingest.NewRedactor(), cfg.Sampling.HeadPercent)
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	pipe.Start(ctx)

	srv := api.New(cfg, st, pipe, costs, version)
	judgeCfg := eval.JudgeConfig{
		BaseURL: cfg.Eval.Judge.BaseURL, Model: cfg.Eval.Judge.Model,
		APIKey: cfg.Eval.Judge.APIKey, SessionID: cfg.Eval.Judge.SessionID,
		Timeout: cfg.Eval.Judge.Timeout, Mock: cfg.Eval.Judge.Mock,
	}
	var judge *eval.Judge
	if judgeCfg.Enabled() {
		judge = eval.NewJudge(judgeCfg)
	}
	evalWorker := eval.NewWorker(st, eval.Config{
		Enabled: cfg.Eval.Enabled, Interval: cfg.Eval.Interval, Lookback: cfg.Eval.Lookback,
		BatchSize: cfg.Eval.BatchSize, MaxPerDay: cfg.Eval.MaxPerDay,
		SlowThresholdMs: cfg.Eval.SlowThresholdMs, SamplePercent: cfg.Eval.SamplePercent,
	}, judge)
	srv.SetEval(evalWorker)
	// 首启灌演示数据（空库 + OBS_DEMO_SEED=1 时）
	srv.SeedDemoIfNeeded(ctx)
	if cfg.Role == "all" || cfg.Role == "query" {
		evalWorker.LogStart()
		go evalWorker.Run(ctx)
	}

	notifier := alert.NewNotifier(st, "http://"+cfg.HTTP.Addr)
	// 内部告警平台：单出口 webhook（OBS_ALERT_WEBHOOK_URL / _SECRET）
	whCfg := alert.WebhookConfig{
		Enabled: os.Getenv("OBS_ALERT_WEBHOOK_ENABLED") == "1" || os.Getenv("OBS_ALERT_WEBHOOK_URL") != "",
		URL:     os.Getenv("OBS_ALERT_WEBHOOK_URL"),
		Secret:  os.Getenv("OBS_ALERT_WEBHOOK_SECRET"),
		Tenant:  "default",
		BaseURL: "http://localhost" + cfg.HTTP.Addr,
	}
	// env 只在显式配置时覆盖（否则保留控制面里保存的配置）
	if whCfg.URL != "" {
		srv.SetWebhookConfig(whCfg)
	}
	webhookSender := alert.NewWebhookSender(st, srv.WebhookConfigSnapshot)
	srv.AttachWebhook(webhookSender)
	engine := alert.New(st, notifier)
	engine.SetWebhook(webhookSender)
	srv.SetAlerting(engine, notifier)
	if cfg.Role == "all" || cfg.Role == "query" {
		go engine.Run(ctx)
	}
	httpSrv := &http.Server{
		Addr:         cfg.HTTP.Addr,
		Handler:      srv.Handler(),
		ReadTimeout:  cfg.HTTP.ReadTimeout,
		WriteTimeout: cfg.HTTP.WriteTimeout,
		IdleTimeout:  90 * time.Second,
	}

	errc := make(chan error, 3)
	go func() {
		log.Printf("obs %s role=%s storage=%s bus=%s ui=http://localhost%s",
			version, cfg.Role, cfg.Storage.Driver, cfg.Bus.Driver, cfg.HTTP.Addr)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errc <- err
		}
	}()

	// OTLP/HTTP listens on its own port (4318) by default, same handler tree.
	if cfg.Ingest.OTLPAddr != "" && cfg.Ingest.OTLPAddr != cfg.HTTP.Addr &&
		(cfg.Role == "all" || cfg.Role == "ingest") {
		otlpSrv := &http.Server{
			Addr:         cfg.Ingest.OTLPAddr,
			Handler:      srv.Handler(),
			ReadTimeout:  30 * time.Second,
			WriteTimeout: 30 * time.Second,
		}
		go func() {
			log.Printf("otlp/http listening on %s", cfg.Ingest.OTLPAddr)
			if err := otlpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				errc <- err
			}
		}()
		defer func() {
			sctx, c := context.WithTimeout(context.Background(), 5*time.Second)
			defer c()
			_ = otlpSrv.Shutdown(sctx)
		}()
	}

	// OTLP/gRPC on 4317. Python, Java and .NET exporters default to this.
	if cfg.Ingest.GRPCAddr != "" && (cfg.Role == "all" || cfg.Role == "ingest") {
		grpcSrv := srv.NewGRPCServer()
		lis, lerr := net.Listen("tcp", cfg.Ingest.GRPCAddr)
		if lerr != nil {
			log.Fatalf("otlp/grpc listen %s: %v", cfg.Ingest.GRPCAddr, lerr)
		}
		go func() {
			log.Printf("otlp/grpc listening on %s", cfg.Ingest.GRPCAddr)
			if err := grpcSrv.Serve(lis); err != nil {
				errc <- err
			}
		}()
		defer grpcSrv.GracefulStop()
	}

	// Rollup worker: dashboards read pre-aggregated rows instead of scanning raw
	// spans (this is what keeps p95 latency in the low milliseconds).
	if cfg.Storage.Driver == "sqlite" {
		go func() {
			// One-time + periodic gap repair (expensive, never in a request).
			st.RepairGaps(ctx)
			st.VerifyRollup(ctx, 6)
			_, _ = st.TableStats(ctx)
			st.BackfillErrors(ctx)
			recent := time.NewTicker(60 * time.Second)
			defer recent.Stop()
			repair := time.NewTicker(5 * time.Minute)
			defer repair.Stop()
			tick := time.NewTicker(5 * time.Second)
			defer tick.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-recent.C:
					st.RefreshRecent(ctx, 10)
				case <-repair.C:
					st.RepairGaps(ctx)
					st.VerifyRollup(ctx, 6)
				case <-tick.C:
					for i := 0; i < 20 && ctx.Err() == nil; i++ {
						if err := st.Rollup(ctx, 0, time.Now().UnixMilli()); err != nil {
							log.Printf("rollup: %v", err)
							break
						}
						if st.RollupLag(ctx) <= 60000 {
							break
						}
					}
				}
			}
		}()
		// Retention worker: hourly.
		go func() {
			t := time.NewTicker(time.Hour)
			defer t.Stop()
			for {
				if keepMs := cfg.Retention.KeepMs(); keepMs > 0 {
					// 配置了 retention.keep（如 3h）：按小时裁剪，且每小时顺带回收磁盘
					// 不在这里 VACUUM：它会锁库几十秒到几分钟。稳态下 SQLite 复用空闲页，
					// 文件大小到达高水位后不再增长；需要真正回收磁盘时跑 `obs prune --vacuum`。
					if _, err := st.PruneKeep(ctx, keepMs, false, false); err != nil && ctx.Err() == nil {
						log.Printf("retention: %v", err)
					}
					continue
				}
				if err := st.Prune(ctx, cfg.Retention.MetadataDays, cfg.Retention.ContentDays); err != nil && ctx.Err() == nil {
					log.Printf("prune: %v", err)
				}
				select {
				case <-ctx.Done():
					return
				case <-t.C:
				}
			}
		}()
	}

	// The analyzer only runs where it can see the data.
	if cfg.Role == "all" || cfg.Role == "query" {
		go analyzer.New(st).Run(ctx)
	}

	select {
	case <-ctx.Done():
		log.Println("shutting down…")
	case err := <-errc:
		log.Printf("server error: %v", err)
	}
	shutdownCtx, c := context.WithTimeout(context.Background(), 15*time.Second)
	defer c()
	_ = httpSrv.Shutdown(shutdownCtx)
	pipe.Stop()
}

func openStore(cfg *config.Config) (store.Store, error) {
	switch cfg.Storage.Driver {
	case "sqlite":
		if err := os.MkdirAll(dirOf(cfg.Storage.SQLite.Path), 0o755); err != nil {
			return nil, err
		}
		return sqlite.Open(cfg.Storage.SQLite.Path, cfg.Storage.SQLite.ReadConns,
			cfg.Storage.SQLite.CacheKiB, cfg.Storage.SQLite.BusyTimeout)
	case "clickhouse":
		log.Printf("storage: clickhouse %v db=%s", cfg.Storage.ClickHouse.Addrs, cfg.Storage.ClickHouse.Database)
		return clickhouse.Open(cfg.Storage)
	default:
		return nil, errors.New("unknown storage driver")
	}
}

// selfCheck logs the conditions that historically made the platform slow or
// fall over: too many raw spans, a big database file, rollup falling behind, and
// a nearly full disk. Warnings are advisory — the process still starts, because
// refusing to boot an observability backend is worse than a slow query.
func selfCheck(cfg *config.Config, st store.Store) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	stats, err := st.TableStats(ctx)
	if err == nil {
		var spans, total int64
		var bytes int64
		for _, t := range stats {
			total += t.Rows
			bytes += t.Bytes
			if t.Name == "spans" {
				spans = t.Rows
			}
		}
		if spans > 2_000_000 {
			log.Printf("selfcheck: %d raw spans (limit ~2M) — queries will degrade; run `obs prune --keep %s`",
				spans, keepLabel(cfg))
		}
		if bytes > 2<<30 {
			log.Printf("selfcheck: data file %.1f GB — run `obs prune --keep %s --vacuum`", float64(bytes)/(1<<30), keepLabel(cfg))
		}
		log.Printf("selfcheck: %d rows / %.0f MB total, retention keep=%s", total, float64(bytes)/(1<<20), keepLabel(cfg))
	}
	if lag := st.RollupLag(ctx); lag > 10*60_000 {
		log.Printf("selfcheck: rollup is %.0f min behind — dashboards read stale numbers", float64(lag)/60000)
	}
	if free, ok := diskFreeMB("."); ok && free < 2048 {
		log.Printf("selfcheck: only %d MB free on the data volume — prune or expand before it fills (a full disk truncates the DB)", free)
	}
}

func keepLabel(cfg *config.Config) string {
	if cfg.Retention.Keep != "" {
		return cfg.Retention.Keep
	}
	return fmt.Sprintf("%dd", cfg.Retention.MetadataDays)
}

func diskFreeMB(dir string) (int64, bool) {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(dir, &fs); err != nil {
		return 0, false
	}
	return int64(fs.Bavail) * int64(fs.Bsize) / (1 << 20), true
}

// runPrune implements `obs prune --keep 3h [--vacuum] [--dry-run]`.
// It prints a report so an operator can see what disappeared before/after.
func runPrune(args []string) int {
	fs := flag.NewFlagSet("prune", flag.ExitOnError)
	keep := fs.String("keep", "", "raw-data window to keep, e.g. 3h / 90m / 7d (default: retention.keep or 3h)")
	vacuum := fs.Bool("vacuum", false, "VACUUM afterwards to give disk space back (slow, needs ~2x free space)")
	dry := fs.Bool("dry-run", false, "only report how much would be deleted")
	cfgPath := fs.String("config", "", "path to config.yaml")
	storage := fs.String("storage", "", "sqlite|clickhouse")
	_ = fs.Parse(args)

	loadDotEnv(".judge.env")
	cfg, err := config.Load(*cfgPath)
	if err != nil {
		log.Fatalf("config: %v", err)
	}
	if *storage != "" {
		cfg.Storage.Driver = *storage
	}
	keepMs := cfg.Retention.KeepMs()
	if *keep != "" {
		ms, ok := config.ParseKeep(*keep)
		if !ok {
			log.Fatalf("--keep %q is not a duration (try 3h / 90m / 7d)", *keep)
		}
		keepMs = ms
	}
	if keepMs <= 0 {
		keepMs = 3 * 3600_000
	}
	st, err := openStore(cfg)
	if err != nil {
		log.Fatalf("storage: %v", err)
	}
	defer st.Close()
	rep, err := st.PruneKeep(context.Background(), keepMs, *vacuum, *dry)
	if err != nil {
		log.Fatalf("prune: %v", err)
	}
	printPruneReport(rep)
	return 0
}

func printPruneReport(r store.PruneReport) {
	mb := func(b int64) string { return fmt.Sprintf("%.0f MB", float64(b)/1048576) }
	mode := "pruned"
	if r.DryRun {
		mode = "would delete (dry-run)"
	}
	fmt.Printf("keep=%-5s  %s\n", time.Duration(r.KeepMs)*time.Millisecond, mode)
	fmt.Printf("  spans        %10d\n  traces       %10d\n  sessions     %10d\n", r.Spans, r.Traces, r.Sessions)
	fmt.Printf("  metrics_1m   %10d\n  trace_1m     %10d\n  tool_1m      %10d\n  eval_scores  %10d\n", r.Metrics, r.TraceRollup, r.ToolRollup, r.EvalScores)
	fmt.Printf("  size         %s -> %s%s\n", mb(r.BytesBefore), mb(r.BytesAfter), map[bool]string{true: "  (VACUUMed)", false: ""}[r.Vacuumed])
	fmt.Printf("  took         %d ms\n", r.DurationMs)
	if r.DryRun {
		fmt.Println("  (dry-run: nothing was deleted; re-run without --dry-run to apply)")
	}
}

// loadDotEnv reads KEY=VALUE lines into the environment (does not override).
func loadDotEnv(path string) {
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k, v = strings.TrimSpace(k), strings.Trim(strings.TrimSpace(v), `"'`)
		if os.Getenv(k) == "" {
			_ = os.Setenv(k, v)
		}
	}
}

func dirOf(path string) string {
	for i := len(path) - 1; i >= 0; i-- {
		if path[i] == '/' {
			return path[:i]
		}
	}
	return "."
}
