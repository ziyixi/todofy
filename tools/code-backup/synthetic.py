"""Run the daily job against the rebuild drill's local API and simulated clock."""

import datetime as dt
import functools
import http.client
import os
import re
import sys
import urllib.request
from unittest.mock import patch

import backup
import github_export


def open_release(request: urllib.request.Request, *, timeout: int) -> http.client.HTTPResponse:
    """Only this fixture maps a release's HTTPS address to the local GitHub server."""
    origin = os.environ["GITHUB_API_URL"]
    if request.full_url != "https://github.example.invalid/download/app.zip" or not re.fullmatch(
        r"http://127\.0\.0\.1:[0-9]+", origin
    ):
        raise AssertionError("unexpected synthetic release URL")
    return urllib.request.urlopen(origin + "/download/app.zip", timeout=timeout)


if __name__ == "__main__":
    download = functools.partial(github_export.download_asset, opener=open_release)
    stamp = dt.datetime.fromisoformat(os.environ["DRILL_TIME"])
    with patch.object(backup, "sync_assets", functools.partial(backup.sync_assets, download=download)):
        sys.exit(backup.main(now=lambda: stamp))
