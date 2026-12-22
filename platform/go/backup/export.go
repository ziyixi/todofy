package backup

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"modernc.org/sqlite"
)

// snapshotPages is how many pages the online backup copies in one step: the writer waits at most for one step.
const snapshotPages = 256

var withoutRowID = regexp.MustCompile(`(?i)\bWITHOUT\s+ROWID\b`)

func openDatabase(path string, settings url.Values) (*sql.DB, error) {
	return sql.Open("sqlite", (&url.URL{Scheme: "file", Path: path, RawQuery: settings.Encode()}).String())
}

func openReadOnly(path string) (*sql.DB, error) {
	return openDatabase(path, url.Values{"mode": {"ro"}, "_pragma": {"busy_timeout(30000)"}})
}

// snapshot is a consistent copy of a live database, its WAL included, through SQLite's online backup.
func snapshot(ctx context.Context, source, target string) error {
	if info, err := os.Stat(source); err != nil || !info.Mode().IsRegular() {
		return gojobkit.NewJobError("database_missing")
	}
	if err := os.RemoveAll(target); err != nil {
		return err
	}
	live, err := openReadOnly(source)
	if err != nil {
		return err
	}
	defer func() { _ = live.Close() }()
	connection, err := live.Conn(ctx)
	if err != nil {
		return failed(ctx, err)
	}
	defer func() { _ = connection.Close() }()
	return failed(ctx, connection.Raw(func(driver any) error {
		copier, ok := driver.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return errors.New("the SQLite driver has no online backup")
		}
		copied, err := copier.NewBackup(target)
		if err != nil {
			return err
		}
		more := true
		for more && err == nil {
			if more, err = copied.Step(snapshotPages); err == nil {
				err = ctx.Err()
			}
		}
		return errors.Join(err, copied.Finish())
	}))
}

func failed(ctx context.Context, err error) error {
	if err == nil || ctx.Err() != nil {
		return ctx.Err()
	}
	return gojobkit.NewJobError("snapshot_failed")
}

