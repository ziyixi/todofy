package main

import (
	"context"
	"io"
	"os"

	"github.com/ziyixi/todofy/kv-store/go/declared"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/kv-store/go/jobs"
	kvsync "github.com/ziyixi/todofy/kv-store/go/sync"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
)

// storeJobs does the jobs that app.toml declares.
type storeJobs struct {
	eng     *engine.Engine
	storage *gojobkit.StorageObjects
}

func (s storeJobs) KvStoreBackup(run *durable.Run) (map[string]any, error) {
	return s.traced(run, "kv-store-backup", func(storage *gojobkit.StorageObjects) durable.Handler {
		return kvsync.BackupJob(s.eng, storage, kvsync.SnapshotChunkBytes)
	})
}

func (s storeJobs) KvStoreFlush(run *durable.Run) (map[string]any, error) {
	return s.traced(run, "kv-store-flush", func(storage *gojobkit.StorageObjects) durable.Handler {
		return kvsync.DeltaJob(s.eng, storage, kvsync.DeltaPageRows, kvsync.SnapshotChunkBytes)
	})
}

// traced runs one try of a job as a step that holds its calls to Storage. The slot is the work's ID, so the tries of
// one slot belong together.
func (s storeJobs) traced(run *durable.Run, id string, handler func(*gojobkit.StorageObjects) durable.Handler) (map[string]any, error) {
	var counts map[string]any
	work := []string{id + ":" + run.Slot().UTC().Format("20060102T1504")}
	err := tracing.Step(run.Context(), "job."+id, work, func(ctx context.Context) error {
		storage := *s.storage
		send := storage.Transport
		if send == nil {
			send = gojobkit.Send
		}
		send = tracing.Transport(declared.Storage, send)
		storage.Transport = func(spec gojobkit.RequestSpec) gojobkit.Response {
			spec.Context = context.WithoutCancel(ctx) // for its span alone: when a call ends is the job's to say
			return send(spec)
		}
		var err error
		counts, err = handler(&storage)(run)
		return err
	})
	return counts, err
}

// look is the `job` command on an open store; the record of the runs is on the store's own volume.
func (s storeJobs) look(args []string, out io.Writer) (int, error) {
	return durable.Main(args, jobs.Declared, jobs.Bind(s), durable.Options{Dir: kvsync.JobsDir(s.eng.DataDir), Out: out})
}

func runJob(args []string) (int, error) {
	eng, storage, err := openForSync("job", resolveDataDir(""))
	if err != nil {
		return 1, err
	}
	defer func() { _ = eng.Close() }()
	defer record()()
	return storeJobs{eng, storage}.look(args, os.Stdout)
}
