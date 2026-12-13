// Package doris implements store.Store on Apache Doris 4.1 (MySQL protocol).
//
// # 文件结构
//
//	db.go / connector.go   连接、连接级 SET、schema 检查、分区初始化
//	insert.go              spans 幂等写入 + traces/sessions 派生
//	rollup.go              分钟批、水位、RepairGaps
//	where.go / guard.go    过滤条件、列表窗口护栏
//	read_traces.go         链路列表/详情/span 列表
//	read_agg.go            Overview/Series/SpanSeries
//	read_breakdown.go      Breakdown/Agents
//	read_ops.go            分布/拓扑/错误聚类/会话/分面
//	read_apps.go           Applications/ObservedServiceNamespaces/SLO
//	read_eval.go           评估
//	read_alerts.go         告警规则/实例/渠道/静默/投递
//	read_problems.go       problems + audit
//	read_ai.go             AI 审计
//	read_analytics.go      通用分组
//	maintenance.go         分区/保留/统计
//	tags.go                对象标签（Tagger）
//	schema/                内嵌 DDL
//
// # 约定
//
//   - 标识符一律反引号（namespace 等是保留字）。
//   - 写路径幂等：Unique Key + 派生重算；重放不翻倍。
//   - 聚合表（*_1m）只从去重后的 spans/traces 生成；重放按桶删除再插入。
//   - 时间统一毫秒 epoch；查询必须带时间窗；列表有 30 天护栏。
//   - 精确 p95 只在 ≤24h 用明细窗口，长窗口用 16 桶插值（显式近似）。
package doris
