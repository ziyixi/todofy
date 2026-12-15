package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// maxBinaryBytes bounds a connector binary, downloaded or hashed.
const maxBinaryBytes = 200 << 20

// openNoFollow opens name inside dir without following a symlink at either and without blocking on a FIFO: the
// directory itself is opened first (O_DIRECTORY, O_NOFOLLOW), the file through it (openat).
func openNoFollow(dir, name string) (*os.File, error) {
	dirFD, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(dirFD)
	fd, err := unix.Openat(dirFD, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), filepath.Join(dir, name)), nil
}

// lockHost takes the shared host lock for the rest of the run: root's regular file (owned by uid), opened read-only
// through openNoFollow (no symlink, no blocking on a FIFO, close-on-exec, so no child the run starts holds it) and
// flock'd exclusively without waiting. Another holder answers errHostBusy; anything else errHostLock. Closing the file
// releases the lock.
func lockHost(path string, uid int) (*os.File, error) {
	file, err := openNoFollow(filepath.Dir(path), filepath.Base(path))
	if err != nil {
		return nil, errHostLock
	}
	if stat, ok := regular(file); !ok || int(stat.Uid) != uid {
		file.Close()
		return nil, errHostLock
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		file.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, errHostBusy
		}
		return nil, errHostLock
	}
	return file, nil
}

// converging is whether converge's working directory is there (a run in progress, or one cut off that awaits its
// --rollback): anything but its plain absence counts.
func converging(path string) bool {
	var stat unix.Stat_t
	return !errors.Is(unix.Lstat(path, &stat), unix.ENOENT)
}

// regular reports a regular file's size from fstat on the open descriptor, so the file checked is the file read.
func regular(file *os.File) (unix.Stat_t, bool) {
	var stat unix.Stat_t
	if unix.Fstat(int(file.Fd()), &stat) != nil {
		return stat, false
	}
	return stat, uint32(stat.Mode)&unix.S_IFMT == unix.S_IFREG
}

// ReadRequestFile reads the daemon's request: a regular file (never a FIFO, device or symlink) with one link, owned
// by uid, of 1 to limit bytes, read through the descriptor fstat checked and never past limit.
func ReadRequestFile(dir, name string, uid int, limit int64) ([]byte, error) {
	file, err := openNoFollow(dir, name)
	if errors.Is(err, unix.ENOENT) {
		return nil, errRequestMissing
	}
	if err != nil {
		return nil, errRequestUnsafe
	}
	defer file.Close()
	stat, ok := regular(file)
	if !ok || uint64(stat.Nlink) != 1 || int(stat.Uid) != uid {
		return nil, errRequestUnsafe
	}
	if stat.Size <= 0 || stat.Size > limit {
		return nil, errRequestLarge
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, errRequestUnsafe
	}
	if int64(len(raw)) > limit {
		return nil, errRequestLarge
	}
	return raw, nil
}

// readSmall reads one of root's own small files (the active-slot marker, the state files): regular, not a symlink, at
// most limit bytes. A missing file answers os.ErrNotExist.
func readSmall(path string, limit int64) ([]byte, error) {
	file, err := openNoFollow(filepath.Dir(path), filepath.Base(path))
	if errors.Is(err, unix.ENOENT) {
		return nil, os.ErrNotExist
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if stat, ok := regular(file); !ok || stat.Size > limit {
		return nil, errors.New("not a small regular file")
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err == nil && int64(len(raw)) > limit {
		err = errors.New("file too large")
	}
	return raw, err
}

// FileSHA256 hashes a binary; "" when it is absent, not a regular file or larger than a connector may be.
func FileSHA256(path string) string {
	file, err := openNoFollow(filepath.Dir(path), filepath.Base(path))
	if err != nil {
		return ""
	}
	defer file.Close()
	if _, ok := regular(file); !ok {
		return ""
	}
	digest := sha256.New()
	size, err := io.Copy(digest, io.LimitReader(file, maxBinaryBytes+1))
	if err != nil || size == 0 || size > maxBinaryBytes {
		return ""
	}
	return hex.EncodeToString(digest.Sum(nil))
}

// WriteAtomic replaces path with data: a temporary file beside it, synced, renamed over it, and the directory synced.
func WriteAtomic(path string, data []byte, mode os.FileMode) error {
	return writeFrom(path, mode, func(out io.Writer) error {
		_, err := out.Write(data)
		return err
	})
}

// CopyAtomic replaces path with source's bytes the same way.
func CopyAtomic(source, path string, mode os.FileMode) error {
	in, err := openNoFollow(filepath.Dir(source), filepath.Base(source))
	if err != nil {
		return err
	}
	defer in.Close()
	return writeFrom(path, mode, func(out io.Writer) error {
		_, err := io.Copy(out, io.LimitReader(in, maxBinaryBytes))
		return err
	})
}

func writeFrom(path string, mode os.FileMode, fill func(io.Writer) error) error {
	dir := filepath.Dir(path)
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return errors.New("directory missing or a symlink")
	}
	temporary, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	err = temporary.Chmod(mode)
	if err == nil {
		err = fill(temporary)
	}
	if err == nil {
		err = temporary.Sync()
	}
	if closed := temporary.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = os.Rename(name, path)
	}
	if err == nil {
		err = syncDir(dir)
	}
	return err
}

func syncDir(dir string) error {
	handle, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer handle.Close()
	return handle.Sync()
}

// exists reports whether path is there, without following a final symlink.
func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}
