"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.PtzController = void 0;
exports.parseCameraUrl = parseCameraUrl;
exports.xmlEscape = xmlEscape;
exports.detectPtz = detectPtz;
const http = __importStar(require("http"));
const crypto = __importStar(require("crypto"));
/**
 * Extracts host and credentials from an RTSP/RTMP URL.
 *
 * `new URL` percent-decodes nothing, so the password is decoded explicitly —
 * cameras commonly use `%` in passwords, which arrives as `%25` on the wire.
 */
function parseCameraUrl(rawUrl) {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `rtsp://${trimmed}`;
    let parsed;
    try {
        parsed = new URL(withScheme);
    }
    catch {
        return null;
    }
    if (!parsed.hostname) {
        return null;
    }
    const decode = (value) => {
        try {
            return decodeURIComponent(value);
        }
        catch {
            return value;
        }
    };
    return {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : undefined,
        username: parsed.username ? decode(parsed.username) : '',
        password: parsed.password ? decode(parsed.password) : ''
    };
}
const DEVICE_PATHS = ['/onvif/device_service'];
const DEVICE_PORTS = [80, 8000, 2020, 8080, 88, 8001];
const NS = {
    soap: 'http://www.w3.org/2003/05/soap-envelope',
    wss: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd',
    wsu: 'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd',
    tds: 'http://www.onvif.org/ver10/device/wsdl',
    trt: 'http://www.onvif.org/ver10/media/wsdl',
    tptz: 'http://www.onvif.org/ver20/ptz/wsdl',
    tt: 'http://www.onvif.org/ver10/schema'
};
const ACTIONS = {
    getCapabilities: `${NS.tds}/GetCapabilities`,
    getServices: `${NS.tds}/GetServices`,
    getProfiles: `${NS.trt}/GetProfiles`,
    continuousMove: `${NS.tptz}/ContinuousMove`,
    stop: `${NS.tptz}/Stop`,
    getPresets: `${NS.tptz}/GetPresets`,
    gotoPreset: `${NS.tptz}/GotoPreset`
};
const REQUEST_TIMEOUT_MS = 6000;
function xmlEscape(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}
/** Builds a WS-Security UsernameToken (PasswordDigest) header. */
function securityHeader(username, password) {
    const nonce = crypto.randomBytes(16);
    const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const digest = crypto
        .createHash('sha1')
        .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(password, 'utf8')]))
        .digest('base64');
    return (`<Security s:mustUnderstand="1" xmlns="${NS.wss}">` +
        `<UsernameToken>` +
        `<Username>${xmlEscape(username)}</Username>` +
        `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>` +
        `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>` +
        `<Created xmlns="${NS.wsu}">${created}</Created>` +
        `</UsernameToken></Security>`);
}
function envelope(credentials, body) {
    return ('<?xml version="1.0" encoding="UTF-8"?>' +
        `<s:Envelope xmlns:s="${NS.soap}">` +
        `<s:Header>${securityHeader(credentials.username, credentials.password)}</s:Header>` +
        `<s:Body>${body}</s:Body>` +
        `</s:Envelope>`);
}
function rawRequest(url, method, body, headers) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const req = http.request({
            hostname: target.hostname,
            port: target.port || 80,
            path: target.pathname + target.search,
            method,
            headers,
            timeout: REQUEST_TIMEOUT_MS
        }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                data += chunk;
            });
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        if (body !== null) {
            req.write(body);
        }
        req.end();
    });
}
/** Computes an HTTP Digest Authorization header value. */
function digestAuthorization(challenge, method, path, username, password) {
    const params = {};
    for (const match of challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) {
        params[match[1].toLowerCase()] = match[2] ?? match[3] ?? '';
    }
    const realm = params.realm;
    const nonce = params.nonce;
    if (!realm || !nonce) {
        return null;
    }
    const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');
    const ha1 = md5(`${username}:${realm}:${password}`);
    const ha2 = md5(`${method}:${path}`);
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    const qop = params.qop ? params.qop.split(',')[0].trim() : '';
    const response = qop
        ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
        : md5(`${ha1}:${nonce}:${ha2}`);
    let header = `Digest username="${username}", realm="${realm}", nonce="${nonce}", ` +
        `uri="${path}", response="${response}"`;
    if (params.opaque) {
        header += `, opaque="${params.opaque}"`;
    }
    if (qop) {
        header += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
    }
    return header;
}
/**
 * POSTs a SOAP action, retrying with HTTP Digest when the endpoint itself is
 * protected (some devices do both WSSE and Digest).
 */
