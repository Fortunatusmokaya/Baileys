/**
 * Relay transport.
 *
 * Tunnels UDP traffic to WhatsApp's edge relay servers via WebRTC data
 * channels (using `@roamhq/wrtc`). Mirrors the browser client's behavior:
 * pre-negotiated SCTP, custom DTLS fingerprint, ICE restart on idle.
 *
 * @author ShellTear
 */
import { appendFileSync } from "node:fs";
import dgram from "node:dgram";
import { defaultResourceManager } from "./resource-manager.mjs";
import { voipDiagnostics } from "./diagnostics.mjs";
const RELAY_PROTO_UDP = 0;
const FAUX_WEB_CLIENT_RELAY_PORT = 3478;
const TRUE_WEB_CLIENT_RELAY_PORT = 3480;
const CONNECTION_TIMEOUT_MS = 20_000;
const ICE_RESTART_IDLE_THRESHOLD_MS = 10_000;
const ICE_RTT_POLL_MS = 1_000;
const MAX_BUFFER_SIZE = 256 * 1024;
const DEFAULT_MAX_BUFFERED_PACKETS = 500;
const RELAY_PACKET_LOG_PATH = process.env.CALL_DUMP_RELAY_PACKETS_PATH ?? "";
const DISABLE_IPV6 = process.env.CALL_DISABLE_IPV6 !== "0";
const RELAY_PORT_MODE = process.env.CALL_RELAY_PORT_MODE === "web" ? "web" : "original";
// auto: WebRTC datachannel when an auth token is present, raw UDP when the
// server issued a native-style allocation with no auth token (e.g. sessions
// paired as Android platform). Force with CALL_RELAY_TRANSPORT=udp|webrtc.
const RELAY_TRANSPORT_MODE = ["udp", "webrtc"].includes(process.env.CALL_RELAY_TRANSPORT)
    ? process.env.CALL_RELAY_TRANSPORT : "auto";
