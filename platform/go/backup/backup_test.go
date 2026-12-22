package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	// written is the backup the Python program made of testdata/source.sql.
	written = "backups/2026-12-09T104000Z/"
	name    = "newsletter"
)

func execute(t *testing.T, path, script string) {
	t.Helper()
	database, err := openDatabase(path, url.Values{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	if _, err := database.Exec(script); err != nil {
		t.Fatal(err)
	}
}

func source(t *testing.T) string {
	t.Helper()
	script, err := os.ReadFile("testdata/source.sql")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "live.sqlite3")
	execute(t, path, string(script))
	return path
}

// contents is all of a database as SQLite itself writes it: values with their types, the schema and the counters.
func contents(t *testing.T, path string) []string {
	t.Helper()
	database, err := openReadOnly(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	queries := []string{
		"SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
		"SELECT name || ' ' || seq FROM sqlite_sequence ORDER BY name",
		"SELECT 'version ' || user_version FROM pragma_user_version",
		"SELECT quote(id) || quote(title) || quote(sent_at) || typeof(sent_at) || quote(\"order\") || typeof(\"order\") FROM editions ORDER BY id",
		"SELECT rowid || quote(value) || typeof(value) FROM anything ORDER BY rowid",
		"SELECT quote(key) || quote(value) || typeof(value) FROM settings ORDER BY key",
		"SELECT rowid || quote(a) || quote(b) FROM empty_one",
		"SELECT rowid || quote(note) FROM audit",
	}
	var lines []string
	for _, query := range queries {
		lines = append(lines, column(t, database, query)...)
	}
	return lines
}

func column(t *testing.T, database *sql.DB, query string) (lines []string) {
	t.Helper()
	rows, err := database.Query(query)
	if err != nil {
		t.Fatal(query, err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(query, err)
		}
		lines = append(lines, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(query, err)
	}
	return lines
}

func equal(t *testing.T, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("another database:\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func readFile(t *testing.T, elements ...string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(elements...))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func unpack(t *testing.T, data []byte) string {
	t.Helper()
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// back writes a database's backup under root, as the job does without Storage.
func back(t *testing.T, path, root string) *manifest {
	t.Helper()
	made, err := backUp(path, root)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(made)
	if err != nil {
		t.Fatal(err)
	}
	if err := save(root, written+manifestName, raw); err != nil {
		t.Fatal(err)
	}
	return made
}

func backUp(path, root string) (*manifest, error) {
	copied := filepath.Join(root, "copy.sqlite3")
	if err := os.MkdirAll(root, workFolder); err != nil {
		return nil, err
	}
	if err := snapshot(context.Background(), path, copied); err != nil {
		return nil, err
	}
	database, err := openReadOnly(copied)
	if err != nil {
		return nil, err
	}
	defer func() { _ = database.Close() }()
	entry, err := describe(context.Background(), database, name)
	if err != nil {
		return nil, err
	}
	tables, err := entry.tables()
	if err != nil {
		return nil, err
	}
	made := &manifest{Format: format, Databases: []databaseEntry{*entry}}
	parts := exporter{database: database, name: name, prefix: written, put: func(key string, data []byte) error { return save(root, key, data) }}
	for _, table := range tables {
		exported, err := parts.table(context.Background(), table)
		if err != nil {
			return nil, err
		}
		made.Tables = append(made.Tables, *exported)
	}
	return made, nil
}

func codeOf(err error) string {
	var known *gojobkit.JobError
	if errors.As(err, &known) {
		return known.Code
	}
	return fmt.Sprint(err)
}

func TestRebuildsABackupThePythonProgramMade(t *testing.T) {
	target := t.TempDir()
	counts, err := Rebuild("testdata/python", written, target)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]int64{
		"newsletter/editions": 4, "newsletter/anything": 17, "newsletter/settings": 2, "newsletter/empty_one": 0, "newsletter/audit": 1,
	}
	if !reflect.DeepEqual(counts, want) {
		t.Errorf("rows %v", counts)
	}
	equal(t, contents(t, filepath.Join(target, "newsletter.sqlite3")), contents(t, source(t)))
}

func TestWritesWhatThePythonProgramWrote(t *testing.T) {
	root := t.TempDir()
	mine := back(t, source(t), root)
	theirs, err := readManifest(readFile(t, "testdata/python", written+manifestName))
	if err != nil {
		t.Fatal(err)
	}
	for i, table := range theirs.Tables {
		for j, part := range table.Parts {
			// The two compress differently and write a real number's exponent differently; the values are the same.
			got, want := unpack(t, readFile(t, root, part.Key)), unpack(t, readFile(t, "testdata/python", part.Key))
			if !reflect.DeepEqual(values(t, got, len(table.Columns)), values(t, want, len(table.Columns))) {
				t.Errorf("%s:\n%s\nwant\n%s", part.Key, got, want)
			}
			mine.Tables[i].Parts[j].Bytes, mine.Tables[i].Parts[j].SHA256 = part.Bytes, part.SHA256
		}
		mine.Tables[i].Bytes = table.Bytes
	}
	mine.StartedAt, mine.CreatedAt = theirs.StartedAt, theirs.CreatedAt
	if !reflect.DeepEqual(mine, theirs) {
		t.Errorf("manifest %+v\nwant %+v", mine, theirs)
	}
}

func values(t *testing.T, lines string, width int) (rows [][]any) {
	t.Helper()
	for line := range strings.SplitSeq(strings.TrimSuffix(lines, "\n"), "\n") {
		row, err := readRow([]byte(line), width)
		if err != nil {
			t.Fatal(line, err)
		}
		rows = append(rows, row)
	}
	return rows
}

func TestEveryValueComesBackAsItWas(t *testing.T) {
	row := []any{
		nil, int64(0), int64(math.MaxInt64), int64(math.MinInt64), 0.0, math.Copysign(0, -1), 1.0, 1e21, 5e-324, 0.1, -1e-7,
		math.Inf(1), math.Inf(-1), "", "1", "<&> \" \\ \u2028 \x00 🙂", []byte{}, []byte{0, 255},
	}
	line, err := appendRow(nil, row)
	if err != nil {
		t.Fatal(err)
	}
	read, err := readRow(bytes.TrimSuffix(line, []byte("\n")), len(row))
	if err != nil || !reflect.DeepEqual(read, row) {
		t.Errorf("%s\nread as %#v, %v", line, read, err)
	}
	if negative := read[5].(float64); !math.Signbit(negative) {
		t.Error("lost the sign of -0.0")
	}
	if _, err := appendRow(nil, []any{"\xff"}); codeOf(err) != "text_invalid" {
		t.Errorf("a text that is not UTF-8: %v", err)
	}
	for _, line := range []string{
		`[1]`, `[1,2,3]`, `{"a":1}`, `[1,2] 3`, `[1,{"blob":"A"}]`, `[1,{"blob":"AA==","real":"NaN"}]`, `[1,{"real":"1"}]`, `[1,true]`,
		`[1,[]]`, `[1,9223372036854775808]`, `[1,1e999]`, ``,
	} {
		if _, err := readRow([]byte(line), 2); codeOf(err) != "row_invalid" {
			t.Errorf("%s: %v", line, err)
		}
	}
}

func TestALongTableIsSeveralParts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "live.sqlite3")
	const rows, size = 5, 3 << 20
	execute(t, path, fmt.Sprintf(`CREATE TABLE pages (body BLOB);
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < %d) INSERT INTO pages SELECT randomblob(%d) FROM n`, rows, size))
	root := t.TempDir()
	table := back(t, path, root).Tables[0]
	if len(table.Parts) != 3 || table.Parts[0].Rows != 2 || table.Parts[2].Rows != 1 || table.Rows != rows {
		t.Fatalf("parts %+v", table.Parts)
	}
	// Random bytes do not compress, but their base64 must not cost a third more than they do.
	if most := int64(rows * size * 11 / 10); table.Bytes > most {
		t.Errorf("%d bytes for %d", table.Bytes, rows*size)
	}
	if counts, err := Rebuild(root, written, t.TempDir()); err != nil || counts["newsletter/pages"] != rows {
		t.Errorf("rebuilt %v, %v", counts, err)
	}
}

func TestTheCopyIsTakenWhileTheServiceWrites(t *testing.T) {
	path := source(t)
	live, err := openDatabase(path, url.Values{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = live.Close() }()
	live.SetMaxOpenConns(1)
	// The first row is committed but only in the write-ahead log, as a service's newest rows are.
	if _, err := live.Exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO audit VALUES ('in the log');" +
		"BEGIN IMMEDIATE; INSERT INTO audit VALUES ('not committed')"); err != nil {
		t.Fatal(err)
	}
	made := back(t, path, t.TempDir())
	if _, err := live.Exec("COMMIT"); err != nil {
		t.Error(err)
	}
	if rows := made.Tables[4].Rows; rows != 2 {
		t.Errorf("copied %d rows of a table with 2 committed", rows)
	}
}

func TestADatabaseTakesItsPlaceOnlyWhole(t *testing.T) {
	broken, folder := t.TempDir(), t.TempDir()
	made := back(t, source(t), broken)
	made.Tables[4].Rows++
	raw, err := json.Marshal(made)
	if err != nil {
		t.Fatal(err)
	}
	put(t, broken, written+manifestName, raw)
	path := filepath.Join(folder, "newsletter.sqlite3")
	if _, err := replaceMissing(broken, written, name, path); codeOf(err) != "count_mismatch" {
		t.Errorf("a table that lacks a row: %v", err)
	}
	if left, err := os.ReadDir(folder); err != nil || len(left) != 0 {
		t.Errorf("a failed restore left %v, %v", left, err)
	}
	// What a restore killed half way left behind is no reason to refuse the next one.
	put(t, folder, ".restore-newsletter/newsletter.sqlite3", []byte("half"))
	if _, err := replaceMissing("testdata/python", written, name, path); err != nil {
		t.Fatal(err)
	}
	if left, err := os.ReadDir(folder); err != nil || len(left) != 1 || left[0].Name() != "newsletter.sqlite3" {
		t.Errorf("a restore left %v, %v", left, err)
	}
	equal(t, contents(t, path), contents(t, source(t)))
}

func TestRefusesADatabaseRowsCannotRebuild(t *testing.T) {
	for want, script := range map[string]string{
		"virtual_table_unsupported": "CREATE VIRTUAL TABLE pages USING fts5(body)",
		"table_name_invalid":        `CREATE TABLE "two words" (a)`,
		"column_name_invalid":       `CREATE TABLE pages ("two words")`,
		"text_invalid":              "CREATE TABLE pages (a); INSERT INTO pages VALUES (CAST(x'ff' AS TEXT))",
	} {
		path := filepath.Join(t.TempDir(), "live.sqlite3")
		execute(t, path, script)
		if _, err := backUp(path, t.TempDir()); codeOf(err) != want {
			t.Errorf("%s: %v", want, err)
		}
	}
	if _, err := backUp(filepath.Join(t.TempDir(), "absent.sqlite3"), t.TempDir()); codeOf(err) != "database_missing" {
		t.Errorf("no database: %v", err)
	}
	path := filepath.Join(t.TempDir(), "live.sqlite3")
	if err := os.WriteFile(path, bytes.Repeat([]byte("not a database "), 100), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := backUp(path, t.TempDir()); codeOf(err) != "snapshot_failed" {
		t.Errorf("no SQLite file: %v", err)
	}
}

func TestRefusesAChangedBackup(t *testing.T) {
	const part = written + "newsletter/audit/00001.ndjson.gz"
	root := t.TempDir()
	if err := fs.WalkDir(os.DirFS("testdata/python"), ".", func(key string, entry fs.DirEntry, err error) error {
		if err == nil && !entry.IsDir() {
			put(t, root, key, readFile(t, "testdata/python", key))
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	change := func(edit func(*manifest)) func(t *testing.T) {
		return func(t *testing.T) {
			t.Helper()
			read, err := readManifest(readFile(t, "testdata/python", written+manifestName))
			if err != nil {
				t.Fatal(err)
			}
			edit(read)
			raw, err := json.Marshal(read)
			if err != nil {
				t.Fatal(err)
			}
			put(t, root, written+manifestName, raw)
		}
	}
	for want, edit := range map[string]func(t *testing.T){
		"format_unsupported":  change(func(m *manifest) { m.Format = "vps-backup-v2" }),
		"manifest_invalid":    change(func(m *manifest) { m.Databases[0].Name = "../newsletter" }),
		"count_mismatch":      change(func(m *manifest) { m.Tables[4].Rows++ }),
		"rows_mismatch":       change(func(m *manifest) { m.Tables[4].Parts[0].Rows++ }),
		"table_name_invalid":  change(func(m *manifest) { m.Tables[4].Table = "audit; DROP" }),
		"column_name_invalid": change(func(m *manifest) { m.Tables[4].Columns[1] = `a"b` }),
		"part_missing":        change(func(m *manifest) { m.Tables[4].Parts[0].Key += "x" }),
		"part_mismatch": func(t *testing.T) {
			t.Helper()
			raw := readFile(t, root, part)
			raw[len(raw)-1] ^= 1
			put(t, root, part, raw)
		},
	} {
		put(t, root, part, readFile(t, "testdata/python", part))
		change(func(*manifest) {})(t)
		edit(t)
		target := t.TempDir()
		if _, err := Rebuild(root, written, target); codeOf(err) != want {
			t.Errorf("%s: %v", want, err)
		}
	}
	target := t.TempDir()
	put(t, target, "newsletter.sqlite3", nil)
	if _, err := Rebuild("testdata/python", written, target); codeOf(err) != "target_exists" {
		t.Errorf("over a file: %v", err)
	}
	if _, err := Rebuild("testdata/python", "backups/2026-12-10T104000Z/", t.TempDir()); codeOf(err) != "part_missing" {
		t.Errorf("no backup: %v", err)
	}
}

func put(t *testing.T, root, key string, data []byte) {
	t.Helper()
	if err := save(root, key, data); err != nil {
		t.Fatal(err)
	}
}

func TestTheNewestCompleteBackupCounts(t *testing.T) {
	const eighth, ninth = "backups/2026-12-08T104000Z/", "backups/2026-12-09T104000Z/"
	keys := []string{
		ninth + manifestName, eighth + manifestName, "backups/not-a-time/manifest.json", "other/2026-12-10T104000Z/manifest.json",
		"backups/2026-12-10T104000Z/newsletter/editions/00001.ndjson.gz",
	}
	if found := newest(keys); found != ninth {
		t.Errorf("chose %q", found)
	}
	if found := newest(keys[2:]); found != "" {
		t.Errorf("chose %q", found)
	}
}

func TestNamesTheDatabasesThatAreMissing(t *testing.T) {
	root := t.TempDir()
	path := func(name string) string { return filepath.Join(root, name) }
	put(t, root, "here.sqlite3", []byte("x"))
	put(t, root, "torn.sqlite3-wal", []byte("x"))
	t.Setenv("BACKUP_DATABASES", fmt.Sprintf("here=%s, gone=%s,torn=%s", path("here.sqlite3"), path("gone.sqlite3"), path("torn.sqlite3")))
	t.Setenv("RESTORE_DATABASES", "here,gone")
	if missing, err := missingDatabases(); err != nil || !reflect.DeepEqual(missing, map[string]string{"gone": path("gone.sqlite3")}) {
		t.Errorf("missing %v, %v", missing, err)
	}
	for text, want := range map[string]string{
		"": "restore_databases_invalid", "gone,gone": "restore_databases_invalid", "mail": "restore_databases_invalid", "torn": "workspace_diverged",
	} {
		t.Setenv("RESTORE_DATABASES", text)
		if _, err := missingDatabases(); codeOf(err) != want {
			t.Errorf("%q: %v", text, err)
		}
	}
	for _, text := range []string{"", "a=relative.sqlite3", "a=/x/../y", "a=/x,a=/y", "A=/x", "a=/x y", "a"} {
		if _, err := readDatabases(text); codeOf(err) != "databases_invalid" {
			t.Errorf("%q: %v", text, err)
		}
	}
}

func TestTheStorageKeyIsTheOneStorageDerives(t *testing.T) {
	// The same synthetic input through storage/deploy/deploy-vars.mjs vpsBackupKey.
	key, err := gojobkit.StorageKey(strings.Repeat("0f", 32), storageInfo)
	if err != nil || key != "sto_2sqMF9Gj6Dwwk2_2NmsydMjRHn42_zEqPtXwd23wqrw" {
		t.Errorf("%s, %v", key, err)
	}
}
