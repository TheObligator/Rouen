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
The app and playback service must share a trusted data volume. Neither socket should
be exposed on the network. Verify the public HTML page, Roon pairing, the phone's
queue and the Tailscale connection after installation. The listener's health probe
alone cannot establish that the app has restarted.

The playback image stays pinned across app deployments. Changes to the playback service,
including its dependencies, require separate maintenance when listening is idle. Keep the
private protocol compatible with the installed player. The app rollback archive deliberately
excludes the live `phone`, `tailscale` and `playback` directories. Include them in a separate
offline backup for disaster recovery. An interrupted deployment leaves a journal and the
next update rolls it back before attempting another release.
