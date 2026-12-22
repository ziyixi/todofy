module github.com/ziyixi/todofy

go 1.26.0

toolchain go1.27.5

tool (
	github.com/googleapis/api-linter/v2/cmd/api-linter
	github.com/rhysd/actionlint/cmd/actionlint
)

// api-linter's own copy of googleapis: it interprets the google.api annotations through this compiled genproto code,
// while buf compiles the module against the googleapis commit proto/buf.lock pins. Bump the two together:
// proto/tools/api-linter/googleapis (googleapis-check, run by //proto:api_lint_test) fails until every imported
// googleapis file is the same in both.
require (
	cloud.google.com/go/longrunning v1.6.0
	google.golang.org/genproto v0.0.0-20261214173527-5f09e1c32006
	google.golang.org/genproto/googleapis/api v0.0.0-20261214173527-5f09e1c32006
	google.golang.org/protobuf v1.36.12
)

require (
	github.com/robfig/cron/v3 v3.0.1
	modernc.org/sqlite v1.64.0
)

// Request tracing of the Go services (packages/go-tracing).
require (
	go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp v0.73.0
	go.opentelemetry.io/otel v1.48.0
	go.opentelemetry.io/otel/metric v1.48.0
	go.opentelemetry.io/otel/sdk v1.48.0
	go.opentelemetry.io/otel/trace v1.48.0
)

// The host connector's upgrade helper (tools/vps-bootstrap/connector-upgrade) opens its request with openat and fstat.
require golang.org/x/sys v0.51.0

// The host converge agent (tools/vps-bootstrap/host-agent) arms a host and starts units over systemd's D-Bus API on
// its private socket.
require (
	github.com/coreos/go-systemd/v22 v22.8.0
	github.com/godbus/dbus/v5 v5.2.4
)

// A private component normalizes and folds Unicode text, and matches it with lookaround and Unicode word boundaries.
require (
	github.com/dlclark/regexp2/v2 v2.15.1
	golang.org/x/text v0.45.0
)

require (
	bitbucket.org/creachadair/stringset v0.0.12 // indirect
	cloud.google.com/go v0.123.0 // indirect
	cloud.google.com/go/auth v0.24.7 // indirect
	cloud.google.com/go/auth/oauth2adapt v0.3.1 // indirect
	cloud.google.com/go/compute/metadata v0.10.0 // indirect
	github.com/bmatcuk/doublestar/v4 v4.10.4 // indirect
	github.com/bufbuild/protocompile v0.14.1 // indirect
	github.com/cespare/xxhash/v2 v2.3.0 // indirect
	github.com/clipperhouse/uax29/v2 v2.7.0 // indirect
	github.com/dustin/go-humanize v1.1.0 // indirect
	github.com/fatih/color v1.19.0 // indirect
	github.com/felixge/httpsnoop v1.1.0 // indirect
	github.com/gertd/go-pluralize v0.2.1 // indirect
	github.com/go-logr/logr v1.4.4 // indirect
	github.com/go-logr/stdr v1.2.2 // indirect
	github.com/google/s2a-go v0.1.11 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/googleapis/api-linter/v2 v2.4.1 // indirect
	github.com/googleapis/enterprise-certificate-proxy v0.3.26 // indirect
	github.com/googleapis/gax-go/v2 v2.27.1 // indirect
	github.com/mattn/go-colorable v0.1.14 // indirect
	github.com/mattn/go-isatty v0.0.24 // indirect
	github.com/mattn/go-runewidth v0.0.21 // indirect
	github.com/mattn/go-shellwords v1.0.12 // indirect
	github.com/ncruces/go-strftime v1.1.0 // indirect
	github.com/olekukonko/tablewriter v0.0.5 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	github.com/rhysd/actionlint v1.7.12 // indirect
	github.com/spf13/pflag v1.0.10 // indirect
	github.com/stoewer/go-strcase v1.3.1 // indirect
	go.opentelemetry.io/auto/sdk v1.2.2 // indirect
	go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc v0.72.0 // indirect
	go.opentelemetry.io/otel/log v1.48.0 // indirect
	go.yaml.in/yaml/v4 v4.0.0-rc.3 // indirect
	golang.org/x/crypto v0.61.0 // indirect
	golang.org/x/net v0.65.0 // indirect
	golang.org/x/oauth2 v0.38.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/time v0.16.0 // indirect
	google.golang.org/api v0.319.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20261208174415-ec42e8b014cb // indirect
	google.golang.org/grpc v1.86.0 // indirect
	gopkg.in/yaml.v3 v3.0.1 // indirect
	modernc.org/libc v1.80.1 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.12.1 // indirect
)
