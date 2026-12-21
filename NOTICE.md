# Attribution & License Notice

**Sync** is an open-source fork derived from [Cap](https://github.com/CapSoftware/Cap) at tag `cap-v0.7.1`, originally authored by Cap Software, Inc.

## Licensing

- Portions in `crates/cap-camera*` and `crates/scap-*` remain licensed under the **MIT License** (see `licenses/LICENSE-MIT`).
- Third-party components and bundled native dependencies remain under their respective licenses (see `packaging/licenses/`).
- All remaining desktop code (derived from Cap `cap-v0.7.1`) and the Cloudflare Worker share backend in `worker/` are licensed under the **GNU Affero General Public License v3.0 (AGPLv3)** (see `LICENSE`).

## Summary of Modifications in Sync

- Rebranded the native GPUI desktop recorder (`apps/desktop-gpui`) as **Sync** (`so.sync.desktop`) with custom visual branding, onboarding art, and local-first defaults.
- Disabled upstream Cap auto-updater calls and removed commercial paywall gates from share link exports.
- Added a self-hosted **Cloudflare Workers + R2 + D1** share backend (`worker/`) with 1-click **Deploy to Cloudflare** support, zero-egress HTTP Range streaming, multipart uploads, and a standalone `/v/<id>` watch page.
- Added in-app **Cloudflare Sync Share** configuration (`Settings → Integrations`) and wired both **Instant** and **Studio** mode link sharing directly to the self-hosted Worker.
