package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// Reading the daemon's files safely, root's own files, the host lock and atomic writes (contract "Requests" and
// "Run" step 1; fixtures/request-file-cases.json). The patterns are connector-upgrade's (files.go).

// daemonOpenFlags open a daemon-written file without following links or blocking on a FIFO; O_NOCTTY keeps a
// terminal device from becoming the agent's controlling terminal before fstat refuses it.
const daemonOpenFlags = unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_NONBLOCK | unix.O_CLOEXEC | unix.O_NOCTTY

// dirOpenFlags open a directory itself, never a link to one.
const dirOpenFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC

// Request file names in request/.
const (
	RequestFile = "request.json"
	BundleFile  = "bundle.tar"
	EchoFile    = "echo.json"
)

// requestDirMode is request/'s only permitted mode: the daemon's alone.
const requestDirMode = 0o700

// The details of the file answers: fixed names, never a path or content.
const (
	requestDetailDir      = "request_dir"
	requestDetailType     = "file_type"
	requestDetailLinks    = "file_links"
	requestDetailOwner    = "file_owner"
	requestDetailRead     = "file_read"
	requestDetailEmpty    = "empty"
	requestDetailJSON     = "json"
	requestDetailKeys     = "keys"
	requestDetailProtocol = "protocol"
	requestDetailID       = "request_id"
	requestDetailIntent   = "intent"
	requestDetailToken    = "token"
	requestDetailNonce    = "nonce"
	lockDetailOpen        = "lock_open"
	lockDetailFile        = "lock_file"
	lockDetailFlock       = "lock_flock"
	rootDetailFile        = "root_file"
	rootDetailWrite       = "write"
)

// openDaemonFile opens name in dir (an O_DIRECTORY|O_NOFOLLOW descriptor of request/) with daemonOpenFlags and
// checks with fstat on that descriptor: a regular file, one link, owned by ids.Daemon, at most limit bytes. Missing
// is REQUEST_MISSING; a symlink, FIFO, device, directory, hard link or another owner REQUEST_UNSAFE; over limit
// REQUEST_TOO_LARGE. It returns the open file and its size.
func openDaemonFile(dir *os.File, name string, ids IDs, limit int64) (*os.File, int64, error) {
	fd, err := unix.Openat(int(dir.Fd()), name, daemonOpenFlags, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, 0, refuse(CodeRequestMissing, "")
	}
	if err != nil {
		return nil, 0, refuse(CodeRequestUnsafe, requestDetailType)
	}
	file := os.NewFile(uintptr(fd), name)
	var stat unix.Stat_t
	detail := ""
	switch {
	case unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG:
		detail = requestDetailType
	case uint64(stat.Nlink) != 1:
		detail = requestDetailLinks
	case int(stat.Uid) != ids.Daemon:
		detail = requestDetailOwner
	case stat.Size > limit:
		file.Close()
		return nil, 0, refuse(CodeRequestTooLarge, "")
	}
	if detail != "" {
		file.Close()
		return nil, 0, refuse(CodeRequestUnsafe, detail)
	}
	return file, stat.Size, nil
}

// openRequestDir opens request/ itself without following a link: root's directory check (owner ids.Daemon, 0700).
// Missing is REQUEST_MISSING; anything else wrong REQUEST_UNSAFE.
func openRequestDir(paths Paths, ids IDs) (*os.File, error) {
	fd, err := unix.Open(paths.RequestDir, dirOpenFlags, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, refuse(CodeRequestMissing, requestDetailDir)
	}
	if err != nil {
		return nil, refuse(CodeRequestUnsafe, requestDetailDir)
	}
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFDIR || int(stat.Uid) != ids.Daemon ||
		stat.Mode&0o7777 != requestDirMode {
		unix.Close(fd)
		return nil, refuse(CodeRequestUnsafe, requestDetailDir)
	}
	return os.NewFile(uintptr(fd), paths.RequestDir), nil
}