async function soapRequest(url, action, body, credentials) {
    const headers = {
        'Content-Type': `application/soap+xml; charset=utf-8; action="${action}"`,
        'Content-Length': String(Buffer.byteLength(body)),
        Connection: 'close'
    };
    let result = await rawRequest(url, 'POST', body, headers);
    if (result.status === 401) {
        const challenge = result.headers['www-authenticate'];
        if (typeof challenge === 'string') {
            const target = new URL(url);
            const authorization = digestAuthorization(challenge, 'POST', target.pathname + target.search, credentials.username, credentials.password);
            if (authorization) {
                result = await rawRequest(url, 'POST', body, {
                    ...headers,
                    Authorization: authorization
                });
            }
        }
    }
    if (result.status >= 400) {
        throw new Error(`ONVIF request failed with HTTP ${result.status}`);
    }
    // Some devices answer 200 with a SOAP Fault inside the body.
    const fault = firstMatch(result.body, /<[^>]*Reason>[\s\S]*?<[^>]*Text[^>]*>([^<]+)</i, /<[^>]*faultstring[^>]*>([^<]+)</i);
    if (fault || /<[^>]*Fault[\s>]/i.test(result.body)) {
        throw new Error(`ONVIF fault: ${fault ?? 'unspecified'}`);
    }
    return result.body;
}
function firstMatch(xml, ...patterns) {
    for (const pattern of patterns) {
        const match = xml.match(pattern);
        if (match && match[1]) {
            return match[1].trim();
        }
    }
    return undefined;
}
/**
 * Finds an ONVIF endpoint on the camera and reports whether it can pan, tilt
 * or zoom. Probes the RTSP host on the usual ONVIF ports.
 */
