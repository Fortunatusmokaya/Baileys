# VoIP runtime — attribution and provenance

The `.mjs` files in this directory are vendored from
[innovatorssoft/Baileys](https://github.com/innovatorssoft/Baileys)
(commit `5ed105592be114a0b45cd22fe72eef21eb066243`, version 7.4.11),
authored by InnovatorsSoft / ShellTear and distributed under the MIT licence.
Local modifications are limited to:

- Baileys module resolution order (`../index.js`, then
  `@whiskeysockets/baileys`, then `baileys`) in `index.mjs`,
  `signaling.mjs` and `call-manager.mjs` — the last of these referenced a
  `loadBaileys` helper that was never defined upstream.
- A clearer error when the optional `@roamhq/wrtc` dependency cannot be
  loaded (`relay-transport.mjs`).

The assets in `../Assets/Wasm/` (`whatsapp.wasm`, `loader.js`,
`worker-modules.js`) are WhatsApp Web's VoIP stack, as shipped by
innovatorssoft/Baileys. They are **not** covered by this repository's MIT
licence; they remain the property of Meta/WhatsApp. Using them may breach
WhatsApp's Terms of Service and can put the connected number at risk of
restriction or ban. Ship them only with that understanding.

The `whatsapp.wasm` binary itself (~9.8 MB) is **not committed** to this
repository. It is fetched at build time by `scripts/fetch-voip-wasm.mjs`,
which downloads it from the pinned innovatorssoft/Baileys commit above
(`https://raw.githubusercontent.com/innovatorssoft/Baileys/5ed105592be114a0b45cd22fe72eef21eb066243/lib/Assets/Wasm/whatsapp.wasm`),
verifies its SHA-256
(`5f1350997c0bf3213782a7bdd3c846529d328552bfa7b87f10224f021346ce35`), and
writes it to `src/Assets/Wasm/whatsapp.wasm` (git-ignored), from where the
build copies it into `lib/Assets/Wasm/`. `loader.js` and
`worker-modules.js` are text and remain committed. The fetch is fail-soft
during `build`/`prepare`: if the download or hash check fails, the build
warns loudly but still succeeds so messaging-only installs never break, and
placing/answering a call then throws a clear error until the binary is
fetched (run `node ./scripts/fetch-voip-wasm.mjs`, or set
`BAILEYS_VOIP_WASM_URL` to a mirror of the pinned file — the hash check
still applies).

## How it works

FFmpeg decodes a local file into raw YUV420p video frames (default
640×480 @ 15 fps) and 16 kHz mono Float32 PCM audio, which are fed into the
WhatsApp Web VoIP WASM. The WASM owns the call state machine, codec,
packetisation and media encryption; its opaque packets are tunnelled to
WhatsApp edge relays through an unordered, no-retransmit WebRTC data channel
(`@roamhq/wrtc`). Call signalling travels as binary WhatsApp stanzas over the
normal Baileys socket, with the call key Signal-encrypted per device.

## Limitations

- **Video is send-only.** A file can be streamed as your camera and audio is
  bidirectional (remote audio arrives as 16 kHz Float32 PCM), but decoded
  remote video frames are not exposed by the runtime, so the other party's
  video cannot be received or rendered.
- Requires the `ffmpeg` system binary on `PATH` for file audio/video sources.
- Requires the optional native dependency `@roamhq/wrtc` to connect to relays.
- Each call runs its own WASM engine, worker pool, relay transport and FFmpeg
  processes; concurrency defaults to 1 call.
