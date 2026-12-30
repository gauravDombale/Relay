// The standard Caddy, built here because the official program contains a Go version and libraries
// with known problems. See docs/adr/0013-https-proxy.md.
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"

	_ "github.com/caddyserver/caddy/v2/modules/standard"
)

func main() {
	caddycmd.Main()
}
