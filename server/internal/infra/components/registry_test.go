package components

import "testing"

func TestRegistryIsComplete(t *testing.T) {
	if err := Validate(); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"linux"} {
		if _, ok := Get("host", want); !ok {
			t.Fatalf("missing host/%s", want)
		}
	}
	if _, ok := Get("db", "postgres"); !ok {
		t.Fatal("missing postgres")
	}
	if _, ok := Get("middleware", "kafka"); !ok {
		t.Fatal("missing kafka")
	}
	if len(List("middleware")) < 2 {
		t.Fatal("middleware catalog is incomplete")
	}
}
