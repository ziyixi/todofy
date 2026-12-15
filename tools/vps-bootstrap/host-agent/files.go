package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// Reading the daemon's files safely, root's own files, the host lock and atomic writes (contract "Requests" and
// "Run" step 1; fixtures/request-file-cases.json). The patterns are connector-upgrade's (files.go).

// daemonOpenFlags open a daemon-written file without following links or blocking on a FIFO.
const daemonOpenFlags = unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC

// Request file names in request/.
const (
	RequestFile = "request.json"
	BundleFile  = "bundle.tar"
	EchoFile    = "echo.json"
)

// openDaemonFile opens name in dir (an O_DIRECTORY|O_NOFOLLOW descriptor of request/) with daemonOpenFlags and
// checks with fstat on that descriptor: a regular file, one link, owned by ids.Daemon, at most limit bytes. Missing
// is REQUEST_MISSING; a symlink, FIFO, device, directory, hard link or another owner REQUEST_UNSAFE; over limit
// REQUEST_TOO_LARGE. It returns the open file and its size.
func openDaemonFile(dir *os.File, name string, ids IDs, limit int64) (*os.File, int64, error) {
	// TODO(WP2): unix.Openat(int(dir.Fd()), name, daemonOpenFlags, 0); ELOOP/ENXIO/EISDIR → REQUEST_UNSAFE.
	return nil, 0, errNotImplemented
}

// openRequestDir opens request/ itself without following a link: root's directory check (owner ids.Daemon, 0700).
func openRequestDir(paths Paths, ids IDs) (*os.File, error) {
	// TODO(WP2)
	return nil, errNotImplemented
}

// ReadRequest reads request.json (at most MaxRequestBytes, never past it) and decodes it: exactly the four keys,
// protocol, request_id a v4 UUID, intent a string of at most MaxIntentBytes, token at most MaxTokenBytes of
// tokenPattern. Empty or malformed is REQUEST_INVALID. It returns the request and the intent's bytes.
func ReadRequest(paths Paths, ids IDs) (Request, []byte, error) {
	// TODO(WP2)
	return Request{}, nil, errNotImplemented
}

// ReadEcho reads echo.json (at most MaxEchoBytes) and decodes it: exactly nonce, protocol and request_id. A missing
// echo is REQUEST_MISSING, which the echo wait treats as "not yet".
func ReadEcho(paths Paths, ids IDs) (Echo, error) {
	// TODO(WP2)
	return Echo{}, errNotImplemented
}

// OpenBundle opens bundle.tar under the same rules with limit bundle_bytes+1: missing or shorter than want is
// BUNDLE_INCOMPLETE; longer is BUNDLE_INVALID; the other refusals are REQUEST_UNSAFE.
func OpenBundle(paths Paths, ids IDs, want int64) (*os.File, error) {
	// TODO(WP2)
	return nil, errNotImplemented
}

// LockHost opens the host lock read-only without following links, requires root's regular file (else
// HOST_LOCK_INVALID) and takes flock(LOCK_EX|LOCK_NB) (held: HOST_BUSY). Closing the file releases it.
func LockHost(path string, ids IDs) (*os.File, error) {
	// TODO(WP2)
	return nil, errNotImplemented
}

// readRootFile reads one of root's own files: regular, owned by ids.Root, not writable by group or others, at most
// limit bytes. Missing is os.ErrNotExist; anything else wrong is HOST_STATE_INVALID.
func readRootFile(path string, ids IDs, limit int64) ([]byte, error) {
	// TODO(WP2)
	return nil, errNotImplemented
}

// WriteAtomic writes data to path through a temporary file in the same directory: chown to uid:gid, chmod mode,
// fsync, rename, then fsync the directory.
func WriteAtomic(path string, data []byte, mode os.FileMode, uid, gid int) error {
	// TODO(WP2)
	return errNotImplemented
}

// FileSHA256 is the lowercase hex SHA-256 of a regular file that is not a link; missing is os.ErrNotExist.
func FileSHA256(path string) (string, error) {
	// TODO(WP2)
	return "", errNotImplemented
}