// describe is a snapshot's schema and counters: everything but its rows.
func describe(ctx context.Context, database *sql.DB, name string) (*databaseEntry, error) {
	entry := &databaseEntry{Name: name, Schema: []schemaEntry{}, Sequences: map[string]int64{}}
	rows, err := database.QueryContext(ctx, "SELECT type, name, tbl_name, sql FROM sqlite_master"+
		" WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var item schemaEntry
		if err := rows.Scan(&item.Type, &item.Name, &item.Table, &item.SQL); err != nil {
			return nil, err
		}
		entry.Schema = append(entry.Schema, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := database.QueryRowContext(ctx, "PRAGMA user_version").Scan(&entry.UserVersion); err != nil {
		return nil, err
	}
	return entry, readSequences(ctx, database, entry.Sequences)
}

func readSequences(ctx context.Context, database *sql.DB, sequences map[string]int64) error {
	var kept int
	err := database.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master WHERE name = 'sqlite_sequence'").Scan(&kept)
	if err != nil || kept == 0 {
		return err
	}
	rows, err := database.QueryContext(ctx, "SELECT name, seq FROM sqlite_sequence")
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var (
			table string
			value int64
		)
		if err := rows.Scan(&table, &value); err != nil {
			return err
		}
		sequences[table] = value
	}
	return rows.Err()
}

// tables are the schema's tables; a schema that rows alone cannot rebuild is refused.
func (d *databaseEntry) tables() ([]schemaEntry, error) {
	var tables []schemaEntry
	for _, item := range d.Schema {
		switch {
		case item.Type != "table":
			continue
		case strings.HasPrefix(strings.ToUpper(item.SQL), "CREATE VIRTUAL TABLE"):
			// Its shadow tables would come back beside what the virtual table makes itself.
			return nil, gojobkit.NewJobError("virtual_table_unsupported")
		case !namePattern.MatchString(item.Name):
			return nil, gojobkit.NewJobError("table_name_invalid")
		}
		tables = append(tables, item)
	}
	return tables, nil
}

func columnsOf(ctx context.Context, database *sql.DB, table string) ([]string, error) {
	rows, err := database.QueryContext(ctx, "SELECT name FROM pragma_table_info(?) ORDER BY cid", table)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var columns []string
	for rows.Next() {
		var column string
		if err := rows.Scan(&column); err != nil {
			return nil, err
		}
		if !namePattern.MatchString(column) || strings.EqualFold(column, rowID) {
			return nil, gojobkit.NewJobError("column_name_invalid")
		}
		columns = append(columns, column)
	}
	return columns, rows.Err()
}

const rowID = "rowid"

// exporter writes one snapshot's tables as parts under prefix; the same snapshot gives the same parts again.
type exporter struct {
	database     *sql.DB
	name, prefix string
	put          func(key string, data []byte) error
}

func (e *exporter) table(ctx context.Context, table schemaEntry) (*tableEntry, error) {
	columns, err := columnsOf(ctx, e.database, table.Name)
	if err != nil {
		return nil, err
	}
	entry := &tableEntry{
		Name:     e.name + "/" + table.Name,
		Database: e.name,
		Table:    table.Name,
		SQL:      table.SQL,
		Columns:  columns,
		RowID:    !withoutRowID.MatchString(table.SQL),
		Parts:    []part{},
	}
	// A bare column of a type like DATETIME comes back as a time.Time; the plus sign takes the type away and leaves the
	// value as it is stored.
	selected, order := `+"`+strings.Join(columns, `",+"`)+`"`, ""
	if entry.RowID {
		entry.Columns = append([]string{rowID}, columns...)
		selected, order = rowID+","+selected, " ORDER BY "+rowID
	}
	rows, err := e.database.QueryContext(ctx, fmt.Sprintf(`SELECT %s FROM "%s"%s`, selected, table.Name, order))
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	parts := partWriter{prefix: e.prefix + entry.Name + "/", put: e.put}
	row, cells := make([]any, len(entry.Columns)), make([]any, len(entry.Columns))
	for i := range row {
		cells[i] = &row[i]
	}
	for rows.Next() {
		if err := rows.Scan(cells...); err != nil {
			return nil, err
		}
		if err := parts.add(row); err != nil {
			return nil, err
		}
	}
	if err := errors.Join(rows.Err(), parts.close()); err != nil {
		return nil, err
	}
	for _, written := range parts.written {
		entry.Rows += int64(written.Rows)
		entry.Bytes += int64(written.Bytes)
		entry.Parts = append(entry.Parts, written)
	}
	return entry, nil
}

type partWriter struct {
	prefix  string
	put     func(key string, data []byte) error
	lines   []byte
	rows    int
	written []part
}

func (w *partWriter) add(row []any) (err error) {
	if w.lines, err = appendRow(w.lines, row); err != nil {
		return err
	}
	w.rows++
	if len(w.lines) < partRawBytes {
		return nil
	}
	return w.close()
}

func (w *partWriter) close() error {
	if w.rows == 0 {
		return nil
	}
	// Below level 7, Go's gzip leaves the base64 of bytes that do not compress a third longer than they are; 8 packs like
	// the usual 6 of other programs, in the same time. No time is set, so that the same rows are the same object.
	const level = 8
	var packed bytes.Buffer
	writer, err := gzip.NewWriterLevel(&packed, level)
	if err != nil {
		return err
	}
	_, err = writer.Write(w.lines)
	if err := errors.Join(err, writer.Close()); err != nil {
		return err
	}
	if packed.Len() > maxPartBytes {
		return gojobkit.NewJobError("part_too_large")
	}
	digest := sha256.Sum256(packed.Bytes())
	closed := part{
		Key:    fmt.Sprintf("%s%05d.ndjson.gz", w.prefix, len(w.written)+1),
		Rows:   w.rows,
		Bytes:  packed.Len(),
		SHA256: hex.EncodeToString(digest[:]),
	}
	w.written = append(w.written, closed)
	w.lines, w.rows = w.lines[:0], 0
	return w.put(closed.Key, packed.Bytes())
}
