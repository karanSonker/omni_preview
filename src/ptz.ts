import * as http from 'http';
import * as crypto from 'crypto';

/**
 * ONVIF PTZ control.
 *
 * Camera movement is not part of the RTSP protocol, so it is driven over the
 * ONVIF SOAP API (`ver20/ptz`) which Hikvision, Dahua/CP Plus, Axis, Bosch,
 * Reolink and most other IP cameras expose. Authentication is done with a
 * WS-Security UsernameToken digest, falling back to HTTP Digest when the
 * device insists on protecting the endpoint itself.
 *
 * Nothing here is mandatory: `detectPtz()` reports whether the device actually
 * offers PTZ so the UI can hide the controls instead of showing dead buttons.
 */

export interface PtzCredentials {
    host: string;
    username: string;
    password: string;
}

export interface CameraUrl extends PtzCredentials {
    /** Port from the RTSP URL, if present (used as an extra ONVIF probe target). */
    port?: number;
}

/**
 * Extracts host and credentials from an RTSP/RTMP URL.
 *
 * `new URL` percent-decodes nothing, so the password is decoded explicitly —
 * cameras commonly use `%` in passwords, which arrives as `%25` on the wire.
 */
export function parseCameraUrl(rawUrl: string): CameraUrl | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `rtsp://${trimmed}`;
    let parsed: URL;
    try {
        parsed = new URL(withScheme);
    } catch {
        return null;
    }
    if (!parsed.hostname) {
        return null;
    }
    const decode = (value: string): string => {
        try {
            return decodeURIComponent(value);
        } catch {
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

export interface PtzCapability {
    supported: boolean;
    /** Human-readable reason when `supported` is false. */
    reason?: string;
    /** Device service endpoint that answered. */
    deviceUrl?: string;
    /** XAddr of the PTZ service, when advertised. */
    ptzUrl?: string;
    /** Media profile used for PTZ commands. */
    profileToken?: string;
    /** URL used for media profile lookups. */
    mediaUrl?: string;
}

export interface PtzPreset {
    token: string;
    name: string;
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

export function xmlEscape(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/** Builds a WS-Security UsernameToken (PasswordDigest) header. */
function securityHeader(username: string, password: string): string {
    const nonce = crypto.randomBytes(16);
    const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const digest = crypto
        .createHash('sha1')
        .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(password, 'utf8')]))
        .digest('base64');

    return (
        `<Security s:mustUnderstand="1" xmlns="${NS.wss}">` +
        `<UsernameToken>` +
        `<Username>${xmlEscape(username)}</Username>` +
        `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>` +
        `<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</Nonce>` +
        `<Created xmlns="${NS.wsu}">${created}</Created>` +
        `</UsernameToken></Security>`
    );
}

function envelope(credentials: PtzCredentials, body: string): string {
    return (
        '<?xml version="1.0" encoding="UTF-8"?>' +
        `<s:Envelope xmlns:s="${NS.soap}">` +
        `<s:Header>${securityHeader(credentials.username, credentials.password)}</s:Header>` +
        `<s:Body>${body}</s:Body>` +
        `</s:Envelope>`
    );
}

interface HttpResult {
    status: number;
    body: string;
    headers: http.IncomingHttpHeaders;
}

function rawRequest(
    url: string,
    method: string,
    body: string | null,
    headers: Record<string, string>
): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const req = http.request(
            {
                hostname: target.hostname,
                port: target.port || 80,
                path: target.pathname + target.search,
                method,
                headers,
                timeout: REQUEST_TIMEOUT_MS
            },
            (res) => {
                let data = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    data += chunk;
                });
                res.on('end', () =>
                    resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers })
                );
            }
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        if (body !== null) {
            req.write(body);
        }
        req.end();
    });
}

