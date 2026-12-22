# bp-hardware

The hardware service of Bar Praza. It prints the comandas of the kitchen and the bar.

## Printers

- `GET /api/v1/printers`: the printers with their state: bridge online, waiting jobs and the last error.
- `POST /api/v1/printers`: adds the printer of a station. The answer shows the token of its print bridge, only this once.
- `DELETE /api/v1/printers/{id}`: revokes the printer and its token. The waiting jobs stay for the next printer of the station.

These routes need `hardware.manage`, and every change is audited.

## Print jobs

An `order.items_sent` event with a ticket becomes one job for the printer of its station. The print bridge pulls it:

- `GET /api/v1/print-jobs/next`: waits up to 25 s for the oldest job.
- `POST /api/v1/print-jobs/{id}/ack`: says `printed`, or `failed` with the reason.

A failed job is given again after 2 s, and every 15 s from the third failure. `print.failed` goes out once per job, at its third failure or when the bridge has been silent for 60 s. A job older than 2 h no longer prints.

## Print bridge

`bridge/` runs on a computer in the bar, next to the printer. It calls out to the service, so the bar opens no port.

| Variable                            | Meaning                                                      |
| ----------------------------------- | ------------------------------------------------------------ |
| `HARDWARE_URL`                      | Address of the API, for example `https://example.com/api/v1` |
| `PRINTER_HOST`                      | Address of the ESC/POS printer                               |
| `PRINTER_PORT`                      | Its TCP port, 9100 by default                                |
| `PRINT_TOKEN` or `PRINT_TOKEN_FILE` | Token of the printer                                         |

Start it with `pnpm bridge`.

## Run the checks

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm format:check && pnpm test:ci
```

The contract is `openapi/hardware.yaml` in `@barpraza/contracts`.
