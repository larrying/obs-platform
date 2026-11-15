// Command agentobs is the single binary that runs every tier of the platform:
// ingest, writer, query/UI, and the diagnostic analyzer.
//
//	agentobs --role=all                       # local validation (SQLite)
//	agentobs --role=ingest  --bus=kafka       # production ingest tier
//	agentobs --role=writer  --bus=kafka       # production writer tier
//	agentobs --role=query   --storage=clickhouse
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

	"github.com/agentobs/obs-platform/server/internal/alert"
	"github.com/agentobs/obs-platform/server/internal/analyzer"
	"github.com/agentobs/obs-platform/server/internal/api"
	"github.com/agentobs/obs-platform/server/internal/config"
	"github.com/agentobs/obs-platform/server/internal/cost"
	"github.com/agentobs/obs-platform/server/internal/eval"
	"github.com/agentobs/obs-platform/server/internal/ingest"
	"github.com/agentobs/obs-platform/server/internal/store"
	"github.com/agentobs/obs-platform/server/internal/store/clickhouse"
	"github.com/agentobs/obs-platform/server/internal/store/sqlite"
)

var version = "0.1.0-dev"

// runHealthCheck lets container healthchecks work in distroless images (no
// shell, no curl). Exit 0 when /healthz answers 200.
func runHealthCheck() int {
	addr := os.Getenv("AGENTOBS_HEALTH_ADDR")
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
		log.Println("agentobs", version)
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
		SlowThresholdMs: cfg.Eval.SlowThresholdMs, SamplePercent: 100,
	}, judge)
	srv.SetEval(evalWorker)
	if cfg.Role == "all" || cfg.Role == "query" {
		evalWorker.LogStart()
		go evalWorker.Run(ctx)
	}

	notifier := alert.NewNotifier(st, "http://"+cfg.HTTP.Addr)
	engine := alert.New(st, notifier)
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
		log.Printf("agentobs %s role=%s storage=%s bus=%s ui=http://localhost%s",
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
