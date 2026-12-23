package observer

import "syscall"

// Linux uses the fragment size, which may differ from the preferred block size.
func blockBytes(stats *syscall.Statfs_t) uint64 {
	return uint64(stats.Frsize)
}
