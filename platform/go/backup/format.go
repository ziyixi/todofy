// Package backup copies the VPS's SQLite databases into Storage once a day, table by table in the format every
// application's backup has, and rebuilds them from there on a new disk (storage/docs/vps-backup.md). Nothing here logs
// or returns row content: only names, counts, digests and fixed codes.
package backup

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

// A backup is
//
//	backups/<time of the job>/<database>/<table>/<n>.ndjson.gz   a row per line: its rowid (a rowid table), its columns
//	backups/<time of the job>/manifest.json                      written last: a prefix without it is incomplete
//
// A value is null, a number (a real one always has a point or an exponent), a string, {"blob": base64} or
// {"real": "Infinity"}.
const (
	format       = "vps-backup-v1"
	manifestName = "manifest.json"
	// A part closes once its uncompressed rows reach partRawBytes; Storage takes at most maxPartBytes an object.
	partRawBytes = 8 << 20
	maxPartBytes = 32 << 20
)

var (
	namePattern     = regexp.MustCompile(`\A[A-Za-z_][A-Za-z0-9_]{0,63}\z`)
	databasePattern = regexp.MustCompile(`\A[a-z][a-z0-9-]{0,31}\z`)
)

func init() {
	if err := gojobkit.DeclareCodes(map[string]string{
		"column_name_invalid":       "a column name is not a plain identifier",
		"count_mismatch":            "a restored table's row count differs from the manifest",
		"database_missing":          "a named database is not on disk, or not in the backup",
		"databases_invalid":         "BACKUP_DATABASES is not name=/absolute/path pairs",
		"format_unsupported":        "the backup's manifest is another format",
		"integrity_failed":          "a restored database fails PRAGMA integrity_check",
		"manifest_invalid":          "the backup's manifest is not the documented shape",
		"part_mismatch":             "a part's size or SHA-256 differs from the manifest",
		"part_missing":              "a part the manifest lists is not there",
		"part_too_large":            "a compressed part is over Storage's 32 MiB object bound",
		"restore_databases_invalid": "RESTORE_DATABASES names a database BACKUP_DATABASES does not",
		"row_invalid":               "a backed-up row is not the documented shape",
		"rows_mismatch":             "a part holds another number of rows than the manifest",
		"snapshot_failed":           "SQLite's online backup of a live database failed",
		"table_name_invalid":        "a table name is not a plain identifier",
		"target_exists":             "a restore target database is already there",
		"text_invalid":              "a text is not UTF-8, which a part cannot hold",
		"virtual_table_unsupported": "a virtual table cannot be backed up row by row",
		"workspace_diverged":        "a WAL or journal is there without its database",
	}); err != nil {
		panic(err)
	}
}

type manifest struct {
	Format    string          `json:"format"`
	StartedAt string          `json:"started_at"`
	CreatedAt string          `json:"created_at"`
	Databases []databaseEntry `json:"databases"`
	Tables    []tableEntry    `json:"tables"`
}

type databaseEntry struct {
	Name        string           `json:"name"`
	UserVersion int64            `json:"user_version"`
	Schema      []schemaEntry    `json:"schema"`
	Sequences   map[string]int64 `json:"sequences"`
}

// schemaEntry is a CREATE statement, in the order of sqlite_master.
type schemaEntry struct {
	Type  string `json:"type"`
	Name  string `json:"name"`
	Table string `json:"table"`
	SQL   string `json:"sql"`
}

type tableEntry struct {
	Name     string   `json:"name"`
	Database string   `json:"database"`
	Table    string   `json:"table"`
	SQL      string   `json:"sql"`
	Columns  []string `json:"columns"`
	RowID    bool     `json:"rowid"`
	Rows     int64    `json:"rows"`
	Bytes    int64    `json:"bytes"`
	Parts    []part   `json:"parts"`
}

type part struct {
	Key    string `json:"key"`
	Rows   int    `json:"rows"`
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// appendRow adds one row's line.
func appendRow(line []byte, row []any) ([]byte, error) {
	line = append(line, '[')
	for i, value := range row {
		if i > 0 {
			line = append(line, ',')
		}
		var err error
		if line, err = appendValue(line, value); err != nil {
			return nil, err
		}
	}
	return append(line, ']', '\n'), nil
}

func appendValue(line []byte, value any) ([]byte, error) {
	switch value := value.(type) {
	case nil:
		return append(line, "null"...), nil
	case int64:
		return strconv.AppendInt(line, value, 10), nil
	case float64:
		return appendReal(line, value), nil
	case []byte:
		line = append(line, `{"blob":"`...)
		line = base64.StdEncoding.AppendEncode(line, value)
		return append(line, `"}`...), nil
	case string:
		if !utf8.ValidString(value) {
			return nil, gojobkit.NewJobError("text_invalid")
		}
		var text bytes.Buffer
		encoder := json.NewEncoder(&text)
		encoder.SetEscapeHTML(false)
		err := encoder.Encode(value)
		return append(line, bytes.TrimSuffix(text.Bytes(), []byte("\n"))...), err
	default:
		return nil, gojobkit.NewJobError("row_invalid")
	}
}

// appendReal keeps a real number apart from an integer: SQLite stores 1 and 1.0 differently where a column has no type.
func appendReal(line []byte, value float64) []byte {
	switch {
	case math.IsInf(value, 1):
		return append(line, `{"real":"Infinity"}`...)
	case math.IsInf(value, -1):
		return append(line, `{"real":"-Infinity"}`...)
	case math.IsNaN(value):
		return append(line, `{"real":"NaN"}`...)
	}
	text := strconv.FormatFloat(value, 'g', -1, 64)
	if !strings.ContainsAny(text, ".e") {
		text += ".0"
	}
	return append(line, text...)
}

// readRow is the values of one line, as SQLite takes them.
func readRow(line []byte, width int) ([]any, error) {
	var row []any
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.UseNumber()
	if decoder.Decode(&row) != nil || decoder.More() || len(row) != width {
		return nil, gojobkit.NewJobError("row_invalid")
	}
	for i, value := range row {
		var ok bool
		if row[i], ok = readValue(value); !ok {
			return nil, gojobkit.NewJobError("row_invalid")
		}
	}
	return row, nil
}

func readValue(value any) (any, bool) {
	switch value := value.(type) {
	case nil, string:
		return value, true
	case json.Number:
		if strings.ContainsAny(value.String(), ".eE") {
			real, err := value.Float64()
			return real, err == nil
		}
		whole, err := value.Int64()
		return whole, err == nil
	case map[string]any:
		blob, isBlob := value["blob"].(string)
		real, isReal := value["real"].(string)
		switch {
		case len(value) != 1:
		case isBlob:
			raw, err := base64.StdEncoding.Strict().DecodeString(blob)
			return raw, err == nil
		case isReal:
			number, ok := map[string]float64{"Infinity": math.Inf(1), "-Infinity": math.Inf(-1), "NaN": math.NaN()}[real]
			return number, ok
		}
	}
	return nil, false
}