// readDaemonFile reads one daemon file in dir under openDaemonFile's rules, never past limit; an empty file is
// REQUEST_INVALID.
func readDaemonFile(dir *os.File, name string, ids IDs, limit int64) ([]byte, error) {
	file, size, err := openDaemonFile(dir, name, ids, limit)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if size == 0 {
		return nil, refuse(CodeRequestInvalid, requestDetailEmpty)
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	switch {
	case err != nil:
		return nil, refuse(CodeRequestUnsafe, requestDetailRead)
	case int64(len(raw)) > limit:
		return nil, refuse(CodeRequestTooLarge, "")
	case len(raw) == 0:
		return nil, refuse(CodeRequestInvalid, requestDetailEmpty)
	}
	return raw, nil
}

// readRequestFile opens request/ and reads name from it.
func readRequestFile(paths Paths, ids IDs, name string, limit int64) ([]byte, error) {
	dir, err := openRequestDir(paths, ids)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	return readDaemonFile(dir, name, ids, limit)
}

// decodeStrings decodes raw as one JSON object whose members are exactly keys (compared byte for byte, not as Go's
// decoder folds case), each a JSON string. Anything else is REQUEST_INVALID.
func decodeStrings(raw []byte, keys ...string) (map[string]string, error) {
	var members map[string]json.RawMessage
	if err := decodeOne(raw, &members, false); err != nil || members == nil {
		return nil, refuse(CodeRequestInvalid, requestDetailJSON)
	}
	if len(members) != len(keys) {
		return nil, refuse(CodeRequestInvalid, requestDetailKeys)
	}
	values := make(map[string]string, len(keys))
	for _, key := range keys {
		member, ok := members[key]
		if !ok || len(member) == 0 || member[0] != '"' {
			return nil, refuse(CodeRequestInvalid, requestDetailKeys)
		}
		var value string
		if err := json.Unmarshal(member, &value); err != nil {
			return nil, refuse(CodeRequestInvalid, requestDetailJSON)
		}
		values[key] = value
	}
	return values, nil
}

// decodeRequest is request.json's decoder: its four keys and each value's form.
func decodeRequest(raw []byte) (Request, error) {
	values, err := decodeStrings(raw, "intent", "protocol", "request_id", "token")
	if err != nil {
		return Request{}, err
	}
	request := Request{
		Intent:    values["intent"],
		Protocol:  values["protocol"],
		RequestID: values["request_id"],
		Token:     values["token"],
	}
	detail := ""
	switch {
	case request.Protocol != Protocol:
		detail = requestDetailProtocol
	case !requestIDPattern.MatchString(request.RequestID):
		detail = requestDetailID
	case request.Intent == "" || len(request.Intent) > MaxIntentBytes:
		detail = requestDetailIntent
	case len(request.Token) > MaxTokenBytes || !tokenPattern.MatchString(request.Token):
		detail = requestDetailToken
	}
	if detail != "" {
		return Request{}, refuse(CodeRequestInvalid, detail)
	}
	return request, nil
}

// ReadRequest reads request.json (at most MaxRequestBytes, never past it) and decodes it: exactly the four keys,
// protocol, request_id a v4 UUID, intent a string of at most MaxIntentBytes, token at most MaxTokenBytes of
// tokenPattern. Empty or malformed is REQUEST_INVALID. It returns the request and the intent's bytes.
func ReadRequest(paths Paths, ids IDs) (Request, []byte, error) {
	raw, err := readRequestFile(paths, ids, RequestFile, MaxRequestBytes)
	if err != nil {
		return Request{}, nil, err
	}
	request, err := decodeRequest(raw)
	if err != nil {
		return Request{}, nil, err
	}
	return request, []byte(request.Intent), nil
}

// decodeEcho is echo.json's decoder: its three keys and each value's form.
func decodeEcho(raw []byte) (Echo, error) {
	values, err := decodeStrings(raw, "nonce", "protocol", "request_id")
	if err != nil {
		return Echo{}, err
	}
	echo := Echo{Nonce: values["nonce"], Protocol: values["protocol"], RequestID: values["request_id"]}
	detail := ""
	switch {
	case echo.Protocol != Protocol:
		detail = requestDetailProtocol
	case !requestIDPattern.MatchString(echo.RequestID):
		detail = requestDetailID
	case !noncePattern.MatchString(echo.Nonce):
		detail = requestDetailNonce
	}
	if detail != "" {
		return Echo{}, refuse(CodeRequestInvalid, detail)
	}
	return echo, nil
}

// ReadEcho reads echo.json (at most MaxEchoBytes) and decodes it: exactly nonce, protocol and request_id. A missing
// echo is REQUEST_MISSING, which the echo wait treats as "not yet".
func ReadEcho(paths Paths, ids IDs) (Echo, error) {
	raw, err := readRequestFile(paths, ids, EchoFile, MaxEchoBytes)
	if err != nil {
		return Echo{}, err
	}
	return decodeEcho(raw)
}

// OpenBundle opens bundle.tar under the same rules with limit bundle_bytes: missing or shorter than want is
// BUNDLE_INCOMPLETE; longer is BUNDLE_INVALID (bundle_size); the other refusals are REQUEST_UNSAFE. The open file is
// still the daemon's: StageBundle copies it into root's stage before anything reads it as a tar.
func OpenBundle(paths Paths, ids IDs, want int64) (*os.File, error) {
	if want <= 0 || want > MaxBundleBytes {
		return nil, refuse(CodeBundleInvalid, DetailBundleSize)
	}
	dir, err := openRequestDir(paths, ids)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	return openBundleIn(dir, ids, want)
}

// openBundleIn is OpenBundle in an open request/: openDaemonFile's answers, mapped to the bundle's.
func openBundleIn(dir *os.File, ids IDs, want int64) (*os.File, error) {
	file, size, err := openDaemonFile(dir, BundleFile, ids, want)
	if err != nil {
		switch code, _ := codeOf(err); code {
		case CodeRequestMissing:
			return nil, refuse(CodeBundleIncomplete, DetailBundleSize)
		case CodeRequestTooLarge:
			return nil, refuse(CodeBundleInvalid, DetailBundleSize)
		}
		return nil, err
	}
	if size < want {
		file.Close()
		return nil, refuse(CodeBundleIncomplete, DetailBundleSize)
	}
	return file, nil
}

// LockHost opens the host lock read-only without following links, requires root's regular file (else
// HOST_LOCK_INVALID) and takes flock(LOCK_EX|LOCK_NB) (held: HOST_BUSY). Closing the file releases it. O_NONBLOCK
// keeps a FIFO planted there from blocking the open; fstat then refuses it.
func LockHost(path string, ids IDs) (*os.File, error) {
	fd, err := unix.Open(path, daemonOpenFlags, 0)
	if err != nil {
		return nil, refuse(CodeHostLockInvalid, lockDetailOpen)
	}
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG || int(stat.Uid) != ids.Root {
		unix.Close(fd)
		return nil, refuse(CodeHostLockInvalid, lockDetailFile)
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		unix.Close(fd)
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, refuse(CodeHostBusy, "")
		}
		return nil, refuse(CodeHostLockInvalid, lockDetailFlock)
	}
	return os.NewFile(uintptr(fd), path), nil
}

