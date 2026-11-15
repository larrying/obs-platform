package api

import (
	"encoding/json"
	"testing"
)

// Strict OpenAI-compatible gateways validate the JSON-Schema of every tool.
// A nil []string marshals to null and they reject the whole chat request with
// "Tool 0 function has invalid 'parameters' schema: None is not of type 'array'"
// — which is exactly what an internal one-api/vLLM gateway did while
// opencode.ai silently accepted it.
func TestAIToolsSchemaIsValidJSONSchema(t *testing.T) {
	s := &Server{}
	tools := s.aiTools(nil)
	if len(tools) == 0 {
		t.Fatal("no tools")
	}
	raw, err := json.Marshal(tools)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded []struct {
		Type     string `json:"type"`
		Function struct {
			Name       string         `json:"name"`
			Parameters map[string]any `json:"parameters"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for i, tl := range decoded {
		if tl.Type != "function" {
			t.Errorf("tool %d (%s): type = %q, want function", i, tl.Function.Name, tl.Type)
		}
		p := tl.Function.Parameters
		if p == nil {
			t.Fatalf("tool %d (%s): parameters missing", i, tl.Function.Name)
		}
		if p["type"] != "object" {
			t.Errorf("tool %d (%s): parameters.type = %v, want object", i, tl.Function.Name, p["type"])
		}
		if _, ok := p["properties"].(map[string]any); !ok {
			t.Errorf("tool %d (%s): parameters.properties must be an object", i, tl.Function.Name)
		}
		req, ok := p["required"]
		if !ok {
			t.Errorf("tool %d (%s): required field missing", i, tl.Function.Name)
			continue
		}
		if _, ok := req.([]any); !ok { // null decodes to nil, not []any
			t.Errorf("tool %d (%s): required must be an array, got %#v", i, tl.Function.Name, req)
		}
	}
	// Guard against any other null sneaking into a schema.
	var walk func(v any, path string)
	walk = func(v any, path string) {
		switch x := v.(type) {
		case nil:
			t.Errorf("%s is null", path)
		case map[string]any:
			for k, vv := range x {
				walk(vv, path+"."+k)
			}
		case []any:
			for j, vv := range x {
				walk(vv, path+"[]")
				_ = j
			}
		}
	}
	for _, tl := range decoded {
		walk(map[string]any(tl.Function.Parameters), tl.Function.Name)
	}
}
