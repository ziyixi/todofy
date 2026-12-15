"""One-time retained filesystem migration; no source deletion or content parsing."""

import contextlib
import fcntl
import json
import os
import shutil
import stat
import tempfile
from collections.abc import Collection, Iterator
from pathlib import Path

from runner import command

from config import BootstrapError, read_json, require

COMPLETION_MARKER = Path("/etc/rancher/k3s/personal-cloud-bootstrap.json")
# The shared host lock (contracts/connector-upgrade-v1, rule 8): root's empty 0644 file. The upgrade helper, the
# converge, the install and recovery each open it read-only and hold an exclusive flock for their whole run, so none of
# them changes the connector or K3s while another does.
HOST_LOCK = Path("/var/lib/personal-cloud/host.lock")
LOCK_UID = 0


def completion_marker() -> dict | None:
    """The root-owned record of a finished install, or None on a host never installed."""
    marker = real_path(COMPLETION_MARKER)
    if not marker.exists():
        return None
    require(
        marker.is_file() and marker.stat().st_uid == 0 and marker.stat().st_mode & 0o777 == 0o600,
        "BOOTSTRAP_COMPLETION_MARKER_INVALID",
    )
    value = read_json(marker, private=True)
    require(
        set(value) == {"schema_version", "bundle_sha256"} and value["schema_version"] == 1,
        "BOOTSTRAP_COMPLETION_MARKER_INVALID",
    )
    return value


def bootstrap_completed(bundle_sha256: str) -> bool:
    value = completion_marker()
    if value is None:
        return False
    require(
        value == {"schema_version": 1, "bundle_sha256": bundle_sha256},
        "BOOTSTRAP_ALREADY_INITIALIZED_DIFFERENT_BUNDLE",
    )
    return True


def complete_bootstrap(bundle_sha256: str) -> None:
    write_file(
        COMPLETION_MARKER,
        json.dumps({"schema_version": 1, "bundle_sha256": bundle_sha256}, sort_keys=True).encode(),
    )


def real_path(path: str | Path) -> Path:
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts, "HOST_PATH_INVALID")
    require(
        not any(parent.is_symlink() for parent in (path, *path.parents)),
        "HOST_SYMLINK_REFUSED",
    )
    return path