async function detectPtz(credentials, additionalPorts = []) {
    const ports = [...new Set([...additionalPorts, ...DEVICE_PORTS])];
    const attempts = [];
    for (const port of ports) {
        for (const path of DEVICE_PATHS) {
            const base = `http://${credentials.host}:${port}${path}`;
            let capabilities;
            try {
                capabilities = await soapRequest(base, ACTIONS.getCapabilities, envelope(credentials, `<tds:GetCapabilities xmlns:tds="${NS.tds}">` +
                    `<tds:Category>All</tds:Category></tds:GetCapabilities>`), credentials);
            }
            catch (err) {
                attempts.push(`${port}${path}: ${err instanceof Error ? err.message : String(err)}`);
                continue;
            }
            if (!/Envelope/i.test(capabilities)) {
                attempts.push(`${port}${path}: not an ONVIF response`);
                continue;
            }
            const ptzUrl = firstMatch(capabilities, /<[^>]*PTZ[^>]*>\s*<[^>]*XAddr>([^<]+)</i, /XAddr>([^<]*ptz[^<]*)</i);
            if (!ptzUrl) {
                attempts.push(`${port}${path}: device has no PTZ service`);
                continue;
            }
            const mediaUrl = firstMatch(capabilities, /<[^>]*Media[^>]*>\s*<[^>]*XAddr>([^<]+)</i);
            const capability = {
                supported: true,
                deviceUrl: base,
                ptzUrl: absolutePtzUrl(ptzUrl, credentials.host, port),
                mediaUrl: mediaUrl ? absolutePtzUrl(mediaUrl, credentials.host, port) : undefined
            };
            const profileToken = await resolveProfileToken(capability, credentials);
            if (!profileToken) {
                return {
                    ...capability,
                    supported: false,
                    reason: 'the device advertises PTZ but exposed no usable media profile'
                };
            }
            capability.profileToken = profileToken;
            return capability;
        }
    }
    return {
        supported: false,
        reason: 'no ONVIF PTZ service found on this camera. ' +
            (attempts.length ? `Tried: ${attempts.slice(0, 3).join('; ')}` : '')
    };
}
function absolutePtzUrl(xaddr, host, fallbackPort) {
    const trimmed = xaddr.trim();
    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed;
    }
    return `http://${host}:${fallbackPort}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}
async function resolveProfileToken(capability, credentials) {
    const mediaUrl = capability.mediaUrl ?? capability.deviceUrl;
    if (!mediaUrl) {
        return undefined;
    }
    try {
        const xml = await soapRequest(mediaUrl, ACTIONS.getProfiles, envelope(credentials, `<trt:GetProfiles xmlns:trt="${NS.trt}"/>`), credentials);
        return firstMatch(xml, /<[^>]*Profiles[^>]*token="([^"]+)"/i, /profiletoken="([^"]+)"/i);
    }
    catch {
        return undefined;
    }
}
/** Drives the camera's pan/tilt/zoom. All velocities are -1…1. */
class PtzController {
    constructor(capability, credentials) {
        this.capability = capability;
        this.credentials = credentials;
    }
    get profileToken() {
        return this.capability.profileToken;
    }
    async move(pan, tilt, zoom) {
        const token = this.requireProfile();
        const velocity = [];
        if (pan !== 0 || tilt !== 0) {
            velocity.push(`<tt:PanTilt x="${clampVelocity(pan)}" y="${clampVelocity(tilt)}" ` +
                `space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace"/>`);
        }
        if (zoom !== 0) {
            velocity.push(`<tt:Zoom x="${clampVelocity(zoom)}" ` +
                `space="http://www.onvif.org/ver10/tptz/ZoomSpaces/VelocityGenericSpace"/>`);
        }
        if (!velocity.length) {
            return;
        }
        await soapRequest(this.requirePtzUrl(), ACTIONS.continuousMove, envelope(this.credentials, `<tptz:ContinuousMove xmlns:tptz="${NS.tptz}" xmlns:tt="${NS.tt}">` +
            `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
            `<tptz:Velocity>${velocity.join('')}</tptz:Velocity>` +
            `</tptz:ContinuousMove>`), this.credentials);
    }
    async stop() {
        const token = this.requireProfile();
        await soapRequest(this.requirePtzUrl(), ACTIONS.stop, envelope(this.credentials, `<tptz:Stop xmlns:tptz="${NS.tptz}">` +
            `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
            `<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom>` +
            `</tptz:Stop>`), this.credentials);
    }
    async presets() {
        const token = this.requireProfile();
        const xml = await soapRequest(this.requirePtzUrl(), ACTIONS.getPresets, envelope(this.credentials, `<tptz:GetPresets xmlns:tptz="${NS.tptz}">` +
            `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
            `</tptz:GetPresets>`), this.credentials);
        const presets = [];
        const re = /<[^>]*Preset\b[^>]*token="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*Preset>/gi;
        for (const match of xml.matchAll(re)) {
            const name = firstMatch(match[2], /<[^>]*Name>([^<]*)</i) ?? match[1];
            presets.push({ token: match[1], name });
        }
        return presets;
    }
    async gotoPreset(token) {
        const profileToken = this.requireProfile();
        await soapRequest(this.requirePtzUrl(), ACTIONS.gotoPreset, envelope(this.credentials, `<tptz:GotoPreset xmlns:tptz="${NS.tptz}">` +
            `<tptz:ProfileToken>${xmlEscape(profileToken)}</tptz:ProfileToken>` +
            `<tptz:PresetToken>${xmlEscape(token)}</tptz:PresetToken>` +
            `</tptz:GotoPreset>`), this.credentials);
    }
    requireProfile() {
        if (!this.capability.profileToken) {
            throw new Error('PTZ profile token unavailable');
        }
        return this.capability.profileToken;
    }
    requirePtzUrl() {
        if (!this.capability.ptzUrl) {
            throw new Error('PTZ service URL unavailable');
        }
        return this.capability.ptzUrl;
    }
}
exports.PtzController = PtzController;
function clampVelocity(value) {
    const clamped = Math.max(-1, Math.min(1, value));
    return clamped.toFixed(3);
}
//# sourceMappingURL=ptz.js.map