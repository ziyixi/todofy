package sqlitesmoke_test

import (
	"database/sql"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

func TestPureGoSQLiteFTS5AndBackup(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "smoke.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	stmts := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA busy_timeout = 5000;",
		"CREATE TABLE docs (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL);",
		"CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='id', tokenize='unicode61');",
		"INSERT INTO docs(id, title, body) VALUES (1, 'alpha signal', 'pure go sqlite fts5 check');",
		"INSERT INTO docs(id, title, body) VALUES (2, 'beta report', 'unrelated notes');",
		"INSERT INTO docs_fts(rowid, title, body) SELECT id, title, body FROM docs;",
	}
	for _, stmt := range stmts {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("exec %q: %v", stmt, err)
		}
	}

	var id int
	var title string
	row := db.QueryRow("SELECT rowid, title FROM docs_fts WHERE docs_fts MATCH 'fts5' ORDER BY bm25(docs_fts)")
	if err := row.Scan(&id, &title); err != nil {
		t.Fatalf("fts5 query: %v", err)
	}
	if id != 1 || title != "alpha signal" {
		t.Fatalf("unexpected fts5 hit: id=%d title=%q", id, title)
	}

	backupPath := filepath.Join(dir, "backup.db")
	if _, err := db.Exec("VACUUM INTO ?", backupPath); err != nil {
		t.Fatalf("vacuum into: %v", err)
	}
	backupDB, err := sql.Open("sqlite", backupPath)
	if err != nil {
		t.Fatalf("open backup: %v", err)
	}
	defer backupDB.Close()

	var count int
	if err := backupDB.QueryRow("SELECT COUNT(*) FROM docs_fts WHERE docs_fts MATCH 'sqlite'").Scan(&count); err != nil {
		t.Fatalf("query backup fts5: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected 1 backup fts5 hit, got %d", count)
	}
}
