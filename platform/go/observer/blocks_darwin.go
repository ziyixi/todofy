package observer

import "syscall"

// Darwin counts blocks in Bsize units. Iosize is the preferred I/O size.
func blockBytes(stats *syscall.Statfs_t) uint64 {
	return uint64(stats.Bsize)
}
