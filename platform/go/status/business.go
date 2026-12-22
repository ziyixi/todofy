package status

import (
	"context"
	"os"
	"strings"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/answer"
	"github.com/ziyixi/todofy/platform/go/declared"
	"github.com/ziyixi/todofy/platform/go/newsletter"
)

// business is what an application says about itself, which Kubernetes cannot know. A ready process alone proves none of
// it.
type business struct {
	admission, health string
	// healthy is whether it does its work, as far as it says.
	healthy bool
	// sourceSHA and requestID are what the running image says it was built from and released by, "" when it does not say.
	sourceSHA, requestID string
	active, unknown      *int32
}

const (
	unknown     = "unknown"
	unsupported = "unsupported"
	monitorTime = 3 * time.Second
	maxCount    = 1000
	maxHealth   = 12 << 10

	// requestVariable holds the release that started this process.
	requestVariable = "PLATFORM_RELEASE_REQUEST_ID"
)

// The adapters: who says how an application is doing.
const (
	byNewsletter = "newsletter"
	byItself     = "personal-cloud"
	// byService is any service built with packages/go-service, by its health page.
	byService = "service"
	// byDeployment is an application that says nothing about itself.
	byDeployment = "deployment"
)

// applications are the sources of business.
type applications struct {
	newsletter newsletter.Monitor
	// services are the workloads with the adapter byService, by their Deployment.
	services map[string]*goservice.Dependency
}

func openApplications(workloads []workload) (applications, error) {
	opened := applications{services: map[string]*goservice.Dependency{}}
	var err error
	if opened.newsletter, err = newsletter.OpenMonitor(os.Getenv("NEWSLETTER_MONITOR_TOKEN")); err != nil {
		return opened, err
	}
	origin := os.Getenv(declared.Services.OriginVariable)
	for _, item := range workloads {
		if item.Adapter != byService {
			continue
		}
		at := strings.ReplaceAll(origin, "{deployment}", item.Deployment)
		if opened.services[item.Deployment], err = declared.Services.OpenAt(at, "", tracing.Transport); err != nil {
			return opened, err
		}
	}
	return opened, nil
}

func (a applications) read(ctx context.Context, item workload) business {
	switch item.Adapter {
	case byNewsletter:
		return a.readNewsletter(ctx)
	case byItself:
		return released(business{admission: unsupported, health: unsupported, healthy: true},
			goservice.SourceSHA(goservice.BuildInfoPath()), os.Getenv(requestVariable))
	case byService:
		return readHealth(ctx, a.services[item.Deployment], item.Deployment)
	default:
		return business{admission: unsupported, health: unsupported}
	}
}

func released(b business, sourceSHA, requestID string) business {
	if matches("SourceSha", sourceSHA) {
		b.sourceSHA = sourceSHA
	}
	if matches("RequestId", requestID) {
		b.requestID = requestID
	}
	return b
}

func (a applications) readNewsletter(ctx context.Context) business {
	ctx, cancel := context.WithTimeout(ctx, monitorTime)
	defer cancel()
	status, err := a.newsletter.Status(ctx)
	if err != nil || max(status.Queued, status.Inflight, status.Unknown) > maxCount {
		return business{admission: unknown, health: unknown}
	}
	read := business{
		admission: status.DrainState,
		health:    "unhealthy",
		healthy:   status.WorkerHealthy,
		active:    &status.Inflight,
		unknown:   &status.Unknown,
	}
	if status.DrainState == "active" {
		read.admission = "accepting"
	}
	if status.WorkerHealthy {
		read.health = "healthy"
	}
	return released(read, status.SourceSHA, status.RequestID)
}

// readHealth reads a service's health page, which names the service, its source and its release.
func readHealth(ctx context.Context, service *goservice.Dependency, name string) business {
	page, err := answer.Get(ctx, service, "/healthz", maxHealth)
	if err != nil || page.Text("service") != name || page.Text("status") != "ok" {
		return business{admission: unsupported, health: unknown}
	}
	read := business{admission: unsupported, health: "healthy", healthy: true}
	if page.Text("login_state") == "invalid" {
		// The service's own record of repeated failures of its login; the process still serves and is still released.
		read.health = "degraded"
	}
	return released(read, page.Text("source_sha"), page.Text("release_request_id"))
}