const USE_ORIGINAL_RELAY_PORTS = RELAY_PORT_MODE !== "web";
const RELAY_DTLS_FINGERPRINT = "F9:CA:0C:98:A3:CC:71:D6:42:CE:5A:E2:53:D2:15:20:D3:1B:BA:D8:57:A4:F0:AF:BE:0B:FB:F3:6B:0C:A0:68";
const getConnectionIdentifier = (ip, port) => ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
const createEmptyStats = () => ({
    sentPackets: 0,
    receivedPackets: 0,
    sentBytes: 0,
    receivedBytes: 0,
    droppedPackets: 0,
    openConnections: 0,
});
const getRelayLookupId = (ip, port) => getConnectionIdentifier(ip, port === TRUE_WEB_CLIENT_RELAY_PORT ? TRUE_WEB_CLIENT_RELAY_PORT : port);
const getRtcConnectPort = (info) => {
    if (info.ip === "157.240.24.133" || info.port === FAUX_WEB_CLIENT_RELAY_PORT)
        return FAUX_WEB_CLIENT_RELAY_PORT;
    if (info.port > 10000)
        return TRUE_WEB_CLIENT_RELAY_PORT;
    return info.port;
};
const getVoipStackPort = (info) => {
    if (USE_ORIGINAL_RELAY_PORTS)
        return info.originalPort || info.port;
    const sourcePort = info.originalPort || info.port;
    return sourcePort === TRUE_WEB_CLIENT_RELAY_PORT
        ? TRUE_WEB_CLIENT_RELAY_PORT
        : FAUX_WEB_CLIENT_RELAY_PORT;
};
const bufferPacket = (connection, packet) => {
    const maxBytes = connection.maxBufferedBytes ?? MAX_BUFFER_SIZE;
    const maxPackets = connection.maxBufferedPackets ?? DEFAULT_MAX_BUFFERED_PACKETS;
    if (packet.byteLength > maxBytes) {
        connection.stats.droppedPackets += 1;
        return false;
    }
    while (connection.packetBuffer.length > 0 &&
        (connection.bufferedBytes + packet.byteLength > maxBytes || connection.packetBuffer.length >= maxPackets)) {
        const dropped = connection.packetBuffer.shift();
        if (dropped) {
            connection.bufferedBytes -= dropped.byteLength;
            connection.stats.droppedPackets += 1;
        }
    }
    connection.packetBuffer.push(packet);
    connection.bufferedBytes += packet.byteLength;
    return true;
};
const shiftPacket = (connection) => {
    const packet = connection.packetBuffer.shift() ?? null;
    if (packet)
        connection.bufferedBytes -= packet.byteLength;
    return packet;
};
const extractOfferIceCredentials = (sdp) => {
    const ufragMatch = sdp.match(/a=ice-ufrag:([^\r\n]+)/);
    const pwdMatch = sdp.match(/a=ice-pwd:([^\r\n]+)/);
    return {
        ufrag: ufragMatch ? ufragMatch[1].trim() : "baileysRelayUfrag",
        pwd: pwdMatch ? pwdMatch[1].trim() : "baileysRelayDefaultPassword2024",
    };
};
// Relay credentials arrive from the WASM relay-list JSON in several shapes:
// base64 strings, raw byte arrays (auth_token ~70 bytes, relay token
// 192-195 bytes), or {type:"Buffer",data:[...]}. Byte arrays must be
// base64-encoded, not String()-ified: String([1,2,...]) yields decimal
// digits, and a 195-byte relay token base64s to 260 chars, which exceeds
// the 256-char ICE ufrag limit and makes setRemoteDescription throw
// "ICE ufrag must be between 4 and 256 characters long".
const credentialBytes = (val) => {
    if (Buffer.isBuffer(val))
        return val;
    if (val instanceof Uint8Array)
        return Buffer.from(val);
    if (Array.isArray(val) && val.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
        return Buffer.from(val);
    if (val && typeof val === "object" && Array.isArray(val.data))
        return credentialBytes(val.data);
    return null;
};
const credentialToString = (val) => {
    if (val == null)
        return "";
    const bytes = credentialBytes(val);
    if (bytes)
        return bytes.toString("base64");
    if (typeof val === "string")
        return val.trim();
    if (typeof val === "number" || typeof val === "bigint")
        return String(val);
    return "";
};
// Safe shape description for diagnostics: types/lengths/char classes only,
// never credential values.
const describeCredential = (val) => {
    if (val == null)
        return "null";
    const bytes = credentialBytes(val);
    const str = credentialToString(val);
    const type = Array.isArray(val) ? "array" : typeof val;
    const fmtLen = str.replace(/[^a-zA-Z0-9+/=_-]/g, "").length;
    return `${type}:bytes=${bytes ? bytes.length : "-"},raw=${typeof val === "string" ? val.length : "-"},fmt=${fmtLen},pad=${str.includes("=") ? 1 : 0},urlsafe=${/[-_]/.test(str) ? 1 : 0}`;
};
const formatIceCredential = (val, fallback, minLen = 4, maxLen = 256) => {
    const str = credentialToString(val).replace(/[^a-zA-Z0-9+/=_-]/g, "");
    return str.length >= minLen && str.length <= maxLen ? str : fallback;
};
const loggedCredentialShapes = new Set();
const replaceIceCredentials = (sdp, ufrag, pwd, relayId = "") => {
    const offerCreds = extractOfferIceCredentials(sdp);
    // Prefer the auth token (base64 ~96 chars); fall back to the relay token
    // only if it fits the ICE ufrag length limit.
    const ufragCandidates = Array.isArray(ufrag) ? ufrag : [ufrag];
    let safeUfrag = offerCreds.ufrag;
    let chosenCandidate = -1;
    for (let i = 0; i < ufragCandidates.length; i++) {
        const formatted = formatIceCredential(ufragCandidates[i], null, 4, 256);
        if (formatted) {
            safeUfrag = formatted;
            chosenCandidate = i;
            break;
        }
    }
    const safePwd = formatIceCredential(pwd, offerCreds.pwd, 22, 256);
    const shapeKey = `${relayId}|${ufragCandidates.map((c) => JSON.stringify(describeCredential(c))).join("|")}|${JSON.stringify(describeCredential(pwd))}|${chosenCandidate}`;
    if (!loggedCredentialShapes.has(shapeKey)) {
        loggedCredentialShapes.add(shapeKey);
        voipDiagnostics.log({
            level: "info",
            component: "RelayTransport",
            event: "relay_credential_shape",
            direction: "internal",
            data: {
                id: relayId,
                ufragShapes: ufragCandidates.map(describeCredential).join(" | "),
                pickedIndex: chosenCandidate,
                ufragLength: safeUfrag.length,
                passShape: describeCredential(pwd),
                pwdLength: safePwd.length,
            }
        });
    }
    let result = sdp;
    if (/a=ice-ufrag:[^\r\n]+/g.test(result)) {
        result = result.replace(/a=ice-ufrag:[^\r\n]+/g, `a=ice-ufrag:${safeUfrag}`);
    } else {
        result += `a=ice-ufrag:${safeUfrag}\r\n`;
    }
    if (/a=ice-pwd:[^\r\n]+/g.test(result)) {
        result = result.replace(/a=ice-pwd:[^\r\n]+/g, `a=ice-pwd:${safePwd}`);
    } else {
        result += `a=ice-pwd:${safePwd}\r\n`;
    }
    return result;
};
const replaceDtlsFingerprint = (sdp, algorithm, fingerprint) => sdp.replace(/a=fingerprint:[^\r\n]+/g, `a=fingerprint:${algorithm} ${fingerprint}`);
const removeIceCandidates = (sdp) => sdp
    .replace(/a=candidate:[^\r\n]+\r?\n/g, "")
    .replace(/a=end-of-candidates\r?\n?/g, "");
const appendRelayCandidate = (sdp, ip, port) => {
    const candidate = `a=candidate:2 1 udp 2122262783 ${ip} ${port} typ host generation 0 network-cost 5`;
    return `${removeIceCandidates(sdp)}${candidate}\r\na=end-of-candidates\r\n`;
};
const buildRemoteRelayAnswer = (offerSdp, info) => {
    const setupLine = info.enableEdgerayDtlsActiveMode ? "a=setup:active" : "a=setup:passive";
    let answerSdp = offerSdp.replace(/a=setup:actpass/g, setupLine);
    answerSdp = replaceIceCredentials(answerSdp, [info.authToken, info.token], info.key, info.id ?? `${info.ip}:${info.port}`);
    answerSdp = replaceDtlsFingerprint(answerSdp, "sha-256", RELAY_DTLS_FINGERPRINT);
    answerSdp = answerSdp.replace(/a=ice-options:[^\r\n]+\r\n/g, "");
    answerSdp = answerSdp.replace(/a=max-message-size:[^\r\n]+/g, "a=max-message-size:1200");
    return appendRelayCandidate(answerSdp, info.ip, info.port);
};
const toArrayBuffer = (data) => {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy.buffer;
};
const toUint8Array = (data) => {
    if (data instanceof Uint8Array)
        return new Uint8Array(data);
    if (Buffer.isBuffer(data))
        return new Uint8Array(data);
    if (data instanceof ArrayBuffer)
        return new Uint8Array(data);
    if (data && typeof data === "object" && "byteLength" in data && "buffer" in data) {
        const view = data;
        return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    }
    return null;
};
const classifyRelayPacket = (packet) => {
    if (packet.byteLength < 2)
        return "non_stun";
    const bytes = new Uint8Array(packet);
    const first = bytes[0];
    const second = bytes[1];
    if ((first & 0xc0) !== 0)
        return "non_stun";
    const stunType = ((first & 0x3f) << 8) | second;
    if (stunType === 0x0001)
        return "stun_bind";
    if (stunType === 0x0101)
        return "stun_bind_success";
    if (stunType === 0x0111)
        return "stun_bind_error";
    if (stunType === 0x0003)
        return "stun_alloc";
    if (stunType === 0x0103)
        return "stun_alloc_success";
    if (stunType === 0x0113)
        return "stun_alloc_error";
    if (stunType === 0x0011 || stunType === 0x0013)
        return "stun_indication";
    return "stun_unknown";
};
const appendRelayPacketLog = (direction, connection, packet) => {
    if (!RELAY_PACKET_LOG_PATH)
        return;
    const buffer = packet instanceof ArrayBuffer
        ? Buffer.from(new Uint8Array(packet))
        : Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
    appendFileSync(RELAY_PACKET_LOG_PATH, JSON.stringify({
        ts: new Date().toISOString(),
        direction,
        id: connection.info.id,
        relayId: connection.info.relayId,
        relayName: connection.info.name,
        ip: connection.info.ip,
        rtcPort: connection.info.port,
        voipPort: getVoipStackPort(connection.info),
        size: buffer.byteLength,
        hex: buffer.toString("hex"),
    }) + "\n");
};
export class RelayRtcTransport {
    config;
    callId;
    maxBufferedBytes;
    maxBufferedPackets;
    #relayInfoById = new Map();
    #connections = new Map();
    #closed = false;
    // Stanza-supplied ICE credentials (from <relay> ack/offer parsing).
    // WASM event-156 relay lists omit auth tokens and may use a different
    // port for the same relay IP, so exact ip:port merging misses; keep a
    // registry keyed by IP and by credential id to re-attach them.
    #credByIp = new Map();
    #credById = new Map();
    #credList = [];
    #totals = createEmptyStats();
    #wrtcPromise = null;
    constructor(config) {
        this.config = config;
        this.callId = config?.callId || "";
        this.maxBufferedBytes = Number(config?.maxRelayBufferedBytes ?? MAX_BUFFER_SIZE);
        this.maxBufferedPackets = Number(config?.maxRelayBufferedPackets ?? DEFAULT_MAX_BUFFERED_PACKETS);
    }
    #registerCred = (ip, credId, cred, keyVal) => {
        if (!cred) return;
        const entry = { ip, credId, cred, keyVal };
        if (ip) this.#credByIp.set(ip, entry);
        if (credId != null) this.#credById.set(String(credId), entry);
        if (!this.#credList.some(e => e.ip === ip && String(e.credId) === String(credId))) {
            this.#credList.push(entry);
        }
    };
    #lookupCred = (info) => {
        if (info.ip && this.#credByIp.has(info.ip)) return this.#credByIp.get(info.ip);
        if (info.authTokenId != null && this.#credById.has(String(info.authTokenId))) {
            return this.#credById.get(String(info.authTokenId));
        }
        if (this.#credList.length === 1) return this.#credList[0];
        return null;
    };
    updateRelayList = (update) => {
        if (this.#closed || !update || typeof update !== "object") return;
        // Tolerate camelCase variants of the WASM relay-list JSON fields.
        update = {
            ...update,
            relay_tokens: update.relay_tokens ?? update.relayTokens,
            auth_tokens: update.auth_tokens ?? update.authTokens,
            relay_key: update.relay_key ?? update.relayKey,
            enable_edgeray_dtls_active_mode: update.enable_edgeray_dtls_active_mode ?? update.enableEdgerayDtlsActiveMode,
        };
        const listShape = `${Object.keys(update).sort().join(",")}|relays=${update.relays?.length ?? "-"}|relayTokens=${update.relay_tokens?.length ?? "-"}|authTokens=${update.auth_tokens?.length ?? "-"}|relayKeys=${update.relays?.[0] ? Object.keys(update.relays[0]).sort().join(",") : "-"}`;
        if (!loggedCredentialShapes.has(listShape)) {
            loggedCredentialShapes.add(listShape);
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "relay_list_shape",
                direction: "internal",
                callId: this.callId,
                data: { shape: listShape }
            });
        }
        if (Array.isArray(update.relays) && update.relays.length > 0) {
            const nextInfoById = new Map();
            for (let relay of update.relays) {
                relay = {
                    ...relay,
                    relay_id: relay.relay_id ?? relay.relayId,
                    relay_name: relay.relay_name ?? relay.relayName,
                    token_id: relay.token_id ?? relay.tokenId,
                    auth_token_id: relay.auth_token_id ?? relay.authTokenId,
                };
                if (relay.token_id == null || relay.token_id < 0 ||
                    relay.token_id >= (update.relay_tokens ?? []).length) {
                    continue;
                }
                const authToken = update.auth_tokens && relay.auth_token_id != null && relay.auth_token_id >= 0
                    ? update.auth_tokens[relay.auth_token_id] ?? (update.auth_tokens.length === 1 ? update.auth_tokens[0] : undefined)
                    : undefined;
                for (const address of relay.addresses ?? []) {
                    if (address.protocol !== RELAY_PROTO_UDP)
                        continue;
                    if (address.ipv4 && address.port != null) {
                        const clientPort = (USE_ORIGINAL_RELAY_PORTS && address.port < 10000) ? address.port : TRUE_WEB_CLIENT_RELAY_PORT;
                        const id = getConnectionIdentifier(address.ipv4, clientPort);
                        const info = {
                            id,
                            relayId: relay.relay_id,
                            ip: address.ipv4,
                            port: clientPort,
                            originalPort: address.port,
                            isIPv6: false,
                            token: update.relay_tokens[relay.token_id],
                            tokenId: relay.token_id,
                            authToken,
                            authTokenId: relay.auth_token_id,
                            key: update.relay_key,
                            name: relay.relay_name,
                            enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true,
                        };
                        nextInfoById.set(id, info);
                        if (address.port !== clientPort) {
                            nextInfoById.set(getConnectionIdentifier(address.ipv4, address.port), info);
                        }
                    }
                    if (!DISABLE_IPV6 && address.ipv6 && address.port_v6 != null) {
                        const clientPort = (USE_ORIGINAL_RELAY_PORTS && address.port_v6 < 10000) ? address.port_v6 : TRUE_WEB_CLIENT_RELAY_PORT;
                        const id = getConnectionIdentifier(address.ipv6, clientPort);
                        const info = {
                            id,
                            relayId: relay.relay_id,
                            ip: address.ipv6,
                            port: clientPort,
                            originalPort: address.port_v6,
                            isIPv6: true,
                            token: update.relay_tokens[relay.token_id],
                            tokenId: relay.token_id,
                            authToken,
                            authTokenId: relay.auth_token_id,
                            key: update.relay_key,
                            name: relay.relay_name,
                            enableEdgerayDtlsActiveMode: update.enable_edgeray_dtls_active_mode === true,
                        };
                        nextInfoById.set(id, info);
                        if (address.port_v6 !== clientPort) {
                            nextInfoById.set(getConnectionIdentifier(address.ipv6, address.port_v6), info);
                        }
                    }
                }
            }
            // Merge stanza credentials into WASM infos by IP / credential id
            // (ports differ: stanza 3480 vs WASM 3478 for the same relay).
            let mergeHits = 0;
            const uniqueNext = [...new Set(nextInfoById.values())];
            for (const info of uniqueNext) {
                if (!info.authToken) {
                    const hit = this.#lookupCred(info);
                    if (hit) {
                        info.authToken = hit.cred;
                        if (info.authTokenId == null) info.authTokenId = hit.credId;
                        if (!info.key && hit.keyVal) info.key = hit.keyVal;
                        mergeHits++;
                    }
                }
            }
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "relay_cred_merge",
                direction: "internal",
                callId: this.callId,
                data: {
                    mergeHits,
                    total: uniqueNext.length,
                    credLens: uniqueNext.map(i => i.authToken ? (credentialBytes(i.authToken)?.length ?? String(i.authToken).length) : 0),
                    endpoints: uniqueNext.map(i => `${i.ip}:${i.port}:c${i.authTokenId ?? "-"}:${i.authToken ? 1 : 0}`).join(","),
                }
            });
            for (const [id, existing] of this.#relayInfoById) {
                if (nextInfoById.has(id)) continue;
                // Keep stanza endpoints that carry credentials or share an IP
                // with a WASM relay; closing them killed the only dials that
                // had a valid ICE ufrag.
                const keep = Boolean(existing.authToken) || uniqueNext.some(i => i.ip === existing.ip);
                if (!keep) this.#closeConnection(id);
            }
            for (const [id, info] of nextInfoById) {
                const existing = this.#relayInfoById.get(id);
                if (existing) {
                    if (!info.authToken && existing.authToken) info.authToken = existing.authToken;
                    if (info.authTokenId == null && existing.authTokenId != null) info.authTokenId = existing.authTokenId;
                    if (!info.key && existing.key) info.key = existing.key;
                    if (!info.token && existing.token) info.token = existing.token;
                }
                this.#relayInfoById.set(id, info);
            }
            const uniqueInfos = new Set(nextInfoById.values());
            for (const info of uniqueInfos) {
                this.#ensureConnectionWithAuth(info);
            }
            return;
        }

        // Event 156 from WASM: update credentials for existing relays without dropping connections
        const tokens = Array.isArray(update.relay_tokens) ? update.relay_tokens : [];
        const authTokens = Array.isArray(update.auth_tokens) ? update.auth_tokens : [];
        const key = update.relay_key;
        const activeMode = update.enable_edgeray_dtls_active_mode === true;

        for (const info of this.#relayInfoById.values()) {
            const idx = info.tokenId ?? info.relayId ?? 0;
            if (tokens[idx]) info.token = tokens[idx];
            const authIdx = info.authTokenId ?? idx;
            const tokenAuth = authTokens[authIdx] || (authTokens.length === 1 ? authTokens[0] : undefined);
            if (tokenAuth) info.authToken = tokenAuth;
            if (key) info.key = key;
            if (update.enable_edgeray_dtls_active_mode !== undefined) {
                info.enableEdgerayDtlsActiveMode = activeMode;
            }
        }

        for (const connection of this.#connections.values()) {
            const info = connection.info;
            if (!info) continue;
            const idx = info.tokenId ?? info.relayId ?? 0;
            if (tokens[idx]) info.token = tokens[idx];
            const authIdx = info.authTokenId ?? idx;
            const tokenAuth = authTokens[authIdx] || (authTokens.length === 1 ? authTokens[0] : undefined);
            if (tokenAuth) info.authToken = tokenAuth;
            if (key) info.key = key;
            if (update.enable_edgeray_dtls_active_mode !== undefined) {
                info.enableEdgerayDtlsActiveMode = activeMode;
            }
            if (connection.state === "none" || connection.state === "failed") {
                void this.#ensureConnection(info);
            }
        }
    };
    connectRelays = (endpoints) => {
        if (this.#closed || !Array.isArray(endpoints) || endpoints.length === 0) return;
        voipDiagnostics.log({
            level: "info",
            component: "RelayTransport",
            event: "connect_relays_invoked",
            direction: "outgoing",
            callId: this.callId,
            data: {
                count: endpoints.length,
                credCount: endpoints.filter(ep => ep.authToken).length,
                endpoints: endpoints.map(ep => `${ep.ip}:${ep.port}:c${ep.authTokenId ?? "-"}:${ep.authToken ? 1 : 0}`).join(",")
            }
        });
        const nextInfoById = new Map();
        for (const ep of endpoints) {
            if (!ep.ip || !ep.port) continue;
            const clientPort = (USE_ORIGINAL_RELAY_PORTS && ep.port < 10000) ? ep.port : TRUE_WEB_CLIENT_RELAY_PORT;
            const id = getConnectionIdentifier(ep.ip, clientPort);

            let token = undefined;
            if (ep.token) {
                if (Buffer.isBuffer(ep.token) || ep.token instanceof Uint8Array || Array.isArray(ep.token)) {
                    token = credentialBytes(ep.token);
                } else if (typeof ep.token === "string") {
                    try { token = Buffer.from(ep.token, "base64"); } catch { token = Buffer.from(ep.token); }
                }
            }

            let authToken = undefined;
            if (ep.authToken) {
                if (Buffer.isBuffer(ep.authToken) || ep.authToken instanceof Uint8Array || Array.isArray(ep.authToken)) {
                    authToken = credentialBytes(ep.authToken);
                } else if (typeof ep.authToken === "string") {
                    try { authToken = Buffer.from(ep.authToken, "base64"); } catch { authToken = Buffer.from(ep.authToken); }
                }
            }

            let key = undefined;
            if (ep.key) {
                if (Buffer.isBuffer(ep.key) || ep.key instanceof Uint8Array || Array.isArray(ep.key)) {
                    const keyBytes = credentialBytes(ep.key);
                    // Relay key is ASCII base64 text used verbatim as ICE pwd;
                    // encoding those bytes again yields a wrong 32-char pwd.
                    key = keyBytes && /^[A-Za-z0-9+/=_-]+$/.test(keyBytes.toString("utf8"))
                        ? keyBytes.toString("utf8")
                        : keyBytes;
                } else if (typeof ep.key === "string") {
                    if (/^[0-9a-fA-F]+$/.test(ep.key) && ep.key.length % 2 === 0 && ep.key.length >= 64) {
                        key = Buffer.from(ep.key, "hex");
                    } else {
                        try {
                            const b64 = Buffer.from(ep.key, "base64");
                            key = b64.length >= 16 ? b64 : Buffer.from(ep.key);
                        } catch {
                            key = Buffer.from(ep.key);
                        }
                    }
                }
            }

            const info = {
                id,
                relayId: ep.relayId ?? 0,
                ip: ep.ip,
                port: clientPort,
                originalPort: ep.port,
                isIPv6: ep.ip.includes(":"),
                token,
                tokenId: ep.tokenId,
                authToken,
                authTokenId: ep.authTokenId,
                isFna: Boolean(ep.isFna),
                key,
                name: ep.relayName || `${ep.ip}:${clientPort}`,
                enableEdgerayDtlsActiveMode: false,
            };
            nextInfoById.set(id, info);
            if (ep.port !== clientPort) {
                nextInfoById.set(getConnectionIdentifier(ep.ip, ep.port), info);
            }
        }
        for (const [id, info] of nextInfoById) {
            const existing = this.#relayInfoById.get(id);
            if (existing) {
                if (!info.authToken && existing.authToken) info.authToken = existing.authToken;
                if (!info.key && existing.key) info.key = existing.key;
                if (!info.token && existing.token) info.token = existing.token;
                if (info.tokenId == null && existing.tokenId != null) info.tokenId = existing.tokenId;
                if (info.authTokenId == null && existing.authTokenId != null) info.authTokenId = existing.authTokenId;
            }
            this.#relayInfoById.set(id, info);
        }
        const uniqueInfos = new Set(nextInfoById.values());
        for (const info of uniqueInfos) {
            if (info.authToken) this.#registerCred(info.ip, info.authTokenId, info.authToken, info.key);
        }
        // Attach credentials to already-known relays at the same IP on a
        // different port (e.g. WASM 3478 vs stanza 3480) and redial them.
        for (const existing of new Set(this.#relayInfoById.values())) {
            if (uniqueInfos.has(existing) || existing.authToken) continue;
            const hit = this.#lookupCred(existing);
            if (hit) {
                existing.authToken = hit.cred;
                if (existing.authTokenId == null) existing.authTokenId = hit.credId;
                if (!existing.key && hit.keyVal) existing.key = hit.keyVal;
                this.#ensureConnectionWithAuth(existing);
            }
        }
        for (const info of uniqueInfos) {
            this.#ensureConnectionWithAuth(info);
        }
    };
    // If a relay connection was started without an auth token (fallback ufrag,
    // which WhatsApp relays silently ignore) and one has now arrived, restart
    // that connection so ICE uses the real ufrag.
    #ensureConnectionWithAuth = (info) => {
        const connection = this.#connections.get(info.id);
        if (connection && info.authToken && !connection.usedAuthToken &&
            (connection.state === "connecting" || connection.state === "failed" ||
             (connection.state === "open" && connection.udpSocket))) {
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "relay_reconnect_with_auth",
                direction: "internal",
                callId: this.callId,
                data: { id: info.id, previousState: connection.state }
            });
            this.#closePeerObjects(connection);
            connection.state = "none";
            connection.connectPromise = null;
        }
        void this.#ensureConnection(info);
    };
    send = (packet, ip, port) => {
        if (this.#closed) return 0;
        const requestedId = getConnectionIdentifier(ip, port);
        const preferredPort = (USE_ORIGINAL_RELAY_PORTS && port < 10000) ? port : TRUE_WEB_CLIENT_RELAY_PORT;
        const candidateIds = [
            requestedId,
            getConnectionIdentifier(ip, preferredPort),
            getRelayLookupId(ip, TRUE_WEB_CLIENT_RELAY_PORT),
            getRelayLookupId(ip, FAUX_WEB_CLIENT_RELAY_PORT),
        ];
        let info;
        for (const candidateId of candidateIds) {
            info = this.#relayInfoById.get(candidateId);
            if (info)
                break;
        }
        if (!info) {
            if (DISABLE_IPV6 && ip.includes(":"))
                return 0;
            const earlyConnection = this.#getOrCreateEarlyConnection(ip, port);
            bufferPacket(earlyConnection, toArrayBuffer(packet));
            return packet.byteLength;
        }
        const connection = this.#getOrCreateConnection(info);
        const arrayBuffer = toArrayBuffer(packet);
        if (!connection.udpSocket && classifyRelayPacket(arrayBuffer) === "stun_alloc" &&
            connection.state === "open" &&
            connection.sentMedia &&
            Date.now() - connection.lastRxPacketTime > ICE_RESTART_IDLE_THRESHOLD_MS) {
            connection.packetBuffer = [];
            connection.bufferedBytes = 0;
            bufferPacket(connection, arrayBuffer);
            void this.#restartIce(connection);
            return packet.byteLength;
        }
        if (connection.state === "open" &&
            (connection.udpSocket || connection.dataChannel?.readyState === "open")) {
            if (!this.#sendBufferedPacket(connection, arrayBuffer)) {
                connection.stats.droppedPackets += 1;
            }
            return packet.byteLength;
        }
        bufferPacket(connection, arrayBuffer);
        void this.#ensureConnection(info);
        return packet.byteLength;
    };
    getStats = () => {
        let openConnections = 0;
        for (const connection of this.#connections.values()) {
            if (connection.state === "open")
                openConnections += 1;
        }
        return { ...this.#totals, openConnections };
    };
    closeAll = async () => {
        // Terminal: late WASM sendDataToRelay / relay-list updates after call
        // end must not reopen UDP sockets or data channels.
        this.#closed = true;
        for (const connection of this.#connections.values()) {
            if (connection.stats.sentPackets || connection.stats.receivedPackets) {
                voipDiagnostics.log({
                    level: "info",
                    component: "RelayTransport",
                    event: "relay_packet_summary",
                    direction: "internal",
                    callId: this.callId,
                    data: {
                        id: connection.info.id,
                        sent: connection.stats.sentPackets,
                        received: connection.stats.receivedPackets,
                        sentBytes: connection.stats.sentBytes,
                        receivedBytes: connection.stats.receivedBytes,
                        txKinds: JSON.stringify(connection.txKinds || {}),
                        rxKinds: JSON.stringify(connection.rxKinds || {})
                    }
                });
            }
        }
        for (const id of [...this.#connections.keys()])
            this.#closeConnection(id);
        this.#relayInfoById.clear();
        this.#credByIp.clear();
        this.#credById.clear();
        this.#credList = [];
    };
    // ─── private ──────────────────────────────────────────────────────────────
    #getOrCreateConnection = (info) => {
        const existing = this.#connections.get(info.id);
        if (existing) {
            existing.info = info;
            return existing;
        }
        const created = {
            info, state: "none", peerConnection: null, dataChannel: null, udpSocket: null,
            iceCandidate: null, packetBuffer: [], bufferedBytes: 0,
            maxBufferedBytes: this.maxBufferedBytes,
            maxBufferedPackets: this.maxBufferedPackets,
            connectPromise: null, connectionTimeout: null, iceStatsInterval: null,
            lastIceRttMs: null, hasReceivedFirstPacket: false,
            hasNonStunPacketSent: false, sentMedia: false, lastRxPacketTime: 0,
            isReconnecting: false, stats: createEmptyStats(), rxKinds: {}, txKinds: {},
        };
        this.#connections.set(info.id, created);
        defaultResourceManager.registerRelayConnection();
        return created;
    };
    #getOrCreateEarlyConnection = (ip, port) => {
        const id = getConnectionIdentifier(ip, port);
        const existing = this.#connections.get(id);
        if (existing)
            return existing;
        const placeholderInfo = {
            id, relayId: 0, ip, port, originalPort: port,
            isIPv6: ip.includes(":"), token: "", key: "",
            name: "early-packet", enableEdgerayDtlsActiveMode: false,
        };
        const created = {
            info: placeholderInfo, state: "none", peerConnection: null,
            dataChannel: null, udpSocket: null, iceCandidate: null, packetBuffer: [],
            bufferedBytes: 0,
            maxBufferedBytes: this.maxBufferedBytes,
            maxBufferedPackets: this.maxBufferedPackets,
            connectPromise: null, connectionTimeout: null,
            iceStatsInterval: null, lastIceRttMs: null,
            hasReceivedFirstPacket: false, hasNonStunPacketSent: false,
            sentMedia: false, lastRxPacketTime: 0, isReconnecting: false,
            stats: createEmptyStats(), rxKinds: {}, txKinds: {},
        };
        this.#connections.set(id, created);
        defaultResourceManager.registerRelayConnection();
        return created;
    };
    #ensureConnection = async (info) => {
        const connection = this.#getOrCreateConnection(info);
        if (connection.state === "open" || connection.state === "connecting") {
            return connection.connectPromise ?? Promise.resolve();
        }
        const promise = this.#connect(connection).catch(() => {});
        connection.connectPromise = promise;
        try {
            await promise;
        }
        catch (err) {
            if (connection.state !== "closed") {
                connection.state = "failed";
            }
        }
        finally {
            connection.connectPromise = null;
        }
    };
    #connect = async (connection) => {
        const useUdp = RELAY_TRANSPORT_MODE === "udp" ||
            (RELAY_TRANSPORT_MODE === "auto" && !connection.info.authToken);
        if (useUdp) {
            this.#connectUdp(connection);
            return;
        }
        const wrtcModule = await this.#loadWrtc();
        const { RTCPeerConnection } = wrtcModule;
        if (typeof RTCPeerConnection !== "function") {
            throw new Error("RTCPeerConnection unavailable from @roamhq/wrtc");
        }
        this.#closePeerObjects(connection);
        connection.state = "connecting";
        const pc = new RTCPeerConnection();
        const dc = pc.createDataChannel("pre-negotiated", {
            negotiated: true, id: 0, ordered: false, maxRetransmits: 0, priority: "high",
        });
        connection.peerConnection = pc;
        connection.dataChannel = dc;
        dc.binaryType = "arraybuffer";
        dc.onopen = () => {
            connection.state = "open";
            connection.isReconnecting = false;
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "data_channel_open",
                direction: "internal",
                callId: this.callId,
                data: { id: connection.info.id, ip: connection.info.ip, port: connection.info.port, name: connection.info.name }
            });
            if (connection.connectionTimeout) {
                clearTimeout(connection.connectionTimeout);
                connection.connectionTimeout = null;
            }
            this.#flushBufferedPackets(connection);
            this.#startIceRttPolling(connection);
        };
        dc.onclose = () => {
            if (connection.dataChannel !== dc) return;
            if (connection.state !== "failed")
                connection.state = "closed";
        };
        dc.onerror = (err) => {
            if (connection.dataChannel !== dc) return;
            connection.state = "failed";
            voipDiagnostics.log({
                level: "warn",
                component: "RelayTransport",
                event: "data_channel_error",
                direction: "internal",
                callId: this.callId,
                data: { id: connection.info.id, ip: connection.info.ip, port: connection.info.port, error: err?.message || String(err) }
            });
        };
        dc.onmessage = (event) => {
            this.#handleIncomingPacket(connection, event.data);
        };
        pc.onicecandidate = (event) => {
            if (event.candidate?.candidate && !connection.iceCandidate) {
                connection.iceCandidate = event.candidate.candidate;
            }
        };
        pc.oniceconnectionstatechange = () => {
            if (connection.peerConnection !== pc) return;
            voipDiagnostics.log({
                level: "debug",
                component: "RelayTransport",
                event: "ice_state_changed",
                direction: "internal",
                callId: this.callId,
                data: { id: connection.info.id, state: pc.iceConnectionState }
            });
            if (pc.iceConnectionState === "failed") {
                connection.state = "failed";
            }
        };
        connection.connectionTimeout = setTimeout(() => {
            if (connection.state === "connecting") {
                connection.state = "failed";
                voipDiagnostics.log({
                    level: "warn",
                    component: "RelayTransport",
                    event: "connection_timeout",
                    direction: "internal",
                    callId: this.callId,
                    data: { id: connection.info.id, ip: connection.info.ip, port: connection.info.port, name: connection.info.name }
                });
                this.#closePeerObjects(connection);
            }
        }, CONNECTION_TIMEOUT_MS);

        try {
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            const offer = await pc.createOffer();
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            await pc.setLocalDescription(offer);
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            connection.usedAuthToken = Boolean(connection.info.authToken);
            const remoteSdp = buildRemoteRelayAnswer(offer.sdp ?? "", {
                ...connection.info,
                port: getRtcConnectPort(connection.info),
            });
            await pc.setRemoteDescription({ type: "answer", sdp: remoteSdp });
        }
        catch (err) {
            if (connection.state === "closed" || pc.signalingState === "closed" || err?.name === "InvalidStateError") {
                return;
            }
            connection.state = "failed";
            voipDiagnostics.log({
                level: "warn",
                component: "RelayTransport",
                event: "connect_exception",
                direction: "internal",
                callId: this.callId,
                data: { id: connection.info.id, error: err?.message || String(err) }
            });
            this.#closePeerObjects(connection);
        }
    };
    // Native-style relay allocation: server issued relay token + key but no
    // auth token, so there is no ICE ufrag for a WebRTC datachannel. Send the
    // WASM stack's STUN allocate / media packets as raw UDP to the relay
    // endpoint (3478), the way native clients do.
    #connectUdp = (connection) => {
        this.#closePeerObjects(connection);
        const info = connection.info;
        const port = info.originalPort || info.port;
        const socket = dgram.createSocket(info.ip.includes(":") ? "udp6" : "udp4");
        connection.udpSocket = socket;
        connection.usedAuthToken = false;
        socket.on("message", (msg) => {
            if (!connection.hasReceivedFirstPacket) {
                voipDiagnostics.log({
                    level: "info",
                    component: "RelayTransport",
                    event: "udp_relay_first_rx",
                    direction: "incoming",
                    callId: this.callId,
                    data: { id: info.id, size: msg.byteLength, kind: classifyRelayPacket(msg) }
                });
            }
            this.#handleIncomingPacket(connection, msg);
        });
        socket.on("error", (err) => {
            voipDiagnostics.log({
                level: "warn",
                component: "RelayTransport",
                event: "udp_relay_error",
                direction: "internal",
                callId: this.callId,
                data: { id: info.id, error: err?.message || String(err) }
            });
            if (connection.state !== "closed")
                connection.state = "failed";
        });
        socket.bind(0, () => {
            if (connection.state === "closed" || connection.udpSocket !== socket)
                return;
            connection.state = "open";
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "udp_relay_open",
                direction: "internal",
                callId: this.callId,
                data: { id: info.id, ip: info.ip, port }
            });
            this.#flushBufferedPackets(connection);
        });
    };
    #restartIce = async (connection) => {
        if (connection.isReconnecting || !connection.hasNonStunPacketSent)
            return;
        const { RTCPeerConnection } = await this.#loadWrtc();
        if (typeof RTCPeerConnection !== "function")
            return;
        connection.isReconnecting = true;
        try {
            this.#closePeerObjects(connection);
            connection.state = "connecting";
            const pc = new RTCPeerConnection();
            const dc = pc.createDataChannel("pre-negotiated", {
                negotiated: true, id: 0, ordered: false, maxRetransmits: 0, priority: "high",
            });
            connection.peerConnection = pc;
            connection.dataChannel = dc;
            dc.binaryType = "arraybuffer";
            dc.onopen = () => {
                connection.state = "open";
                connection.isReconnecting = false;
                this.#flushBufferedPackets(connection);
                this.#startIceRttPolling(connection);
            };
            dc.onclose = () => { if (connection.state !== "failed")
                connection.state = "closed"; };
            dc.onerror = () => { connection.state = "failed"; };
            dc.onmessage = (event) => {
                this.#handleIncomingPacket(connection, event.data);
            };
            pc.onicecandidate = (event) => {
                if (event.candidate?.candidate && !connection.iceCandidate) {
                    connection.iceCandidate = event.candidate.candidate;
                }
            };
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            const offer = await pc.createOffer({ iceRestart: false });
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            let localSdp = offer.sdp ?? "";
            if (connection.iceCandidate) {
                localSdp = `${removeIceCandidates(localSdp)}a=${connection.iceCandidate}\r\na=end-of-candidates\r\n`;
            }
            await pc.setLocalDescription({ type: "offer", sdp: localSdp });
            if (connection.state === "closed" || connection.state === "failed" || pc.signalingState === "closed") {
                return;
            }
            const remoteSdp = buildRemoteRelayAnswer(localSdp, {
                ...connection.info,
                port: getRtcConnectPort(connection.info),
            });
            await pc.setRemoteDescription({ type: "answer", sdp: remoteSdp });
        }
        catch {
            if (connection.state !== "closed") {
                connection.state = "failed";
            }
        }
        finally {
            connection.isReconnecting = false;
        }
    };
    #handleIncomingPacket = (connection, raw) => {
        const packet = toUint8Array(raw);
        if (!packet)
            return;
        const rxKind = classifyRelayPacket(packet);
        connection.rxKinds = connection.rxKinds || {};
        connection.rxKinds[rxKind] = (connection.rxKinds[rxKind] || 0) + 1;
        if (rxKind === "non_stun" && connection.rxKinds.non_stun === 1) {
            voipDiagnostics.log({
                level: "info",
                component: "RelayTransport",
                event: "relay_first_media_rx",
                direction: "incoming",
                callId: this.callId,
                data: { id: connection.info.id, size: packet.byteLength }
            });
        }
        connection.stats.receivedPackets += 1;
        connection.stats.receivedBytes += packet.byteLength;
        connection.hasReceivedFirstPacket = true;
        connection.lastRxPacketTime = Date.now();
        this.#totals.receivedPackets += 1;
        this.#totals.receivedBytes += packet.byteLength;
        appendRelayPacketLog("recv", connection, packet);
        this.config.onTransportMessage(packet, connection.info.ip, getVoipStackPort(connection.info));
    };
    #flushBufferedPackets = (connection) => {
        while (connection.state === "open" &&
            (connection.udpSocket || connection.dataChannel?.readyState === "open") &&
            connection.packetBuffer.length > 0) {
            const packet = shiftPacket(connection);
            if (!packet)
                break;
            if (!this.#sendBufferedPacket(connection, packet)) {
                connection.stats.droppedPackets += 1;
                break;
            }
        }
    };
    #sendBufferedPacket = (connection, packet) => {
        try {
            if (connection.udpSocket) {
                const port = connection.info.originalPort || connection.info.port;
                connection.udpSocket.send(Buffer.from(new Uint8Array(packet)), port, connection.info.ip);
            }
            else {
                connection.dataChannel?.send(packet);
            }
            const txKind = classifyRelayPacket(packet);
            connection.txKinds = connection.txKinds || {};
            connection.txKinds[txKind] = (connection.txKinds[txKind] || 0) + 1;
            if (txKind === "non_stun") {
                connection.hasNonStunPacketSent = true;
                connection.sentMedia = true;
            }
            connection.stats.sentPackets += 1;
            connection.stats.sentBytes += packet.byteLength;
            this.#totals.sentPackets += 1;
            this.#totals.sentBytes += packet.byteLength;
            appendRelayPacketLog("send", connection, packet);
            return true;
        }
        catch {
            return false;
        }
    };
    #startIceRttPolling = (connection) => {
        this.#stopIceRttPolling(connection);
        const pc = connection.peerConnection;
        if (!pc || typeof pc.getStats !== "function" || !this.config.onIceRtt)
            return;
        const poll = async () => {
            const rttMs = await this.#readCurrentRoundTripTimeMs(pc);
            if (!connection.iceStatsInterval || !connection.peerConnection)
                return;
            if (rttMs == null || connection.lastIceRttMs === rttMs)
                return;
            connection.lastIceRttMs = rttMs;
            try {
                this.config.onIceRtt?.(rttMs, connection.info.ip, connection.info.port);
            } catch { }
        };
        void poll();
        connection.iceStatsInterval = setInterval(() => { void poll(); }, ICE_RTT_POLL_MS);
        connection.iceStatsInterval.unref?.();
    };
    #stopIceRttPolling = (connection) => {
        if (connection.iceStatsInterval) {
            clearInterval(connection.iceStatsInterval);
            connection.iceStatsInterval = null;
        }
        connection.lastIceRttMs = null;
    };
    #readCurrentRoundTripTimeMs = async (pc) => {
        try {
            const stats = await pc.getStats();
            const reports = stats && typeof stats.values === "function"
                ? Array.from(stats.values())
                : Array.isArray(stats) ? stats : Object.values(stats ?? {});
            if (!reports.length)
                return null;
            let selectedCandidatePairId = "";
            for (const report of reports) {
                if (report?.type === "transport" && typeof report.selectedCandidatePairId === "string") {
                    selectedCandidatePairId = report.selectedCandidatePairId;
                    break;
                }
            }
            const candidatePairs = reports.filter((r) => r?.type === "candidate-pair");
            const selectedPair = (selectedCandidatePairId && candidatePairs.find((r) => r?.id === selectedCandidatePairId)) ||
                candidatePairs.find((r) => r?.selected || r?.nominated) ||
                candidatePairs[0];
            const rttSeconds = typeof selectedPair?.currentRoundTripTime === "number"
                ? selectedPair.currentRoundTripTime
                : typeof selectedPair?.totalRoundTripTime === "number" &&
                    typeof selectedPair?.responsesReceived === "number" &&
                    selectedPair.responsesReceived > 0
                    ? selectedPair.totalRoundTripTime / selectedPair.responsesReceived
                    : null;
            if (rttSeconds == null || !Number.isFinite(rttSeconds) || rttSeconds <= 0)
                return null;
            return Math.max(1, Math.round(rttSeconds * 1000));
        }
        catch {
            return null;
        }
    };
    #closeConnection = (id) => {
        const connection = this.#connections.get(id);
        if (!connection)
            return;
        if (connection.connectionTimeout) {
            clearTimeout(connection.connectionTimeout);
            connection.connectionTimeout = null;
        }
        this.#closePeerObjects(connection);
        connection.state = "closed";
        connection.packetBuffer = [];
        connection.bufferedBytes = 0;
        this.#connections.delete(id);
        defaultResourceManager.unregisterRelayConnection();
    };
    #closePeerObjects = (connection) => {
        this.#stopIceRttPolling(connection);
        const oldDc = connection.dataChannel;
        const oldPc = connection.peerConnection;
        const oldUdp = connection.udpSocket;
        connection.dataChannel = null;
        connection.peerConnection = null;
        connection.udpSocket = null;
        if (oldUdp) {
            try { oldUdp.close(); } catch { }
        }
        if (oldDc) {
            oldDc.onopen = null;
            oldDc.onclose = null;
            oldDc.onerror = null;
            oldDc.onmessage = null;
            try { oldDc.close(); } catch { }
        }
        if (oldPc) {
            oldPc.oniceconnectionstatechange = null;
            oldPc.onicecandidate = null;
            oldPc.onsignalingstatechange = null;
            try { oldPc.close(); } catch { }
        }
    };
    #loadWrtc = () => {
        this.#wrtcPromise ??= import("@roamhq/wrtc").then((module) => (module.default ?? module)).catch((err) => {
            this.#wrtcPromise = null;
            throw new Error("VoIP calls require the optional '@roamhq/wrtc' dependency, which could not be loaded. Install it (and make sure its native binary matches your platform) to place or answer calls. Original error: " + (err?.message ?? err));
        });
        return this.#wrtcPromise;
    };
}
