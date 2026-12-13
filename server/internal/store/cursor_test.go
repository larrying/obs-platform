package store

import "testing"

func TestCursorRoundTrip(t *testing.T) {
	enc := EncodeCursor(1797123456789, "trace-abc")
	ms, id, ok := DecodeCursor(enc)
	if !ok || ms != 1797123456789 || id != "trace-abc" {
		t.Fatalf("decode(%q) = %d,%q,%v", enc, ms, id, ok)
	}
	if _, _, ok := DecodeCursor("not-base64!!"); ok {
		t.Fatal("invalid cursor accepted")
	}
}
