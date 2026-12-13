// Package web embeds the built single-page UI so the binary is self-contained.
package web

import "embed"

// UIAssets holds the Vite build output (index.html + assets/*). It is produced
// by `make ui`; a placeholder index.html is committed so a clean checkout
// still compiles.
//
//go:embed ui swaggerui
var FS embed.FS