// readRootFile reads one of root's own files: regular, owned by ids.Root, not writable by group or others, at most
// limit bytes. Missing is os.ErrNotExist; anything else wrong is HOST_STATE_INVALID.
func readRootFile(path string, ids IDs, limit int64) ([]byte, error) {
	fd, err := unix.Open(path, daemonOpenFlags, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, refuse(CodeHostStateInvalid, rootDetailFile)
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG || int(stat.Uid) != ids.Root ||
		stat.Mode&0o022 != 0 || stat.Size > limit {
		return nil, refuse(CodeHostStateInvalid, rootDetailFile)
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(raw)) > limit {
		return nil, refuse(CodeHostStateInvalid, rootDetailFile)
	}
	return raw, nil
}

// WriteAtomic writes data to path through a temporary file in the same directory: chown to uid:gid, chmod mode,
// fsync, rename, then fsync the directory. A uid or gid of -1 keeps the one the file was created with (for root's
// own files, whose group the mode grants nothing). Any failure is HOST_STATE_INVALID and leaves no temporary file.
func WriteAtomic(path string, data []byte, mode os.FileMode, uid, gid int) error {
	dir := filepath.Dir(path)
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return refuse(CodeHostStateInvalid, rootDetailWrite)
	}
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return refuse(CodeHostStateInvalid, rootDetailWrite)
	}
	name := temporary.Name()
	err = fillTemporary(temporary, data, mode, uid, gid)
	if closed := temporary.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err == nil {
		err = fsyncPath(dir)
	}
	if err != nil {
		os.Remove(name)
		return refuse(CodeHostStateInvalid, rootDetailWrite)
	}
	return nil
}

// fillTemporary sets the owner and mode of a new temporary file, writes data and syncs it. chown comes first: it may
// clear mode bits. A file that already has the owner is not chowned.
func fillTemporary(file *os.File, data []byte, mode os.FileMode, uid, gid int) error {
	var stat unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &stat); err != nil {
		return err
	}
	if (uid != -1 && int(stat.Uid) != uid) || (gid != -1 && int(stat.Gid) != gid) {
		if err := file.Chown(uid, gid); err != nil {
			return err
		}
	}
	if err := file.Chmod(mode); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	return file.Sync()
}

// fsyncPath flushes a directory's entries (a rename or a new file in it) or a file's data through a read-only
// descriptor.
func fsyncPath(dir string) error {
	handle, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer handle.Close()
	return handle.Sync()
}

// FileSHA256 is the lowercase hex SHA-256 of a regular file that is not a link; missing is os.ErrNotExist, anything
// else that is not a regular file HOST_STATE_INVALID.
func FileSHA256(path string) (string, error) {
	fd, err := unix.Open(path, daemonOpenFlags, 0)
	if errors.Is(err, unix.ENOENT) {
		return "", os.ErrNotExist
	}
	if err != nil {
		return "", refuse(CodeHostStateInvalid, requestDetailType)
	}
	file := os.NewFile(uintptr(fd), path)
	defer file.Close()
	var stat unix.Stat_t
	if unix.Fstat(fd, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFREG {
		return "", refuse(CodeHostStateInvalid, requestDetailType)
	}
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", refuse(CodeHostStateInvalid, requestDetailRead)
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
