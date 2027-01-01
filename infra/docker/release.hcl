# The images of a release. `scripts/release.mjs` runs this in a copy of one commit.
variable "VERSION" {}
variable "COMMIT" {}

group "default" {
  targets = ["api", "scheduler", "worker", "migrate", "web", "proxy"]
}

target "image" {
  context    = "."
  dockerfile = "infra/docker/Dockerfile"
  labels = {
    "org.opencontainers.image.version"  = VERSION
    "org.opencontainers.image.revision" = COMMIT
  }
}

target "api" {
  inherits = ["image"]
  # Without INCLUDE_DEV_LOGIN, so a release has no way to sign in without a password.
  args = { WORKSPACE = "apps/api", RELAY_VERSION = VERSION }
  tags = ["relay/api:${VERSION}"]
}

target "scheduler" {
  inherits = ["image"]
  args     = { WORKSPACE = "apps/scheduler", RELAY_VERSION = VERSION }
  tags     = ["relay/scheduler:${VERSION}"]
}

target "worker" {
  inherits = ["image"]
  args     = { WORKSPACE = "apps/worker", RELAY_VERSION = VERSION }
  tags     = ["relay/worker:${VERSION}"]
}

target "migrate" {
  inherits = ["image"]
  args     = { WORKSPACE = "packages/persistence", ENTRY = "migrate-cli.js", RELAY_VERSION = VERSION }
  tags     = ["relay/migrate:${VERSION}"]
}

target "web" {
  inherits   = ["image"]
  dockerfile = "infra/docker/Dockerfile.web"
  args       = { RELAY_VERSION = VERSION }
  tags       = ["relay/web:${VERSION}"]
}

target "proxy" {
  inherits   = ["image"]
  dockerfile = "infra/docker/Dockerfile.proxy"
  args       = { RELAY_VERSION = VERSION }
  tags       = ["relay/proxy:${VERSION}"]
}
