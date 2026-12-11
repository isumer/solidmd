"""Print bounded timing summaries from the current runner's Playwright results."""

import base64
import json
import math
from pathlib import Path
from zipfile import ZipFile

STARTUP = ("firstWindow", "argvTitle", "documentText", "click", "end", "type", "editable")
MEASURES = ("preview-latency", "preview-patch", "preview-apply")
ACTIONS = ("launch", "firstWindow", "evaluate", "toHaveTitle", "toContainText", "click",
           "press", "type", "expect.poll", "waitForTimeout")
MEMBER_LIMIT = 16 * 1024 * 1024


def number(value):
    return type(value) in (int, float) and 0 <= value <= 86_400_000 and math.isfinite(value)


def stats(label, values):
    values = sorted(value for value in values if number(value))
    if values:
        p95 = values[math.ceil(len(values) * 0.95) - 1]
        print(f"{label} count={len(values)} p95={p95:.1f} max={values[-1]:.1f}")


def phases(label, data):
    if label == "startup-phases":
        for field in STARTUP:
            value = data.get(field)
            if number(value):
                print(f"startup {field}_ms={value:.1f}")
        main = data.get("main") or {}
        offset = main.get("timeOrigin", 0) - data.get("startedEpochMs", 0)
        for mark in main.get("marks", []):
            if number(mark.get("startTime")) and abs(offset) < 60000:
                print(f"startup {mark['name']}_ms={offset + mark['startTime']:.1f}")
        return
    for label, totals in [("renderer", data.get("fillPhases")), *(
        ("worker", worker) for worker in data.get("worker", [])
    )]:
        for field, value in (totals or {}).items():
            if number(value):
                print(f"preview {label} {field}={value:.1f}")
    blocks = data.get("blocks")
    if number(blocks):
        print(f"preview blocks={blocks:.0f}")
    complete = data.get("renderComplete")
    if complete in ("true", "false"):
        print(f"preview complete={int(complete == 'true')}")
    scroll = data.get("scroll") or {}
    stats("preview frame_ms", scroll.get("frames", []))
    stats("preview long_task_ms", scroll.get("longtasks", []))
    measures = data.get("measures", [])
    for name in MEASURES:
        stats(f"preview {name}_ms", (
            item.get("duration") for item in measures if item.get("name") == name
        ))


def trace_attachment(archive, attachment):
    label = attachment.get("name")
    if label not in ("startup-phases", "preview-phases"):
        return
    encoded = attachment.get("base64")
    if encoded and len(encoded) < 65536:
        phases(label, json.loads(base64.b64decode(encoded)))
        return
    sha1 = attachment.get("sha1")
    if isinstance(sha1, str) and "/" not in sha1:
        try:
            member = archive.getinfo(f"resources/{sha1}")
        except KeyError:
            return
        if member.file_size <= 65536:
            phases(label, json.loads(archive.read(member)))


def trace_member(archive, member):
    pending = {}
    durations = {action: [] for action in ACTIONS}
    for line in archive.read(member).splitlines():
        event = json.loads(line)
        call = event.get("callId")
        if event.get("type") == "before":
            action = event.get("method")
            if action not in ACTIONS:
                action = event.get("title", "").split("(", 1)[0]
            start = event.get("startTime")
            if action in ACTIONS and number(start) and call:
                pending[call] = (action, start)
        elif event.get("type") == "after":
            end = event.get("endTime")
            if call in pending and number(end):
                action, start = pending.pop(call)
                durations[action].append(end - start)
            for attachment in event.get("attachments") or []:
                trace_attachment(archive, attachment)
        elif event.get("type") in ("attachment", "test-attachment"):
            trace_attachment(archive, event.get("attachment") or event)
    for action, values in durations.items():
        stats(f"trace {action}_ms", values)


def main():
    for index, path in enumerate(sorted(Path("test-results").glob("*/trace.zip"))[:12], 1):
        print(f"diagnostic trace={index}")
        try:
            with ZipFile(path) as archive:
                for member in archive.infolist()[:2000]:
                    if member.filename.endswith(".trace") and member.file_size <= MEMBER_LIMIT:
                        trace_member(archive, member)
        except Exception:
            print("diagnostic trace_unavailable=1")
    for index, path in enumerate(sorted(Path("test-results").glob("*/attachments/*.json"))[:24], 1):
        label = next((name for name in ("startup-phases", "preview-phases")
                      if path.name.startswith(name)), None)
        if label is None:
            continue
        print(f"diagnostic attachment={index}")
        try:
            if path.stat().st_size <= 65536:
                phases(label, json.loads(path.read_bytes()))
        except Exception:
            print("diagnostic attachment_unavailable=1")


if __name__ == "__main__":
    main()
