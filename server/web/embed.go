// Package webembeds the static UI so the binary is fully self-contained.
package web

import "embed"

//go:embed static
var FS embed.FS
