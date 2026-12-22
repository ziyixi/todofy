package engine

import (
	"database/sql"
)

// SnapshotBlobs lists the blobs that a SnapshotTo copy refers to. They, and not the blobs live by now, are what a backup
// of that copy needs, however long ago it was taken.
func SnapshotBlobs(snapshotDB string) ([]string, error) {
	db, err := sql.Open("sqlite", "file:"+snapshotDB+"?mode=ro")
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	rows, err := db.Query("SELECT DISTINCT blob_sha256 FROM kv_entries WHERE blob_sha256 IS NOT NULL ORDER BY blob_sha256")
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var sha string
		if err := rows.Scan(&sha); err != nil {
			return nil, err
		}
		out = append(out, sha)
	}
	return out, rows.Err()
}
