package backup

import (
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

const (
	backups     = "backups/"
	maxManifest = 8 << 20
	workFolder  = 0o700
)

var (
	prefixPattern = regexp.MustCompile(`\Abackups/\d{4}-\d{2}-\d{2}T\d{6}Z/\z`)
	keyPattern    = regexp.MustCompile(`\A[A-Za-z0-9_./-]{1,900}\z`)
)

// Restore is the command the VPS installer runs once, before any workload starts, in the backup job's own Pod: it brings
// back the databases RESTORE_DATABASES names. A database whose file is there is left alone, so on a server that kept its
// disk this does nothing. jobs is where the backup job keeps its log. It writes one line, vps_restore, with an outcome:
//
//   - current: every named database is there; nothing was read.
//   - nothing_recorded: none is there and Storage holds no complete backup (a first install): the service starts empty.
//   - restored: the missing databases came from the newest complete backup, which is named by its time.
func Restore(out io.Writer, jobs string) error {
	fields, err := restore(jobs)
	if err != nil {
		code := "internal"
		var known *gojobkit.JobError
		if errors.As(err, &known) {
			code = known.Code
		}
		fields = map[string]any{"code": code}
	}
	fields["ok"] = err == nil
	return errors.Join(err, gojobkit.Emit(out, "vps_restore", fields))
}

func restore(jobs string) (map[string]any, error) {
	missing, err := missingDatabases()
	if err != nil {
		return nil, err
	}
	if len(missing) == 0 {
		return map[string]any{"outcome": "current"}, nil
	}
	storage, err := openStorage()
	if err != nil {
		return nil, err
	}
	keys, err := storage.Keys(backups)
	if err != nil {
		return nil, err
	}
	names := slices.Sorted(maps.Keys(missing))
	fields := map[string]any{"outcome": "nothing_recorded", "databases": strings.Join(names, ",")}
	prefix := newest(keys)
	if prefix == "" {
		return fields, nil
	}
	rows, err := rebuildMissing(storage, prefix, missing, names)
	if err != nil {
		return nil, err
	}
	fields["outcome"], fields["backup"] = "restored", strings.Trim(strings.TrimPrefix(prefix, backups), "/")
	fields["rows"], fields["objects"], fields["bytes"] = rows, storage.Reads, storage.ReadBytes
	return fields, durable.ForgetUnfinished(jobs)
}

// missingDatabases are the named databases without a file. A write-ahead log or journal without its database is a disk
// this cannot judge.
func missingDatabases() (map[string]string, error) {
	known, err := readDatabases(os.Getenv("BACKUP_DATABASES"))
	if err != nil {
		return nil, err
	}
	missing := map[string]string{}
	seen := map[string]bool{}
	for name := range strings.SplitSeq(os.Getenv("RESTORE_DATABASES"), ",") {
		name = strings.TrimSpace(name)
		if known[name] == "" || seen[name] {
			return nil, gojobkit.NewJobError("restore_databases_invalid")
		}
		seen[name] = true
		if exists(known[name]) {
			continue
		}
		if exists(known[name]+"-wal") || exists(known[name]+"-journal") {
			return nil, gojobkit.NewJobError("workspace_diverged")
		}
		missing[name] = known[name]
	}
	return missing, nil
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return !errors.Is(err, os.ErrNotExist)
}

// newest is the newest backup whose manifest is there; a backup writes its manifest last.
func newest(keys []string) string {
	found := ""
	for _, key := range keys {
		if prefix, complete := strings.CutSuffix(key, manifestName); complete && prefixPattern.MatchString(prefix) {
			found = max(found, prefix)
		}
	}
	return found
}

// rebuildMissing downloads everything and checks it before the first database takes its place.
func rebuildMissing(storage *gojobkit.StorageObjects, prefix string, missing map[string]string, names []string) (rows int64, err error) {
	root, err := os.MkdirTemp("", "platform-restore-*")
	if err != nil {
		return 0, err
	}
	defer func() { _ = os.RemoveAll(root) }()
	if err := download(storage, prefix, root, names); err != nil {
		return 0, err
	}
	for _, name := range names {
		counts, err := replaceMissing(root, prefix, name, missing[name])
		if err != nil {
			return 0, err
		}
		for _, count := range counts {
			rows += count
		}
	}
	return rows, nil
}

// replaceMissing rebuilds a database next to its target, on the same volume, and moves it into place in one step.
func replaceMissing(root, prefix, name, path string) (map[string]int64, error) {
	staging := filepath.Join(filepath.Dir(path), ".restore-"+name)
	if err := errors.Join(os.RemoveAll(staging), os.Mkdir(staging, workFolder)); err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(staging) }()
	counts, err := Rebuild(root, prefix, staging, name)
	if err != nil {
		return nil, err
	}
	return counts, os.Rename(filepath.Join(staging, name+".sqlite3"), path)
}

// download puts the manifest and the parts of the named databases under root, each checked against the manifest.
func download(storage *gojobkit.StorageObjects, prefix, root string, names []string) error {
	raw, err := storage.Read(prefix+manifestName, maxManifest)
	if err != nil {
		return err
	}
	read, err := readManifest(raw)
	if err != nil {
		return err
	}
	for _, name := range names {
		if !slices.ContainsFunc(read.Databases, func(entry databaseEntry) bool { return entry.Name == name }) {
			return gojobkit.NewJobError("database_missing")
		}
	}
	if err := save(root, prefix+manifestName, raw); err != nil {
		return err
	}
	for _, table := range read.Tables {
		if !slices.Contains(names, table.Database) {
			continue
		}
		for _, part := range table.Parts {
			if !strings.HasPrefix(part.Key, prefix) || !keyPattern.MatchString(part.Key) || !filepath.IsLocal(part.Key) ||
				filepath.Clean(part.Key) != part.Key {
				return gojobkit.NewJobError("manifest_invalid")
			}
			data, err := storage.Read(part.Key, maxPartBytes)
			if err != nil {
				return err
			}
			if err := errors.Join(part.check(data), save(root, part.Key, data)); err != nil {
				return err
			}
		}
	}
	return nil
}

func save(root, key string, data []byte) error {
	const ownerOnly = 0o600
	path := filepath.Join(root, key)
	if err := os.MkdirAll(filepath.Dir(path), workFolder); err != nil {
		return err
	}
	return os.WriteFile(path, data, ownerOnly)
}