def write_file(
    path: str | Path, content: bytes, *, mode: int = 0o600, uid: int = 0, gid: int = 0, replace: bool = False
) -> None:
    path = real_path(path)
    require(path.parent.is_dir(), "HOST_DIRECTORY_MISSING")
    if path.exists():
        require(path.is_file(), "HOST_FILE_INVALID")
        if not replace:
            require(path.read_bytes() == content, "MANAGED_FILE_CONFLICT")
    name = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".personal-cloud-", delete=False) as temporary:
            name = temporary.name
            os.fchmod(temporary.fileno(), mode)
            os.fchown(temporary.fileno(), uid, gid)
            temporary.write(content)
            temporary.flush()
            os.fsync(temporary.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if name is not None:
            Path(name).unlink(missing_ok=True)


def directory(path: str | Path, *, uid: int = 0, gid: int = 0, mode: int = 0o700) -> Path:
    path = real_path(path)
    path.mkdir(parents=True, exist_ok=True)
    require(path.is_dir(), "HOST_DIRECTORY_INVALID")
    os.chown(path, uid, gid)
    os.chmod(path, mode)
    return path


def ensure_host_lock() -> None:
    """The host lock file, created once (root's, 0644, empty) under a root 0755 parent made if missing; one already
    there is left as it is, and host_lock judges it."""
    path = real_path(HOST_LOCK)
    if not path.parent.exists():
        directory(path.parent, mode=0o755)
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    except FileExistsError:
        return
    try:
        os.fchown(descriptor, LOCK_UID, LOCK_UID)
        os.fchmod(descriptor, 0o644)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
    parent = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


@contextlib.contextmanager
def host_lock(busy: str) -> Iterator[int]:
    """The host lock held for the caller's whole run, its descriptor yielded: opened read-only, without following a
    symlink or blocking on a FIFO, close-on-exec (no child holds it), root's regular file, flock'd exclusively without
    waiting. Another holder refuses the run with `busy`; any other lock file with HOST_LOCK_INVALID."""
    try:
        descriptor = os.open(real_path(HOST_LOCK), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        raise BootstrapError("HOST_LOCK_INVALID") from None
    try:
        details = os.fstat(descriptor)
        require(stat.S_ISREG(details.st_mode) and details.st_uid == LOCK_UID, "HOST_LOCK_INVALID")
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise BootstrapError(busy) from None
        except OSError:
            raise BootstrapError("HOST_LOCK_INVALID") from None
        yield descriptor
    finally:
        os.close(descriptor)


@contextlib.contextmanager
def inherited_lock(descriptor: int, busy: str, invalid: str) -> Iterator[int]:
    """The host lock on a descriptor the caller's parent opened and already holds (the host agent's, for converge): it
    must be root's regular file and the same file (device and inode) as HOST_LOCK, else `invalid`. It is flock'd
    exclusively without waiting, which the open file the parent holds always gets again; another holder of a lock on
    that path refuses the run with `busy`. HOST_LOCK is never opened and the descriptor never closed: the lock lasts
    while either process keeps its descriptor."""
    try:
        held = os.fstat(descriptor)
        named = os.lstat(real_path(HOST_LOCK))
    except (OSError, BootstrapError):
        raise BootstrapError(invalid) from None
    require(
        stat.S_ISREG(held.st_mode)
        and held.st_uid == LOCK_UID
        and (held.st_dev, held.st_ino) == (named.st_dev, named.st_ino),
        invalid,
    )
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise BootstrapError(busy) from None
    except OSError:
        raise BootstrapError(invalid) from None
    yield descriptor


def stopped_sources(sources: Collection[Path]) -> None:
    if not sources or shutil.which("docker") is None:
        return
    result = command(["docker", "ps", "-q"], check=False)
    if result.returncode:
        active = command(["systemctl", "is-active", "docker.service"], check=False)
        require(active.returncode != 0, "LEGACY_STATUS_UNAVAILABLE")
        return
    identifiers = result.stdout.decode().split()
    require(len(identifiers) <= 128, "LEGACY_STATUS_UNAVAILABLE")
    for identifier in identifiers:
        require(
            all(c in "0123456789abcdef" for c in identifier),
            "LEGACY_STATUS_UNAVAILABLE",
        )
        value = command(["docker", "inspect", "--format", "{{json .Mounts}}", identifier])
        try:
            mounts = json.loads(value.stdout)
        except ValueError:
            raise BootstrapError("LEGACY_STATUS_UNAVAILABLE") from None
        require(isinstance(mounts, list), "LEGACY_STATUS_UNAVAILABLE")
        for mount in mounts:
            path = Path(mount.get("Source", "/nonexistent"))
            for source in sources:
                require(
                    not (path == source or path in source.parents or source in path.parents),
                    "LEGACY_CONTAINER_STILL_RUNNING",
                )


def migrate(state_root: str | Path, old_paths: dict[str, str], sha: str) -> None:
    root = real_path(state_root)
    sources = {name: real_path(path) for name, path in old_paths.items()}
    for source in sources.values():
        require(source.is_dir(), "LEGACY_DIRECTORY_MISSING")
        for path in source.rglob("*"):
            require(
                not path.is_symlink() and (path.is_file() or path.is_dir()),
                "LEGACY_UNSAFE_FILE",
            )
    stopped_sources(sources.values())
    directory(root, mode=0o755)
    marker = root / ".bootstrap-state.json"
    if marker.exists():
        previous = read_json(marker, private=True)
        require(
            previous == {"schema_version": 1, "source_sha": sha},
            "BOOTSTRAP_IDENTITY_CONFLICT",
        )
        return
    directory(root / "newsletter", mode=0o755)
    for name in ("data", "auth", "config"):
        target = real_path(root / "newsletter" / name)
        require(
            not target.exists() or (target.is_dir() and not any(target.iterdir())),
            "DESTINATION_STATE_CONFLICT",
        )
        origin = sources.get(name)
        if origin:
            staging = target.with_name("." + name + ".bootstrap-" + sha[:12])
            require(not staging.exists(), "PARTIAL_MIGRATION_REQUIRES_REVIEW")
            shutil.copytree(origin, staging, symlinks=False)
            if target.exists():
                target.rmdir()
            os.replace(staging, target)
        else:
            target.mkdir(exist_ok=True)
        os.chown(target, 10001, 10001)
        os.chmod(target, 0o700)
        for path in target.rglob("*"):
            os.chown(path, 10001, 10001)
    directory(root / "platform", uid=10001, gid=10001, mode=0o700)
    directory(root / "observer", uid=10001, gid=10001, mode=0o700)
    write_file(
        marker,
        json.dumps({"schema_version": 1, "source_sha": sha}, sort_keys=True).encode(),
    )


def retire_legacy_runtime() -> None:
    """Retire authorized Compose runtime units after preserving state; keep files/images."""
    units = []
    for unit in ("docker.socket", "docker.service"):
        result = command(
            [
                "systemctl",
                "show",
                unit,
                "--property=LoadState",
                "--value",
                "--no-pager",
            ],
            check=False,
        )
        state = result.stdout.decode().strip()
        require(state in {"loaded", "masked", "not-found"}, "LEGACY_STATUS_UNAVAILABLE")
        if state == "loaded":
            units.append(unit)
        elif state == "masked":
            active = command(["systemctl", "is-active", unit], check=False)
            require(active.returncode != 0, "LEGACY_RUNTIME_CONFLICT")
    if units:
        command(["systemctl", "disable", "--now", *units], timeout=120)
