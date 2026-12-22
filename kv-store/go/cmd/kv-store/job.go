package main

import (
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

// copies is the Storage client of one run, whose trace holds its calls.
func (s storeJobs) copies(run *durable.Run) *gojobkit.StorageObjects {
	storage := *s.storage
	storage.Transport = tracing.Within(run.Context())(declared.Storage, storage.Transport)
	return &storage
}

func (s storeJobs) KvStoreBackup(run *durable.Run) (map[string]any, error) {
	return kvsync.BackupJob(s.eng, s.copies(run), kvsync.SnapshotChunkBytes)(run)
}

func (s storeJobs) KvStoreFlush(run *durable.Run) (map[string]any, error) {
	return kvsync.DeltaJob(s.eng, s.copies(run), kvsync.DeltaPageRows, kvsync.SnapshotChunkBytes)(run)
}

// look is the `job` command on an open store; the record of the runs is on the store's own volume.
func (s storeJobs) look(args []string, out io.Writer) (int, error) {
	options := durable.Options{Dir: kvsync.JobsDir(s.eng.DataDir), Out: out, Around: tracing.Try}
	return durable.Main(args, jobs.Declared, jobs.Bind(s), options)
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
