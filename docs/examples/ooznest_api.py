"""Load and run a G-code file through Ooznest Control; no serial library required."""
import argparse
import json
import os
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


class ControlAPI:
    def __init__(self, url="http://localhost:3001", key=None):
        self.url = url.rstrip("/")
        self.key = key

    def call(self, name, **arguments):
        headers = {"Content-Type": "application/json"}
        if self.key:
            headers["Authorization"] = "Bearer " + self.key
        request = Request(self.url + "/mcp/call", headers=headers,
                          data=json.dumps({"name": name, "arguments": arguments}).encode())
        try:
            with urlopen(request, timeout=20) as response:
                result = json.load(response)
        except HTTPError as error:
            raise RuntimeError(error.read().decode("utf-8", errors="replace")) from error
        if result.get("isError"):
            raise RuntimeError(result)
        text = result["content"][0]["text"]
        return json.loads(text)


def wait_for_job(api, job_id, timeout=600):
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            status = api.call("job_status")
            if status["id"] != job_id:
                raise RuntimeError("Job changed; check Control before continuing")
            print(status, flush=True)
            if status["state"] == "completed":
                return status
            if status["state"] in ("failed", "stopped"):
                raise RuntimeError(status.get("error") or status["state"])
            time.sleep(0.5)
        raise TimeoutError("Job wait timed out")
    except (KeyboardInterrupt, TimeoutError):
        # Pause only this job. Never automatically retry a start or resume.
        try:
            api.call("job_pause", jobId=job_id)
        except Exception as error:
            print("Pause could not be confirmed:", error, flush=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("file", nargs="?", help="G-code file to load")
    parser.add_argument("--url", default="http://localhost:3001")
    parser.add_argument("--run", action="store_true", help="Start the loaded file and wait")
    parser.add_argument("--action", choices=["job_status", "job_pause", "job_resume", "job_stop"])
    parser.add_argument("--timeout", type=float, default=600, help="Maximum wait in seconds")
    args = parser.parse_args()
    if args.run and not args.file:
        parser.error("--run requires a file")
    if args.action and (args.file or args.run):
        parser.error("Use --action separately from loading or running a file")
    if not 0 < args.timeout < float("inf"):
        parser.error("timeout must be a positive finite number")
    api = ControlAPI(args.url, os.environ.get("OOZNEST_API_KEY"))
    if args.file:
        path = Path(args.file)
        content = path.read_text(encoding="utf-8")
        if not content.strip():
            parser.error("G-code file is empty")
        print(api.call("gcode_load", content=content, filename=path.name))
        if args.run:
            started = api.call("job_run")
            wait_for_job(api, started["id"], args.timeout)
        else:
            print("Loaded only. Use --run after reviewing the file and setup.")
    else:
        print(api.call(args.action or "job_status"))


if __name__ == "__main__":
    main()