/** Computes an HTTP Digest Authorization header value. */
function digestAuthorization(
    challenge: string,
    method: string,
    path: string,
    username: string,
    password: string
): string | null {
    const params: Record<string, string> = {};
    for (const match of challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) {
        params[match[1].toLowerCase()] = match[2] ?? match[3] ?? '';
    }
    const realm = params.realm;
    const nonce = params.nonce;
    if (!realm || !nonce) {
        return null;
    }
    const md5 = (value: string) => crypto.createHash('md5').update(value).digest('hex');
    const ha1 = md5(`${username}:${realm}:${password}`);
    const ha2 = md5(`${method}:${path}`);
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    const qop = params.qop ? params.qop.split(',')[0].trim() : '';
    const response = qop
        ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
        : md5(`${ha1}:${nonce}:${ha2}`);

    let header =
        `Digest username="${username}", realm="${realm}", nonce="${nonce}", ` +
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
async function soapRequest(
    url: string,
    action: string,
    body: string,
    credentials: PtzCredentials
): Promise<string> {
    const headers: Record<string, string> = {
        'Content-Type': `application/soap+xml; charset=utf-8; action="${action}"`,
        'Content-Length': String(Buffer.byteLength(body)),
        Connection: 'close'
    };

    let result = await rawRequest(url, 'POST', body, headers);
    if (result.status === 401) {
        const challenge = result.headers['www-authenticate'];
        if (typeof challenge === 'string') {
            const target = new URL(url);
            const authorization = digestAuthorization(
                challenge,
                'POST',
                target.pathname + target.search,
                credentials.username,
                credentials.password
            );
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
    const fault = firstMatch(
        result.body,
        /<[^>]*Reason>[\s\S]*?<[^>]*Text[^>]*>([^<]+)</i,
        /<[^>]*faultstring[^>]*>([^<]+)</i
    );
    if (fault || /<[^>]*Fault[\s>]/i.test(result.body)) {
        throw new Error(`ONVIF fault: ${fault ?? 'unspecified'}`);
    }
    return result.body;
}

function firstMatch(xml: string, ...patterns: RegExp[]): string | undefined {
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
export async function detectPtz(
    credentials: PtzCredentials,
    additionalPorts: number[] = []
): Promise<PtzCapability> {
    const ports = [...new Set([...additionalPorts, ...DEVICE_PORTS])];
    const attempts: string[] = [];

    for (const port of ports) {
        for (const path of DEVICE_PATHS) {
            const base = `http://${credentials.host}:${port}${path}`;
            let capabilities: string;
            try {
                capabilities = await soapRequest(
                    base,
                    ACTIONS.getCapabilities,
                    envelope(
                        credentials,
                        `<tds:GetCapabilities xmlns:tds="${NS.tds}">` +
                            `<tds:Category>All</tds:Category></tds:GetCapabilities>`
                    ),
                    credentials
                );
            } catch (err) {
                attempts.push(
                    `${port}${path}: ${err instanceof Error ? err.message : String(err)}`
                );
                continue;
            }

            if (!/Envelope/i.test(capabilities)) {
                attempts.push(`${port}${path}: not an ONVIF response`);
                continue;
            }

            const ptzUrl = firstMatch(
                capabilities,
                /<[^>]*PTZ[^>]*>\s*<[^>]*XAddr>([^<]+)</i,
                /XAddr>([^<]*ptz[^<]*)</i
            );

            if (!ptzUrl) {
                attempts.push(`${port}${path}: device has no PTZ service`);
                continue;
            }

            const mediaUrl = firstMatch(capabilities, /<[^>]*Media[^>]*>\s*<[^>]*XAddr>([^<]+)</i);

            const capability: PtzCapability = {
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
        reason:
            'no ONVIF PTZ service found on this camera. ' +
            (attempts.length ? `Tried: ${attempts.slice(0, 3).join('; ')}` : '')
    };
}

function absolutePtzUrl(xaddr: string, host: string, fallbackPort: number): string {
    const trimmed = xaddr.trim();
    if (/^https?:\/\//i.test(trimmed)) {
        return trimmed;
    }
    return `http://${host}:${fallbackPort}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}

async function resolveProfileToken(
    capability: PtzCapability,
    credentials: PtzCredentials
): Promise<string | undefined> {
    const mediaUrl = capability.mediaUrl ?? capability.deviceUrl;
    if (!mediaUrl) {
        return undefined;
    }
    try {
        const xml = await soapRequest(
            mediaUrl,
            ACTIONS.getProfiles,
            envelope(credentials, `<trt:GetProfiles xmlns:trt="${NS.trt}"/>`),
            credentials
        );
        return firstMatch(
            xml,
            /<[^>]*Profiles[^>]*token="([^"]+)"/i,
            /profiletoken="([^"]+)"/i
        );
    } catch {
        return undefined;
    }
}

/** Drives the camera's pan/tilt/zoom. All velocities are -1…1. */
export class PtzController {
    constructor(
        private readonly capability: PtzCapability,
        private readonly credentials: PtzCredentials
    ) {}

    public get profileToken(): string | undefined {
        return this.capability.profileToken;
    }

    public async move(pan: number, tilt: number, zoom: number): Promise<void> {
        const token = this.requireProfile();
        const velocity: string[] = [];
        if (pan !== 0 || tilt !== 0) {
            velocity.push(
                `<tt:PanTilt x="${clampVelocity(pan)}" y="${clampVelocity(tilt)}" ` +
                    `space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/VelocityGenericSpace"/>`
            );
        }
        if (zoom !== 0) {
            velocity.push(
                `<tt:Zoom x="${clampVelocity(zoom)}" ` +
                    `space="http://www.onvif.org/ver10/tptz/ZoomSpaces/VelocityGenericSpace"/>`
            );
        }
        if (!velocity.length) {
            return;
        }

        await soapRequest(
            this.requirePtzUrl(),
            ACTIONS.continuousMove,
            envelope(
                this.credentials,
                `<tptz:ContinuousMove xmlns:tptz="${NS.tptz}" xmlns:tt="${NS.tt}">` +
                    `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
                    `<tptz:Velocity>${velocity.join('')}</tptz:Velocity>` +
                    `</tptz:ContinuousMove>`
            ),
            this.credentials
        );
    }

    public async stop(): Promise<void> {
        const token = this.requireProfile();
        await soapRequest(
            this.requirePtzUrl(),
            ACTIONS.stop,
            envelope(
                this.credentials,
                `<tptz:Stop xmlns:tptz="${NS.tptz}">` +
                    `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
                    `<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom>` +
                    `</tptz:Stop>`
            ),
            this.credentials
        );
    }

    public async presets(): Promise<PtzPreset[]> {        const token = this.requireProfile();
        const xml = await soapRequest(
            this.requirePtzUrl(),
            ACTIONS.getPresets,
            envelope(
                this.credentials,
                `<tptz:GetPresets xmlns:tptz="${NS.tptz}">` +
                    `<tptz:ProfileToken>${xmlEscape(token)}</tptz:ProfileToken>` +
                    `</tptz:GetPresets>`
            ),
            this.credentials
        );

        const presets: PtzPreset[] = [];
        const re = /<[^>]*Preset\b[^>]*token="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*Preset>/gi;
        for (const match of xml.matchAll(re)) {
            const name = firstMatch(match[2], /<[^>]*Name>([^<]*)</i) ?? match[1];
            presets.push({ token: match[1], name });
        }
        return presets;
    }

    public async gotoPreset(token: string): Promise<void> {
        const profileToken = this.requireProfile();
        await soapRequest(
            this.requirePtzUrl(),
            ACTIONS.gotoPreset,
            envelope(
                this.credentials,
                `<tptz:GotoPreset xmlns:tptz="${NS.tptz}">` +
                    `<tptz:ProfileToken>${xmlEscape(profileToken)}</tptz:ProfileToken>` +
                    `<tptz:PresetToken>${xmlEscape(token)}</tptz:PresetToken>` +
                    `</tptz:GotoPreset>`
            ),
            this.credentials
        );
    }

    private requireProfile(): string {
        if (!this.capability.profileToken) {
            throw new Error('PTZ profile token unavailable');
        }
        return this.capability.profileToken;
    }

    private requirePtzUrl(): string {
        if (!this.capability.ptzUrl) {
            throw new Error('PTZ service URL unavailable');
        }
        return this.capability.ptzUrl;
    }
}

function clampVelocity(value: number): string {
    const clamped = Math.max(-1, Math.min(1, value));
    return clamped.toFixed(3);
}
