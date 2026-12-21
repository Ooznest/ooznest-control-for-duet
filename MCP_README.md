# Ooznest Control MCP Server

The full guide is now in [Ooznest Resources](https://resources.ooznest.co.uk/en/system-control/ooznest-electronics/controllers/motion-control-core-grblhal-controller-var-mcc/ooznest-control/ooznest-control-mcp-server) (currently an unpublished draft).

A repository copy is available in [docs/wiki/16-mcp-server.md](docs/wiki/16-mcp-server.md).

The guide covers assistant setup, HTTP automation, Python API jobs, MQTT/Home Assistant, tools, resources and troubleshooting.

## Python job API

The updated Control app/backend and MCP server must be used together. The app must remain open and connected, but Python can load, run, pause, resume, stop and monitor jobs without UI confirmation dialogs. Control handles the normal stream queue, acknowledgements, alarms and errors.

See [the Python example](docs/examples/ooznest_api.py). Enable HTTP in `mcp-config.json`, set `OOZNEST_API_KEY` to match its `apiKey`, then:

```powershell
node mcp-server.js
```

In another terminal:

```powershell
python docs/examples/ooznest_api.py
python docs/examples/ooznest_api.py demo.nc
python docs/examples/ooznest_api.py demo.nc --run
```

The first command reads status, the second loads only, and `--run` explicitly starts movement. Use a reviewed G-code file suited to your machine. The Python example uses only the standard library.

`job_status` distinguishes completed, failed and stopped jobs; completed requires queue drain and a subsequent Idle report. Do not retry a start after an unknown outcome without checking the machine. This implementation has not been physically validated.
