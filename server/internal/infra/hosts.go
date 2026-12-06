package infra

import (
	"context"
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// 主机：GET /api/v1/infra/hosts、GET /api/v1/infra/hosts/{name}
// ---------------------------------------------------------------------------
//
// 下面的常量既是口径也是文档。所有表达式都带一个 %s 插槽：列表页传空串（全部
// 实例），详情页传 `,instance="10.0.0.1:9100"`。口径只有一份，两处不会漂移。
const (
	// 枚举：up{job=~"node.*"} 是最便宜的存在性指标（一次抓取一个值），并且顺带
	// 给出 up/down；node_uname_info 是兜底（有些环境只保留 uname 指标）。
	exprHostUp    = `up{job=~"node.*"%s}`
	exprHostUname = `node_uname_info{%s}`

	// cpu = 100 × (1 − 平均空闲率)：node_cpu_seconds_total 每核一条，先 rate 5m
	// 再 avg by(instance) 得到整机平均空闲比例。例：空闲 0.75 → cpu_pct=25。
	exprHostCPUTemplate = `100 * (1 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"%s}[5m])))`

	// mem = 100 × (1 − 可用/总量)，两个指标都是字节，比例无量纲。
	// 例：可用 1GiB / 总量 4GiB → mem_pct=75。
	exprHostMemTemplate = `100 * (1 - node_memory_MemAvailable_bytes{%s} / node_memory_MemTotal_bytes{%s})`

	// disk = 各挂载点使用率的**最大值**（页面要的是"哪块盘快满了"）。
	// 排除 tmpfs / overlay：前者是内存盘，后者是容器镜像层，都会让整机数字虚高。
	exprHostDiskTemplate = `max by (instance) (100 * (1 - node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"%s} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay"%s}))`

	// 网络吞吐（字节/秒）：按 instance 汇总所有物理网卡。排除 lo 与容器网桥
	// （veth / docker / br-），否则同一条流量会被网桥再算一遍。
	exprHostNetInTemplate  = `sum by (instance) (rate(node_network_receive_bytes_total{device!~"lo|veth.*|docker.*|br-.*"%s}[5m]))`
	exprHostNetOutTemplate = `sum by (instance) (rate(node_network_transmit_bytes_total{device!~"lo|veth.*|docker.*|br-.*"%s}[5m]))`
)

// HostRow 是主机列表的一行。除 name/status/region/labels 外都是可空字段。
type HostRow struct {
	Name   string `json:"name"`
	Status string `json:"status"` // up | down | unknown
	// 百分比是 0-100 的浮点数；net_* 是字节/秒。
	CPUPct    *float64          `json:"cpu_pct"`
	MemPct    *float64          `json:"mem_pct"`
	DiskPct   *float64          `json:"disk_pct"`
	NetInBps  *float64          `json:"net_in_bps"`
	NetOutBps *float64          `json:"net_out_bps"`
	Region    string            `json:"region"` // 取 region 标签，缺失为空串
	Labels    map[string]string `json:"labels"`
}

// HostDetail 是单台主机的标签、最近一次有数据的时刻与四条折线。
type HostDetail struct {
	Name       string            `json:"name"`
	Labels     map[string]string `json:"labels"`
	LastSeenMs int64             `json:"last_seen_ms"` // 窗口内最后一个采样点；0 = 窗口内没有数据
	Series     HostSeries        `json:"series"`
}

// HostSeries 是详情页的四条折线（与前端图表一一对应）。
type HostSeries struct {
	CPU   []Point `json:"cpu"`
	Mem   []Point `json:"mem"`
	Disk  []Point `json:"disk"`
	NetIn []Point `json:"net_in"`
}

// hostExpr 用同一个实例匹配器替换表达式里的所有 %s 插槽。
// instance 必须已经过 ValidInstanceName 校验（那里的字符集不含引号/反斜杠）。
func hostExpr(tmpl, instance string) string {
	if instance == "" {
		return strings.ReplaceAll(tmpl, "%s", "")
	}
	return strings.ReplaceAll(tmpl, "%s", `,instance="`+instance+`"`)
}

// hostEntry 是枚举出来的一台主机。
type hostEntry struct {
	name   string
	status string
	labels map[string]string
}

// Hosts 返回主机列表。所有取值都在窗口右端 toMs（"现在"）取一次。
func (c *Client) Hosts(ctx context.Context, toMs int64) ([]HostRow, error) {
	hosts, err := c.hostIndex(ctx, toMs)
	if err != nil {
		return nil, err
	}
	if len(hosts) == 0 {
		return []HostRow{}, nil
	}

	cpu, err := c.instantBy(ctx, hostExpr(exprHostCPUTemplate, ""), toMs, instanceOf)
	if err != nil {
		return nil, err
	}
	mem, err := c.instantBy(ctx, hostExpr(exprHostMemTemplate, ""), toMs, instanceOf)
	if err != nil {
		return nil, err
	}
	disk, err := c.instantBy(ctx, hostExpr(exprHostDiskTemplate, ""), toMs, instanceOf)
	if err != nil {
		return nil, err
	}
	netIn, err := c.instantBy(ctx, hostExpr(exprHostNetInTemplate, ""), toMs, instanceOf)
	if err != nil {
		return nil, err
	}
	netOut, err := c.instantBy(ctx, hostExpr(exprHostNetOutTemplate, ""), toMs, instanceOf)
	if err != nil {
		return nil, err
	}

	rows := make([]HostRow, 0, len(hosts))
	for _, h := range hosts {
		rows = append(rows, HostRow{
			Name:      h.name,
			Status:    h.status,
			CPUPct:    pick(cpu, h.name),
			MemPct:    pick(mem, h.name),
			DiskPct:   pick(disk, h.name),
			NetInBps:  pick(netIn, h.name),
			NetOutBps: pick(netOut, h.name),
			Region:    h.labels["region"],
			Labels:    h.labels,
		})
	}
	// 上游返回顺序不保证稳定；列表页要能对比两次刷新，所以按名字排序。
	sort.Slice(rows, func(i, j int) bool { return rows[i].Name < rows[j].Name })
	return rows, nil
}

// hostIndex 枚举主机实例。up{job=~"node.*"} 优先（顺带拿到 up/down）；它没有序列
// （环境里没抓 node job）时退到 node_uname_info，此时 status 只能是 unknown ——
// 没有 up 序列就是没测过，不能凭空写 up。
func (c *Client) hostIndex(ctx context.Context, toMs int64) ([]hostEntry, error) {
	series, err := c.instant(ctx, hostExpr(exprHostUp, ""), toMs)
	if err != nil {
		return nil, err
	}
	out := make([]hostEntry, 0, len(series))
	if len(series) > 0 {
		for _, s := range series {
			name := instanceOf(s.Labels)
			if name == "" {
				continue
			}
			v, ok := lastValue(s)
			out = append(out, hostEntry{name: name, status: upStatus(v, ok), labels: s.Labels})
		}
	} else {
		uname, err := c.instant(ctx, hostExpr(exprHostUname, ""), toMs)
		if err != nil {
			return nil, err
		}
		for _, s := range uname {
			name := instanceOf(s.Labels)
			if name == "" {
				continue
			}
			out = append(out, hostEntry{name: name, status: statusUnknown, labels: s.Labels})
		}
	}

	// 同一实例可能被多个 job 抓到（node job 重叠）：列表里只留第一行，
	// 否则同一台机器会出现两次，而详情页只有一个。
	seen := make(map[string]bool, len(out))
	uniq := out[:0]
	for _, e := range out {
		if seen[e.name] {
			continue
		}
		seen[e.name] = true
		uniq = append(uniq, e)
	}
	return uniq, nil
}

// Host 返回单台主机的标签、最近采样时刻与四条折线（cpu / mem / disk / net_in）。
//
// name 就是列表页的 name（instance 标签值）。未知主机不是错误：返回空标签、空
// 序列、last_seen_ms=0，页面显示"暂无数据"，而不是把详情页变成一个 404。
func (c *Client) Host(ctx context.Context, name string, fromMs, toMs, stepMs int64) (HostDetail, error) {
	d := HostDetail{
		Name:   name,
		Labels: map[string]string{},
		Series: HostSeries{CPU: []Point{}, Mem: []Point{}, Disk: []Point{}, NetIn: []Point{}},
	}

	// 标签优先 node_uname_info（nodename / machine / release 都在这里），没有再退到 up。
	labels, err := c.firstLabels(ctx, hostExpr(exprHostUname, name), toMs)
	if err != nil {
		return d, err
	}
	if len(labels) == 0 {
		if labels, err = c.firstLabels(ctx, hostExpr(exprHostUp, name), toMs); err != nil {
			return d, err
		}
	}
	if len(labels) > 0 {
		d.Labels = labels
	}

	for _, line := range []struct {
		tmpl string
		dst  *[]Point
	}{
		{exprHostCPUTemplate, &d.Series.CPU},
		{exprHostMemTemplate, &d.Series.Mem},
		{exprHostDiskTemplate, &d.Series.Disk},
		{exprHostNetInTemplate, &d.Series.NetIn},
	} {
		pts, err := c.rangePoints(ctx, hostExpr(line.tmpl, name), fromMs, toMs, stepMs)
		if err != nil {
			return d, err
		}
		*line.dst = pts
	}
	d.LastSeenMs = lastPointTS(d.Series)
	return d, nil
}

// lastPointTS 取四条折线里最晚的采样时刻。
func lastPointTS(s HostSeries) int64 {
	var last int64
	for _, pts := range [][]Point{s.CPU, s.Mem, s.Disk, s.NetIn} {
		if n := len(pts); n > 0 && pts[n-1].TS > last {
			last = pts[n-1].TS
		}
	}
	return last
}
