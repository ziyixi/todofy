"""Commands for the deployment daemon, observer and backup job in the shared OCI image."""

import argparse


def main():
    parser = argparse.ArgumentParser(prog="personal-cloud")
    parser.add_argument(
        "command",
        choices=("observer", "observer-systemd", "status-daemon", "identity", "backup"),
    )
    args = parser.parse_args()
    if args.command == "identity":
        import json

        from .status_daemon.adapters import baked_source_sha

        sha = baked_source_sha()
        if sha is None:
            return 1
        print(json.dumps({"source_sha": sha}, separators=(",", ":")))
        return 0
    if args.command == "backup":
        from .backup.job import main as run
    elif args.command == "observer":
        from .observer.cli import main as run
    elif args.command == "observer-systemd":
        from .observer.systemd_snapshot import main as run
    else:
        from .status_daemon.server import main as run
    return run()


if __name__ == "__main__":
    raise SystemExit(main())
