# Managed Rouen server updates

`rouen-update` is the host updater for the Linux amd64 Docker installation of
`TheObligator/Rouen`. It expects the existing `musicd-remote` host-network container
on port 3399, its `musicd-remote-data` volume and separate `/app/config.json`.
It requires Python 3.11+, Docker and curl. Keep the existing user service and hourly timer.
Replace the service's executable at `~/.local/bin/rouen-update` with this file (mode 0700).
The service sets `ROUEN_UPDATE_DURING_PLAYBACK=1` for immediate deployments.

Run `python3 -B tools/deploy/test_update.py` to test the transaction locally.
On the server, `rouen-update --check` validates a new release without installing it.
Use `systemctl --user start rouen-update.service` for deployment. The first installation
moves playback out of the old process and can interrupt a current stream once.

The updater starts `rouen-playback` from the first compatible verified image. It checks
that the container ID and start time stay the same across later app releases.
The app and playback service must share a trusted data volume. No private socket should
be exposed on the network. Verify the public HTML page, Roon pairing, the phone's
queue and the Tailscale connection after installation. The listener's health probe
alone cannot establish that the app has restarted.

After a verified app release the updater removes old `rouen-fork` images. It keeps the five
newest, every image a running or stopped container uses, and the rollback images. A cleanup
error is logged and never fails the update. Data backups and volumes are left alone.

## Idle playback updates

Install the host files from the same verified revision as the app. From the repository root run

```sh
install -Dm700 tools/deploy/rouen-update "$HOME/.local/bin/rouen-update"
install -Dm644 tools/deploy/rouen-worker-update.service "$HOME/.config/systemd/user/rouen-worker-update.service"
install -Dm644 tools/deploy/rouen-worker-update.timer "$HOME/.config/systemd/user/rouen-worker-update.timer"
systemctl --user daemon-reload
systemctl --user enable --now rouen-worker-update.timer
```

Keep the hourly app timer enabled. The worker stays pinned during each app deployment.
The separate timer runs `rouen-update --worker-only` every two minutes under the same lock.
It compares local Docker image IDs and uses the running app's exact image. It never fetches
a release or restarts the app. To request an extra check use
`systemctl --user start rouen-worker-update.service`. Inspect the result with
`journalctl --user -u rouen-worker-update.service -n 20`.

The private `maintenance.sock` reports readiness and idle state. Require a complete Roon
subscription with all zones paused or stopped for 60 seconds, no active or pending phone
streams and a healthy Tailscale connection when enabled. A missing or uncertain reading
defers the swap, even with the app's during-playback override. The worker owns the public
gateway, so allow a brief loss of access during replacement.

Keep the private protocol compatible with the previous worker. The worker transaction
keeps the old container until the new gateway, app HTML, private worker connection, Roon
subscription and Tailscale check pass. Failure restores the previous worker and delays
another attempt on that image for one hour. The next timer run recovers an interrupted
worker transaction. The app rollback archive excludes the live `phone`, `tailscale` and
`playback` directories. Include them in a separate offline backup for disaster recovery.
