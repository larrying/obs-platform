package doris

import (
	"context"
	"database/sql/driver"
	"fmt"
)

// initConnector 在每条新连接建立后执行 SET（exec_mem_limit / parallel tasks）。
// 小内存实例上，rollup 的 INSERT…SELECT 默认可能申请很大内存，导致 BE 直接
// MEM_LIMIT_EXCEEDED；把限制贴在连接上比在每个查询里拼 SET 更可靠。
type initConnector struct {
	base  driver.Connector
	stmts []string
}

func (c *initConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.base.Connect(ctx)
	if err != nil {
		return nil, err
	}
	exec, ok := conn.(driver.ExecerContext)
	if !ok {
		_ = conn.Close()
		return nil, fmt.Errorf("doris: connection does not support ExecContext")
	}
	for _, stmt := range c.stmts {
		if _, err := exec.ExecContext(ctx, stmt, nil); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("doris: init %q: %w", stmt, err)
		}
	}
	return conn, nil
}

func (c *initConnector) Driver() driver.Driver { return c.base.Driver() }
