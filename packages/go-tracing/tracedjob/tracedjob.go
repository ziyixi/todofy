// Package tracedjob joins request tracing to the jobs of go-jobkit/durable. It is a package of its own, so that a service
// without jobs does not carry their record.
package tracedjob

import (
	"context"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
)

// Storage is the client a job copies to Storage with, and how app.toml declares it.
type Storage struct {
	Declared goservice.DependencySpec
	Objects  *gojobkit.StorageObjects
}

// Try runs one try of the job as a step that holds its calls to Storage. The slot is the work's ID, so the tries of one
// slot belong together.
func Try(run *durable.Run, id string, storage Storage, handler func(*gojobkit.StorageObjects) durable.Handler) (map[string]any, error) {
	var counts map[string]any
	work := []string{id + ":" + run.Slot().UTC().Format("20060102T1504")}
	err := tracing.Step(run.Context(), "job."+id, work, func(ctx context.Context) error {
		objects := *storage.Objects
		send := objects.Transport
		if send == nil {
			send = gojobkit.Send
		}
		send = tracing.Transport(storage.Declared, send)
		objects.Transport = func(spec gojobkit.RequestSpec) gojobkit.Response {
			spec.Context = context.WithoutCancel(ctx) // for its span alone: when a call ends is the job's to say
			return send(spec)
		}
		var err error
		counts, err = handler(&objects)(run)
		return err
	})
	return counts, err
}
