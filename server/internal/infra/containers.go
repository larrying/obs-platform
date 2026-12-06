package infra

import (
	"context"
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// 容器：GET /api/v1/infra/containers
// ---------------------------------------------------------------------------
//
// 一行 = 一个容器（namespace + pod + container 三元组）。name 是 container 标签值，
// 因为 cpu/mem/restarts 这些指标本身就是按容器分开报的：把多个容器揉成一个 pod
// 行会让数字无法核对。
const (
	// 枚举：kube_pod_container_info（kube-state-metrics）优先，它每条容器一条序列；
	// 没有 kube-state-metrics 时退到 cAdvisor 的 container_last_seen。
	// 两者都排除 container="" 的 pod 级 cgroup 汇总序列。
	exprContainerInfo = `kube_pod_container_info{container!=""}`
	exprContainerSeen = `container_last_seen{container!=""}`

	// node 来自 kube_pod_info（Pod 调度到哪台机器）；Pod 未调度时该标签为空。
	exprContainerNode = `max by (namespace, pod, node) (kube_pod_info)`

	// cpu_cores = 每秒消耗的 CPU 秒数（1 = 一个核跑满）。
	exprContainerCPU = `sum by (container, pod, namespace) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))`

	// mem_bytes = 工作集内存（working set 已扣掉可回收的 page cache）。
	exprContainerMem = `sum by (container, pod, namespace) (container_memory_working_set_bytes{container!=""})`

	// restarts = 容器重启次数（单调累计），按容器汇总。
	exprContainerRestarts = `sum by (container, pod, namespace) (kube_pod_container_status_restarts_total)`

	// uptime_s = 现在 − 容器启动时刻。
	exprContainerUptime = `time() - max by (container, pod, namespace) (container_start_time_seconds{container!=""})`

	// 状态三件套：同一个容器同一时刻只会有其中一个为 1。
	exprContainerRunning    = `sum by (container, pod, namespace) (kube_pod_container_status_running)`
	exprContainerWaiting    = `sum by (container, pod, namespace) (kube_pod_container_status_waiting)`
	exprContainerTerminated = `sum by (container, pod, namespace) (kube_pod_container_status_terminated)`
)

// ContainerRow 是容器列表的一行。数值字段可空（null）：没有 cAdvisor 指标的容器
// 也照样列出（例如刚创建、还没来得及抓取）。
type ContainerRow struct {
	Name      string   `json:"name"` // container 标签值
	Namespace string   `json:"namespace"`
	Workload  string   `json:"workload"`
	Node      string   `json:"node"`
	Status    string   `json:"status"` // running | pending | terminated | unknown
	CPUCores  *float64 `json:"cpu_cores"`
	MemBytes  *float64 `json:"mem_bytes"`
	Restarts  *float64 `json:"restarts"`
	UptimeS   *float64 `json:"uptime_s"`
}

// containerKeyOf 是容器归并键：namespace + pod + container。
// 容器名在同一个 Pod 内唯一，全局唯一的是这个三元组。
func containerKeyOf(labels map[string]string) string {
	k, ok := joinLabels(labels, "pod", "container")
	if !ok {
		return ""
	}
	return labels["namespace"] + "\x00" + k
}

// containerEntry 是枚举出来的一个容器。
type containerEntry struct {
	key    string
	labels map[string]string
}

// Containers 返回容器列表。namespace / workload 为空表示不过滤。
func (c *Client) Containers(ctx context.Context, toMs int64, namespace, workload string) ([]ContainerRow, error) {
	entries, err := c.containerIndex(ctx, toMs)
	if err != nil {
		return nil, err
	}
	if len(entries) == 0 {
		return []ContainerRow{}, nil
	}

	cpu, err := c.instantBy(ctx, exprContainerCPU, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	mem, err := c.instantBy(ctx, exprContainerMem, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	restarts, err := c.instantBy(ctx, exprContainerRestarts, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	uptime, err := c.instantBy(ctx, exprContainerUptime, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	running, err := c.instantBy(ctx, exprContainerRunning, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	waiting, err := c.instantBy(ctx, exprContainerWaiting, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	terminated, err := c.instantBy(ctx, exprContainerTerminated, toMs, containerKeyOf)
	if err != nil {
		return nil, err
	}
	nodes, err := c.podNodes(ctx, toMs)
	if err != nil {
		return nil, err
	}

	rows := make([]ContainerRow, 0, len(entries))
	for _, e := range entries {
		ns := e.labels["namespace"]
		wl := workloadOf(e.labels)
		if namespace != "" && ns != namespace {
			continue
		}
		if workload != "" && wl != workload {
			continue
		}
		rows = append(rows, ContainerRow{
			Name:      e.labels["container"],
			Namespace: ns,
			Workload:  wl,
			Node:      nodes[ns+"\x00"+e.labels["pod"]],
			Status:    containerStatus(e.key, running, waiting, terminated),
			CPUCores:  pick(cpu, e.key),
			MemBytes:  pick(mem, e.key),
			Restarts:  pick(restarts, e.key),
			UptimeS:   pick(uptime, e.key),
		})
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Namespace != rows[j].Namespace {
			return rows[i].Namespace < rows[j].Namespace
		}
		if rows[i].Workload != rows[j].Workload {
			return rows[i].Workload < rows[j].Workload
		}
		return rows[i].Name < rows[j].Name
	})
	return rows, nil
}

// containerIndex 枚举容器：kube_pod_container_info 优先，没有再退到 container_last_seen。
func (c *Client) containerIndex(ctx context.Context, toMs int64) ([]containerEntry, error) {
	series, err := c.instant(ctx, exprContainerInfo, toMs)
	if err != nil {
		return nil, err
	}
	if len(series) == 0 {
		if series, err = c.instant(ctx, exprContainerSeen, toMs); err != nil {
			return nil, err
		}
	}
	out := make([]containerEntry, 0, len(series))
	seen := make(map[string]bool, len(series))
	for _, s := range series {
		key := containerKeyOf(s.Labels)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, containerEntry{key: key, labels: s.Labels})
	}
	return out, nil
}

// podNodes 返回 namespace+pod → node 的映射。没有 kube_pod_info（只装了 cAdvisor）
// 时返回空映射，node 字段就是空字符串。
func (c *Client) podNodes(ctx context.Context, toMs int64) (map[string]string, error) {
	series, err := c.instant(ctx, exprContainerNode, toMs)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(series))
	for _, s := range series {
		node := s.Labels["node"]
		if node == "" {
			continue
		}
		out[s.Labels["namespace"]+"\x00"+s.Labels["pod"]] = node
	}
	return out, nil
}

// containerStatus 按 running → waiting → terminated 的顺序判定；三个指标都没有时
// 是 unknown（只有 cAdvisor、没有 kube-state-metrics 的集群就是这样）。
func containerStatus(key string, running, waiting, terminated map[string]float64) string {
	if v, ok := running[key]; ok && v >= 1 {
		return statusRunning
	}
	if v, ok := waiting[key]; ok && v >= 1 {
		return statusPending
	}
	if v, ok := terminated[key]; ok && v >= 1 {
		return statusTerminated
	}
	return statusUnknown
}

// workloadOf 推断容器所属的工作负载：
//  1. 有 workload / app_kubernetes_io_name / app 标签时直接用（约定优先）；
//  2. 否则按 Pod 命名约定截断：Deployment 的 Pod 是
//     <workload>-<ReplicaSet hash>-<pod id>（三段以上），去掉最后两段；
//     StatefulSet 的 <workload>-<序号> 只有两段，原样保留。
//
// namespace / workload 的 ?workload= 过滤用的就是这个值，所以列表页返回的
// workload 与过滤入参必须完全一致。
func workloadOf(labels map[string]string) string {
	for _, k := range []string{"workload", "app_kubernetes_io_name", "app"} {
		if v := labels[k]; v != "" {
			return v
		}
	}
	pod := labels["pod"]
	if parts := strings.Split(pod, "-"); len(parts) >= 3 {
		return strings.Join(parts[:len(parts)-2], "-")
	}
	return pod
}
