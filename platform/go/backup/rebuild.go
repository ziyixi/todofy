package backup

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

func readManifest(raw []byte) (*manifest, error) {
	read := new(manifest)
	if json.Unmarshal(raw, read) != nil {
		return nil, gojobkit.NewJobError("manifest_invalid")
	}
	if read.Format != format {
		return nil, gojobkit.NewJobError("format_unsupported")
	}
	return read, nil
}

// check compares a part with what the manifest says of it.
func (p part) check(data []byte) error {
	if digest := sha256.Sum256(data); len(data) != p.Bytes || hex.EncodeToString(digest[:]) != p.SHA256 {
		return gojobkit.NewJobError("part_mismatch")
	}
	return nil
}

func (p part) read(root string, width int) ([][]any, error) {
	data, err := os.ReadFile(filepath.Join(root, p.Key))
	if err != nil {
		return nil, gojobkit.NewJobError("part_missing")
	}
	if err := p.check(data); err != nil {
		return nil, err
	}
	packed, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(packed)
	if err != nil {
		return nil, err
	}
	lines := bytes.Split(bytes.TrimSuffix(raw, []byte("\n")), []byte("\n"))
	if len(lines) != p.Rows {
		return nil, gojobkit.NewJobError("rows_mismatch")
	}
	rows := make([][]any, len(lines))
	for i, line := range lines {
		if rows[i], err = readRow(line, width); err != nil {
			return nil, err
		}
	}
	return rows, nil
}

// Rebuild makes <target>/<database>.sqlite3 of every database of a backup, or only of the named ones, from a directory
// that holds the backup's objects under their keys. It checks every part and every table's count, never replaces a file,
// and answers the rows by table. A restored file takes the place of a live one only while its service is stopped.
func Rebuild(root, prefix, target string, names ...string) (map[string]int64, error) {
	raw, err := os.ReadFile(filepath.Join(root, prefix, manifestName))
	if err != nil {
		return nil, gojobkit.NewJobError("part_missing")
	}
	read, err := readManifest(raw)
	if err != nil {
		return nil, err
	}
	wanted := map[string]bool{}
	for _, name := range names {
		wanted[name] = true
	}
	restored := map[string]int64{}
	for _, entry := range read.Databases {
		if !databasePattern.MatchString(entry.Name) {
			return nil, gojobkit.NewJobError("manifest_invalid")
		}
		if len(names) > 0 && !wanted[entry.Name] {
			continue
		}
		if err := entry.rebuild(root, target, read.Tables, restored); err != nil {
			return nil, err
		}
	}
	return restored, nil
}

func (d *databaseEntry) rebuild(root, target string, tables []tableEntry, restored map[string]int64) error {
	path := filepath.Join(target, d.Name+".sqlite3")
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return gojobkit.NewJobError("target_exists")
	}
	database, err := openDatabase(path, url.Values{})
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()
	database.SetMaxOpenConns(1)
	if err := d.fill(database, root, tables, restored); err != nil {
		return err
	}
	var verdict string
	if err := database.QueryRow("PRAGMA integrity_check").Scan(&verdict); err != nil || verdict != "ok" {
		return gojobkit.NewJobError("integrity_failed")
	}
	return nil
}

// fill writes the tables with their rows first, then the indexes, triggers and views, which would otherwise act on them.
func (d *databaseEntry) fill(database *sql.DB, root string, tables []tableEntry, restored map[string]int64) error {
	tx, err := database.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := d.create(tx, true); err != nil {
		return err
	}
	for _, table := range tables {
		if table.Database != d.Name {
			continue
		}
		if err := table.fill(tx, root); err != nil {
			return err
		}
		restored[table.Name] = table.Rows
	}
	for table, value := range d.Sequences {
		_, cleared := tx.Exec("DELETE FROM sqlite_sequence WHERE name = ?", table)
		_, set := tx.Exec("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", table, value)
		if err := errors.Join(cleared, set); err != nil {
			return err
		}
	}
	if err := d.create(tx, false); err != nil {
		return err
	}
	if _, err := tx.Exec(fmt.Sprintf("PRAGMA user_version = %d", d.UserVersion)); err != nil {
		return err
	}
	return tx.Commit()
}

func (d *databaseEntry) create(tx *sql.Tx, tables bool) error {
	for _, item := range d.Schema {
		if (item.Type == "table") != tables {
			continue
		}
		if _, err := tx.Exec(item.SQL); err != nil {
			return err
		}
	}
	return nil
}

func (t *tableEntry) fill(tx *sql.Tx, root string) error {
	columns := make([]string, len(t.Columns))
	for i, column := range t.Columns {
		if columns[i] = column; column == rowID {
			continue
		}
		if columns[i] = `"` + column + `"`; !namePattern.MatchString(column) {
			return gojobkit.NewJobError("column_name_invalid")
		}
	}
	if !namePattern.MatchString(t.Table) {
		return gojobkit.NewJobError("table_name_invalid")
	}
	insert, err := tx.Prepare(fmt.Sprintf(`INSERT INTO "%s" (%s) VALUES (%s)`,
		t.Table, strings.Join(columns, ","), strings.TrimSuffix(strings.Repeat("?,", len(columns)), ",")))
	if err != nil {
		return err
	}
	defer func() { _ = insert.Close() }()
	for _, part := range t.Parts {
		rows, err := part.read(root, len(columns))
		if err != nil {
			return err
		}
		for _, row := range rows {
			if _, err := insert.Exec(row...); err != nil {
				return err
			}
		}
	}
	var count int64
	if err := tx.QueryRow(fmt.Sprintf(`SELECT count(*) FROM "%s"`, t.Table)).Scan(&count); err != nil {
		return err
	}
	if count != t.Rows {
		return gojobkit.NewJobError("count_mismatch")
	}
	return nil
}
