"""The sample exam's adapter: what a real one does with the application's own prompt and reply reader."""

import json
from collections.abc import Iterator

from adapter import Message, batches, digest, read_json, serve

PROMPT = "Say for every text whether to read it today, later or never."


def build(message: Message) -> Message:
    prompt = message["replace"].get("prompt", PROMPT)
    requests = [
        {
            "id": number,
            "items": [item["id"] for item in batch],
            "system": prompt,
            "user": json.dumps([{"id": item["id"], **item["input"]} for item in batch]),
            "schema": {"type": "object"},
            "max_output_tokens": 200,
        }
        for number, batch in batches(message["items"], 2)
    ]
    return {"prompt_sha256": digest(prompt), "model": "sample-1", "effort": "low", "requests": requests}


def parse(message: Message) -> Iterator[tuple[str, str]]:
    for reply in message["requests"]:
        yield from (read_json(reply["text"]) or {}).items()


serve(build, parse)
