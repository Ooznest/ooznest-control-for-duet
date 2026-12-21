> Connect an MCP-compatible assistant or an automation tool to Ooznest Control. The MCP server runs on your computer, connects to the Ooznest Control backend and exposes machine status, G-code and control commands.
{.is-info}

# Step 1: Preparation

1. Set up and test your machine normally in **Ooznest Control**, using **grblHAL firmware** on the Motion Control Core.
2. Install [Node.js LTS](https://nodejs.org/en/download).
3. Download the [Ooznest Control source ZIP](https://github.com/Ooznest/ooznest-control/archive/refs/heads/main.zip) and extract it, for example into `C:\examples\ooznest-control`. The folder must contain `mcp-server.js`, `mcp-config.json` and `package.json`.
4. Open a terminal in that folder and install its dependencies:

```powershell
npm install
```

Open the Ooznest Control desktop app and connect it to your controller through USB, Wi-Fi or Ethernet. Keep the app running: MCP connects to its **backend at `ws://localhost:8081`**, not directly to the controller's IP address or serial port. The hosted browser app alone does not provide this local backend. For a source installation, `npm start` launches the Electron app; `node main.js` does not launch it with ordinary Node.js.

> These tools can move the machine, start the spindle and change settings. Begin with status queries, review movement commands before allowing them and keep a hardware stop available. Do not let a second sender control the machine at the same time.
{.is-warning}

# Step 2: Configure the MCP Server

Open `mcp-config.json` in a text editor. For a local assistant, start with:

```json
{
  "backendUrl": "ws://localhost:8081",
  "transports": ["stdio"],
  "httpPort": 3001,
  "mqttBroker": null,
  "mqttTopicPrefix": "ooznest/",
  "apiKey": null,
  "actuatorMap": {}
}
```

| Setting | Purpose |
| :--- | :--- |
| `backendUrl` | Ooznest Control backend address. Keep the default when both programs run on the same computer. |
| `transports` | Enable `stdio`, `http`, `mqtt`, or a combination. |
| `httpPort` | HTTP/SSE port; default `3001`. |
| `mqttBroker` | MQTT broker address, or `null` to disable. A broker address also starts MQTT even if it is absent from `transports`. |
| `mqttTopicPrefix` | MQTT topic prefix; default `ooznest/`. |
| `apiKey` | Optional bearer token for the HTTP tool and SSE endpoints. MQTT uses it as its broker password. |
| `actuatorMap` | Map named actuators to axes and feed rates; see below. |

Restart the MCP process after editing the file. The current server reads settings from this file: **`--transports`, `--http-port` and `MCP_TRANSPORTS` are not implemented**. Environment variables for HTTP port, broker and API key can also be overridden by matching keys in the file, so use the file consistently.

# Step 3: Connect an Assistant

Use a **local stdio connection** for Claude Desktop or Codex. Set `"transports": ["stdio"]` and `"mqttBroker": null` in `mcp-config.json` first, as shown in Step 2. Your assistant starts the MCP process automatically; keep Ooznest Control open and connected, but do not launch a second MCP process manually for that connection.

## Claude Desktop

1. Install and open [Claude Desktop](https://claude.ai/download).
2. Open **Settings → Developer → Edit Config**.
3. Add the entry below to `claude_desktop_config.json`. If `mcpServers` already exists, add `ooznest-control` inside it; keep your other servers.
4. Replace the script path with the absolute path to your extracted Ooznest Control folder.
5. Save the file, fully quit Claude Desktop and reopen it.
6. Open **Add files, connectors, and more → Connectors → Manage connectors** and check that **ooznest-control** and its tools appear. Labels may vary with the app version.

```json
{
  "mcpServers": {
    "ooznest-control": {
      "command": "node",
      "args": ["C:/examples/ooznest-control/mcp-server.js"]
    }
  }
}
```

Configuration file locations:

| Operating system | File |
| :--- | :--- |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |

If the server does not appear, check JSON syntax, the script path and Node.js. On Windows, inspect `%APPDATA%\Claude\logs\mcp*.log`; on macOS, `~/Library/Logs/Claude/`.

[Official local MCP setup guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

## Codex

With the Codex CLI installed, register the local server from a terminal:

```powershell
codex mcp add ooznest-control -- node "C:/examples/ooznest-control/mcp-server.js"
codex mcp list
```

The registration command saves configuration; it does not move the machine. Replace the script path with yours. Start a new local Codex session, or restart the client to reload its configuration. In the Codex terminal interface, `/mcp` lists active servers.

Alternatively, add this to `~/.codex/config.toml` (`%USERPROFILE%\.codex\config.toml` on Windows):

```toml
[mcp_servers.ooznest-control]
command = "node"
args = ["C:/examples/ooznest-control/mcp-server.js"]
```

Use **either** CLI registration or manual configuration. Local Codex clients on the same host share this configuration. The server and Ooznest Control must run on that computer; a cloud session does not automatically reach your workshop's `localhost`.

For an initial read-only trial, add this inside that server's TOML block:

```toml
enabled_tools = ["machine_status"]
```

Remove that restriction deliberately when ready to use movement tools. To remove the server registration:

```powershell
codex mcp remove ooznest-control
```

Use stdio for this server, not `codex mcp add --url .../sse`: its HTTP implementation is SSE rather than the Streamable HTTP transport expected by Codex.

[Official Codex MCP configuration guide](https://developers.openai.com/codex/mcp).

## VS Code

For VS Code's own MCP client, add `.vscode/mcp.json`:

```json
{
  "servers": {
    "ooznest-control": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/examples/ooznest-control/mcp-server.js"]
    }
  }
}
```

This is separate from the Codex extension's TOML configuration. Choose the client you intend to use rather than creating duplicate controlling sessions.

## Check the connection first

In Claude or Codex, ask:

> Use the ooznest-control MCP server's `machine_status` tool. Report whether the controller is connected, its state and its position. Do not move it or change any settings.

Compare the reply with the Ooznest Control screen. A connection to the MCP process alone does not prove that the physical controller is connected. If the result is Offline or stale, resolve the connection before trying movement.

Replace example paths with your own. JSON and TOML examples use forward slashes to avoid escaping backslashes. If the assistant cannot find `node`, use its full executable path. Do not put the script path in the command field: the command is `node`, and the script is an argument.

## Example prompts

| Goal | Ask your assistant |
| :--- | :--- |
| Check status | “Use `machine_status` and summarize the connection, XYZ position, feed and spindle state. Do not move anything.” |
| Investigate an alarm | “Use `troubleshoot_alarm` for alarm 1. Explain the likely causes and checks. Do not unlock, reset or home the machine.” |
| Check a job | “Use `job_status` and report whether the job is running, paused, completed, failed or stopped. Include any error text.” |
| Prepare a program | “Draft a millimetre/G54 positioning program for the fixture coordinates I provide. Show the full G-code for review; do not load or run it.” |
| Load a reviewed program | “Load this reviewed G-code with `gcode_load`, filename `fixture.nc`. Do not start it. Confirm that Control accepted the load.” |
| Run a prepared job | “The loaded program and fixture are checked. Start it with `job_run`, then use `job_status` to report its result. Do not retry, unlock or restart after an error.” |
| Pause | “Pause the current job with `job_pause` and report its status. Do not resume it.” |
| Resume | “The paused job is ready to continue. Use `job_resume` for job ID 3, then monitor it. Do not start a new job.” |
| Stop | “Stop the current job with `job_stop`. This cancels the stream and resets the controller. Report its resulting state.” |

For the resume example, supply `jobId: 3` in the tool arguments and replace `3` with the actual job ID. The job API examples require the updated app/backend and MCP server described in **Step 5**; they are pending release.

## Practical uses

- **Workshop status assistant:** ask for a plain-language summary of the machine and current job without opening multiple panels.
- **Fault-finding helper:** explain an alarm alongside the reported state, then work through checks with the operator. The assistant should not automatically clear it.
- **Fixture or camera positioning:** prepare a repeatable G-code sequence from supplied coordinates, review it, then submit it as a queued job.
- **Experiment assistant:** help write Python that starts a positioning job, waits for `completed`, then reads a separate instrument and records results. See **Python Using the API** below.
- **Job reporting:** summarize the job outcome and error details for a log. A successful tool call or 100% sent is not by itself proof of finished movement.

> An assistant's answer is not a physical check of the machine or fixture. Review the tool name and arguments when the client asks for permission. Start with read-only requests; grant movement only after checking the program, work origin and clearances. A stop prompt relies on the computer connection and is not a substitute for the hardware stop.
{.is-warning}

# Step 4: HTTP and Automation

For n8n or another HTTP client, enable HTTP in `mcp-config.json` and set an API key:

```json
{
  "backendUrl": "ws://localhost:8081",
  "transports": ["http"],
  "httpPort": 3001,
  "mqttBroker": null,
  "mqttTopicPrefix": "ooznest/",
  "apiKey": "replace-with-a-long-random-secret",
  "actuatorMap": {}
}
```

Run this command in the extracted folder and keep the terminal open:

```powershell
node mcp-server.js
```

| Request | Purpose |
| :--- | :--- |
| `GET http://localhost:3001/health` | Process health, controller connection and state. |
| `GET http://localhost:3001/status` | Current `machine` and `job` objects. |
| `GET http://localhost:3001/mcp/tools` | List available tools; bearer token required when configured. |
| `POST http://localhost:3001/mcp/call` | Call a tool; bearer token required when configured. |
| `GET http://localhost:3001/sse` | SSE transport for compatible clients. The advertised message endpoint is `/message`. |

In an **HTTP Request** node, select **POST**, use `http://localhost:3001/mcp/call`, set **Content-Type** to `application/json`, add `Authorization: Bearer YOUR_API_KEY`, and send this JSON body for a read-only check:

```json
{
  "name": "machine_status",
  "arguments": {}
}
```

The `/status` response contains fields such as `machine.status` and `job.pct`. A completion-notification workflow can poll status, remember that a job was running and notify only after the observed transition to idle. Idle on its own does not prove a job completed successfully.

If n8n runs on another computer or in a container, `localhost` refers to that machine or container. Use the Ooznest Control computer's reachable address instead. SSE support depends on the client; this implementation does not offer a Streamable HTTP `/mcp` endpoint.

> The HTTP server currently listens on **all network interfaces**. There is no host/bind configuration option. An API key protects tool calls and SSE, but `/status` and `/health` remain unauthenticated. Keep access restricted to trusted computers; do not forward these ports to the internet. Use stdio when network access is unnecessary.
{.is-warning}

# Step 5: Python Using the API

> The Python job API additions in this section are pending release. Update **the Control app/backend and `mcp-server.js` together** before using them. Check that `/mcp/tools` lists `job_status`. Older releases use a different job-start path.
{.is-info}

Python can load, start, pause, resume, stop and monitor a job through the HTTP API. **No switching back to Control to click Run is required.** Keep one Ooznest Control desktop window open and connected: its existing job runner manages the controller queue, acknowledgements, error handling and alarms. It stays visible so you can inspect the job and use its controls if needed.

| Approach | Python handles | Ooznest Control handles |
| :--- | :--- | :--- |
| Python through this API | Preparing G-code, submitting the job, checking the result, sensor readings and application logic. | The controller connection, G-code queue, acknowledgements, job pause/resume/stop, and aborting the stream on errors, alarms or connection loss. |
| Python directly through USB/TCP | The connection, queue, acknowledgement matching, errors, alarms, disconnects, completion checks and application logic. | The app is not involved. The separate Python examples supply a basic sender, which you must maintain or extend for your project. |

## API workflow

1. Enable **HTTP** in `mcp-config.json` as described above and start the updated MCP server.
2. Save the Python example below as `C:\examples\ooznest_api.py` (or a folder of your choice). It uses Python's standard library; no pip packages are required.
3. Set the same API key used in `mcp-config.json`. In PowerShell:

```powershell
$env:OOZNEST_API_KEY = "your-api-key"
```

On macOS/Linux, use `export OOZNEST_API_KEY="your-api-key"`. Omit this if your local server has no key configured.

4. Check the connection without moving the machine:

```powershell
python ooznest_api.py
```

5. Load your reviewed G-code file without starting it:

```powershell
python ooznest_api.py demo.nc
```

6. To load, start and monitor it entirely from Python:

```powershell
python ooznest_api.py demo.nc --run
```

Replace `demo.nc` with a program checked for your machine, work origin and fixture. The `--run` option authorizes movement without a confirmation popup in Control.

```python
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
```

Use these commands from a second terminal while the job is running:

```powershell
python ooznest_api.py --action job_status
python ooznest_api.py --action job_pause
python ooznest_api.py --action job_resume
python ooznest_api.py --action job_stop
```

`--url http://192.168.0.20:3001` selects a server on another computer. Use `python3` or `py` in place of `python` if needed.

## Results and recovery

`job_status` returns the job `id`, `state`, `error`, `active`, `paused`, `connected` and `machineStatus`. States are `idle`, `loaded`, `running`, `completed`, `failed` and `stopped`. A paused job remains `running` with `paused: true`.

The start request returns the new job ID. The Python example polls that ID so it cannot silently report a later job as the one it started. It reports success only after the streamer has received all acknowledgements **and a subsequent controller report says Idle**. Queue progress reaching 100% is not proof that physical movement has finished.

Errors include the failing G-code source line when available. Errors, alarms, controller resets and disconnects mark the job failed. API jobs are not automatically unlocked after an alarm. Inspect and resolve the cause before deliberately loading and starting again. Tool changes that need operator input still require the normal tool-change workflow.

Pressing **Ctrl+C**, or reaching the example's wait timeout, requests a pause for that same job. A pause is not cancellation; `job_stop` resets the controller and cancels the stream. If HTTP or the app disconnects, the outcome may be unknown: check Control and the machine before retrying. The example never automatically retries a start or resume.

While any job is active, the API rejects replacement programs, a second start and individual G-code commands. When idle, `gcode_send` uses Control's acknowledged command path. Its reply confirms controller acceptance, not completed movement; submit a G-code program through `gcode_load` / `job_run` when you need queued execution and a completion result.

# Step 6: MQTT and Home Assistant

For MQTT, install the additional package in the source folder:

```powershell
npm install mqtt
```

Set `mqttBroker` in `mcp-config.json`, for example `mqtt://192.168.0.10:1883`, and enable `mqtt` in `transports`. Restart the server. The broker must already be running. This bridge publishes MQTT topics; it does not install ESPHome firmware or automatically create Home Assistant entities.

| Topic | Direction | Payload |
| :--- | :--- | :--- |
| `ooznest/status` | Published | Machine state JSON, including `status` and `spindle`. |
| `ooznest/job/progress` | Published | Job progress JSON, including `pct`. |
| `ooznest/ina219` | Published | Power monitor JSON, including `voltage` and `current`, when available. |
| `ooznest/cmd/gcode` | Command | `{ "line": "..." }` |
| `ooznest/cmd/jog` | Command | `{ "x": 10, "feed": 500 }` |
| `ooznest/cmd/actuator` | Command | `{ "id": 1, "distance": 50, "feed": 300 }` |
| `ooznest/cmd/job` | Command | `{ "action": "pause" }`, `resume` or `stop`. |

The current bridge does not publish `ooznest/job/complete`. Use the progress and status topics if building a completion detector.

Add these manually configured sensors to Home Assistant's `configuration.yaml`, merging them into an existing `mqtt:` section if present:

```yaml
mqtt:
  sensor:
    - name: "Machine Status"
      state_topic: "ooznest/status"
      value_template: "{{ value_json.status }}"
    - name: "Spindle Speed"
      state_topic: "ooznest/status"
      value_template: "{{ value_json.spindle }}"
      unit_of_measurement: "RPM"
    - name: "Job Progress"
      state_topic: "ooznest/job/progress"
      value_template: "{{ value_json.pct }}"
      unit_of_measurement: "%"
    - name: "Power Voltage"
      state_topic: "ooznest/ina219"
      value_template: "{{ value_json.voltage }}"
      unit_of_measurement: "V"
    - name: "Power Current"
      state_topic: "ooznest/ina219"
      value_template: "{{ value_json.current }}"
      unit_of_measurement: "A"
```

The current broker configuration passes `apiKey` as a password but provides no username setting. Check your broker's requirements before enabling this transport.

# Actuator Configuration

Example `actuatorMap` entry:

```json
{
  "1": {
    "axis": "z",
    "feed": 500,
    "limits": [0, 200],
    "name": "TV Lift"
  }
}
```

`actuator_move` uses the mapped axis and feed rate to send a relative move. The current implementation does **not enforce the `limits` field**. Use the controller's correctly configured limits and do not treat this map as a travel safeguard.

# Tools, Resources and Prompts

## Available MCP Tools

| Tool | Description | Example |
|---|---|---|
| `gcode_send` | Send any G-code command | `{ "line": "G91 G0 Z10" }` |
| `gcode_load` | Load G-code into buffer | `{ "content": "G21\\nG0 X0 Y0\\n..." }` |
| `job_run` | Start the loaded program through Control’s job runner | `{}` |
| `job_status` | Job state, result and error from Control | `{}` |
| `job_pause` | Pause running job | `{}` |
| `job_resume` | Resume paused job | `{}` |
| `job_stop` | Stop and reset | `{}` |
| `axis_home` | Home an axis | `{ "axis": "z" }` |
| `axis_jog` | Relative jog | `{ "x": 10, "y": 5, "feed": 500 }` |
| `axis_move` | Move using the current distance mode | `{ "x": 50, "y": 30 }` |
| `spindle_set` | Set spindle speed | `{ "speed": 5000, "direction": "cw" }` |
| `spindle_stop` | Stop spindle | `{}` |
| `alarm_unlock` | Clear alarm | `{}` |
| `actuator_move` | Move named actuator | `{ "id": 1, "distance": 50 }` |
| `actuator_stop` | Request feed hold (not an emergency stop) | `{ "id": 1 }` |
| `probe_execute` | Send a probing command (see limitations below) | `{ "axis": "z", "direction": -1, "feed": 50 }` |
| `wcs_set_offset` | Set WCS offset | `{ "axis": "z", "value": 0 }` |
| `machine_status` | Full status report | `{}` |

## Available Resources

| URI | Description |
|---|---|
| `machine://status` | Current state, positions, feed, spindle |
| `machine://limits` | Soft limits from grblHAL settings |
| `machine://pins` | Input pin states |
| `machine://ina219` | Voltage and current |
| `job://progress` | Job streaming progress |
| `gcode://content` | Loaded G-code content |
| `actuator://config` | Configured actuator map |

## Prompts

| Prompt | Arguments | Use |
|---|---|---|
| `troubleshoot_alarm` | `code` (required) | Diagnose alarm/error codes |
| `generate_gcode` | `description` (required) | Generate G-code from description |
| `job_report` | — | Formatted job summary |
| `diagnose_connection` | — | Connection troubleshooting |


# Current Limitations

This server is an experimental bridge. Review the generated command before enabling movement tools:

- `axis_jog` sends `G91 G1` and leaves relative mode active. It does not use grblHAL's `$J=` jogging command.
- `axis_move` does not force `G90`, so movement depends on the controller's current distance mode.
- API jobs use the Control window’s streamer, so that window must remain open and its backend connection available. Run only one controlling window/client at a time.
- `actuator_stop` requests feed hold; it pauses motion rather than cancelling the program and is not a hardware emergency stop.
- `probe_execute` currently uses its feed value as the probing distance as well. Use the normal Ooznest Control probing workflow instead.
- Individual command replies confirm controller acknowledgement, not completed motion. Use `job_status` for an API job’s terminal result. A hardware stop remains independent of this bridge.

# Troubleshooting

| Problem | Check |
| :--- | :--- |
| Assistant cannot launch the server | Check `node` is installed, the script's absolute path is correct and `npm install` finished. |
| Backend will not connect | Keep the Ooznest Control desktop app running and check `backendUrl`. |
| Backend connects but machine is offline | Connect the controller in Ooznest Control and check its power and connection. |
| Another process is using port 3001 | Stop the duplicate process or change `httpPort` in `mcp-config.json`. |
| HTTP returns 401 | Match the `Authorization: Bearer ...` header to the configured `apiKey`. |
| An option has no effect | Edit `mcp-config.json` and restart; the documented legacy command-line flags are not implemented. |
| MQTT transport is skipped | Install `mqtt`, configure the broker address and check broker authentication. |
| Status stops updating | Compare it with the app, check the backend connection and reconnect before relying on the values. |

# More Reading

- [Ooznest Control source](https://github.com/Ooznest/ooznest-control)
- [MCP server implementation](https://github.com/Ooznest/ooznest-control/blob/main/mcp-server.js)
- [MCP configuration file](https://github.com/Ooznest/ooznest-control/blob/main/mcp-config.json)
- [Motion Control Core Using Python](/en/system-control/ooznest-electronics/controllers/motion-control-core-grblhal-controller-var-mcc/motion-control-core-using-python)
