package config

import (
	"strings"
	"testing"
)

// Features that are documented but not implemented must fail at startup.
// Silently accepting them is how a deployment ends up writing to nowhere.
func TestUnimplementedFeaturesFailLoudly(t *testing.T) {
	cases := []struct {
		name string
		mut  func(*Config)
		want string
	}{
		{"kafka bus", func(c *Config) { c.Bus.Driver = "kafka"; c.Bus.Kafka.Brokers = []string{"k:9092"} }, "kafka"},
		{"archive", func(c *Config) { c.Retention.Archive = true }, "archive"},
	}
	for _, c := range cases {
		cfg := Default()
		c.mut(cfg)
		err := cfg.Validate()
		if err == nil {
			t.Errorf("%s: expected an error, got nil", c.name)
			continue
		}
		if !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: error %q should mention %q", c.name, err, c.want)
		}
	}
}

// The Copilot SSE stream can run 170s; a 60s write timeout cut it mid-answer.
func TestWriteTimeoutCoversAIStream(t *testing.T) {
	c := Default()
	if c.HTTP.WriteTimeout < 170_000_000_000 {
		t.Errorf("write_timeout = %v, must cover the 170s AI stream", c.HTTP.WriteTimeout)
	}
}
