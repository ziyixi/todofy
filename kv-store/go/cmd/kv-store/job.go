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
	"github.com/ziyixi/todofy/packages/go-tracing/tracedjob"
)

// storeJobs does the jobs that app.toml declares.
type storeJobs struct {
	eng     *engine.Engine
	storage *gojobkit.StorageObjects
}

func (s storeJobs) copies() tracedjob.Storage {
	return tracedjob.Storage{Declared: declared.Storage, Objects: s.storage}
}

func (s storeJobs) KvStoreBackup(run *durable.Run) (map[string]any, error) {
	return tracedjob.Try(run, "kv-store-backup", s.copies(), func(storage *gojobkit.StorageObjects) durable.Handler {
		return kvsync.BackupJob(s.eng, storage, kvsync.SnapshotChunkBytes)
	})
}

func (s storeJobs) KvStoreFlush(run *durable.Run) (map[string]any, error) {
	return tracedjob.Try(run, "kv-store-flush", s.copies(), func(storage *gojobkit.StorageObjects) durable.Handler {
		return kvsync.DeltaJob(s.eng, storage, kvsync.DeltaPageRows, kvsync.SnapshotChunkBytes)
	})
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
