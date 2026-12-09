package sqlite

import (
	"fmt"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestListTracesTextDebug(t *testing.T) {
	db, err := Open("../../../../data/test/obs.db", 4, 8192, 5*time.Second)
	if err != nil {
		t.Skipf("no test db: %v", err)
	}
	defer db.Close()
	now := time.Now().UnixMilli()
	rows, total, err := db.ListTraces(t.Context(), store.Filter{FromMs: now - 6*3600*1000, ToMs: now, Text: "PHONE", Limit: 2})
	fmt.Println("err:", err, "total:", total, "rows:", len(rows))
}
