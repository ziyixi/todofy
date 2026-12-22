package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
	"github.com/ziyixi/todofy/packages/go-tracing/tracedjob"
	"github.com/ziyixi/todofy/platform/go/declared"
)

const storageInfo = "todofy storage vps-backup v1"

var pairPattern = regexp.MustCompile(`\A([a-z][a-z0-9-]{0,31})=(/[A-Za-z0-9._/-]{1,240})\z`)

// readDatabases reads BACKUP_DATABASES: name=path pairs, comma-separated.
func readDatabases(text string) (map[string]string, error) {
	found := map[string]string{}
	for item := range strings.SplitSeq(text, ",") {
		pair := pairPattern.FindStringSubmatch(strings.TrimSpace(item))
		if pair == nil || found[pair[1]] != "" || slices.Contains(strings.Split(pair[2], "/"), "..") {
			return nil, gojobkit.NewJobError("databases_invalid")
		}
		found[pair[1]] = pair[2]
	}
	return found, nil
}

func openStorage() (*gojobkit.StorageObjects, error) {
	key, err := gojobkit.StorageKey(os.Getenv("FLEET_REPORT_HMAC_KEY"), storageInfo)
	if err != nil {
		return nil, err
	}
	return declared.Storage.OpenObjects(key)
}

// Job is the job platform-backup of app.toml: a snapshot of each database, then its tables, then the manifest. A try
// that was cut off goes on from the same snapshots, so what it had stored counts.
func Job(run *durable.Run) (map[string]any, error) {
	sources, err := readDatabases(os.Getenv("BACKUP_DATABASES"))
	if err != nil {
		return nil, err
	}
	storage, err := openStorage()
	if err != nil {
		return nil, err
	}
	copies := tracedjob.Storage{Declared: declared.Storage, Objects: storage}
	return tracedjob.Try(run, "platform-backup", copies, func(storage *gojobkit.StorageObjects) durable.Handler {
		return func(run *durable.Run) (map[string]any, error) { return copyAll(run, storage, sources) }
	})
}

func copyAll(run *durable.Run, storage *gojobkit.StorageObjects, sources map[string]string) (map[string]any, error) {
	started, err := durable.Step(run, "start", func(context.Context) (time.Time, error) {
		return run.Now().UTC().Truncate(time.Second), nil
	})
	if err != nil {
		return nil, err
	}
	written := manifest{Format: format, StartedAt: started.Format(time.RFC3339), Databases: []databaseEntry{}, Tables: []tableEntry{}}
	prefix := "backups/" + started.Format("2006-01-02T150405Z") + "/"
	for _, name := range slices.Sorted(maps.Keys(sources)) {
		if err := backupDatabase(run, storage, &written, database{name: name, source: sources[name], prefix: prefix}); err != nil {
			return nil, err
		}
	}
	// Its time is kept first: a manifest that was stored before a crash is sent again as the same bytes, or Storage refuses
	// the second one.
	if written.CreatedAt, err = durable.Step(run, "created", func(context.Context) (string, error) {
		return run.Now().UTC().Format(time.RFC3339), nil
	}); err != nil {
		return nil, err
	}
	size, err := durable.Step(run, "manifest", func(context.Context) (int, error) {
		var raw bytes.Buffer
		encoder := json.NewEncoder(&raw)
		encoder.SetEscapeHTML(false)
		encoder.SetIndent("", " ")
		if err := encoder.Encode(written); err != nil {
			return 0, err
		}
		return raw.Len(), storage.PutAlone(prefix+manifestName, raw.Bytes())
	})
	if err != nil {
		return nil, err
	}
	return written.counts(size), nil
}

func (m *manifest) counts(manifestBytes int) map[string]any {
	rows, parts, size := int64(0), 0, int64(manifestBytes)
	for _, table := range m.Tables {
		rows += table.Rows
		parts += len(table.Parts)
		size += table.Bytes
	}
	return map[string]any{
		"databases": len(m.Databases), "tables": len(m.Tables), "rows": rows, "parts": parts, "objects": parts + 1, "bytes": size,
	}
}

type database struct{ name, source, prefix string }

func backupDatabase(run *durable.Run, storage *gojobkit.StorageObjects, written *manifest, item database) error {
	file := filepath.Join(run.Dir(), item.name+".sqlite3")
	size, err := durable.Step(run, "snapshot/"+item.name, func(ctx context.Context) (int64, error) {
		if err := snapshot(ctx, item.source, file); err != nil {
			return 0, err
		}
		info, err := os.Stat(file)
		if err != nil {
			return 0, err
		}
		return info.Size(), nil
	})
	if err != nil {
		return err
	}
	if info, err := os.Stat(file); err != nil || info.Size() != size {
		return durable.StartOver()
	}
	copied, err := openReadOnly(file)
	if err != nil {
		return err
	}
	defer func() { _ = copied.Close() }()
	entry, err := describe(run.Context(), copied, item.name)
	if err != nil {
		return err
	}
	tables, err := entry.tables()
	if err != nil {
		return err
	}
	written.Databases = append(written.Databases, *entry)
	parts := exporter{database: copied, name: item.name, prefix: item.prefix, put: storage.Put}
	for i, table := range tables {
		exported, err := durable.Step(run, fmt.Sprintf("table/%s/%d", item.name, i), func(ctx context.Context) (*tableEntry, error) {
			entry, err := parts.table(ctx, table)
			if err != nil {
				return nil, err
			}
			return entry, storage.Flush()
		})
		if err != nil {
			return err
		}
		written.Tables = append(written.Tables, *exported)
	}
	return nil
}
