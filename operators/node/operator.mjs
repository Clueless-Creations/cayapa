import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const BODY_LIMIT = 98304;
const PAYLOAD_LIMIT = 65536;
const HEADER_LIMIT = 16384;
const RESPONSE_LIMIT = 65536;
const DEADLINE_MS = 10000;
const CONNECTION_LIMIT = 128;
const MESSAGE_PATH = '/cayapa/v0.3/messages';
const DELEGATION_PATH = '/cayapa/v0.3/delegations/revoke';
const ADMISSION_PATH = '/cayapa/v0.3/admissions/revoke';
const CAPABILITIES_PATH = '/cayapa/v0.3/capabilities';
const MUTATION_PATHS = new Set([MESSAGE_PATH, DELEGATION_PATH, ADMISSION_PATH]);
const MESSAGE_FIELDS = ['specversion', 'type', 'source', 'id', 'datacontenttype', 'data_base64', 'cayapaowner', 'cayapato', 'cayapaprofile', 'cayapaexpires'];
const PROTECTED_HEADERS = new Set(['host', 'content-type', 'content-length', 'content-digest', 'signature-input', 'signature', 'cayapa-delegation']);
const REFUSALS = Object.freeze({ invalid: 400, unauthorized: 401, not_admitted: 403, conflict: 409, replay: 409, expired: 410, too_large: 413, unsupported_media_type: 415, unsupported_profile: 422, capacity: 429 });
const CAPABILITIES = Object.freeze({ coreVersion: '0.3', profiles: ['direct/0.3'], bindings: ['http-message/0.3'], security: ['http-signatures/0.3'], limits: { maxBodyBytes: BODY_LIMIT, maxPayloadBytes: PAYLOAD_LIMIT, maxMessageLifetimeSeconds: 86400, maxDelegationLifetimeSeconds: 900, maxSignatureLifetimeSeconds: 60 } });
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[ !#-\\[\\]-~]|\\\\[ -~])*"';
const MEDIA_TYPE = new RegExp('^' + TOKEN + '/' + TOKEN + '(?: *; *(?:' + TOKEN + '=(?:' + TOKEN + '|' + QUOTED + '))?)*$');
const PCHAR = "(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})";
const PATH_CHARS = new RegExp('^(?:' + PCHAR + '|/)*$');
const QUERY_CHARS = new RegExp('^(?:' + PCHAR + '|[/?])*$');
const REG_NAME = /^(?:[A-Za-z0-9._~!$&'()*+,;=-]|%[0-9A-Fa-f]{2})*$/;
const USER_INFO = /^(?:[A-Za-z0-9._~!$&'()*+,;=:-]|%[0-9A-Fa-f]{2})*$/;

class Refusal extends Error {
  constructor(code, status = REFUSALS[code]) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function requireValue(condition, code = 'invalid') {
  if (!condition) throw new Refusal(code);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactFields(value, names) {
  return isRecord(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function isSafeTime(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasValidUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      index += 1;
      const following = value.charCodeAt(index);
      if (!(following >= 0xdc00 && following <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function strictJson(bytes, integerNumbers = false) {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  requireValue(source.charCodeAt(0) !== 0xfeff);
  let offset = 0;
  function whitespace() {
    while (offset < source.length && /[ \t\r\n]/.test(source[offset])) offset += 1;
  }
  function string() {
    const start = offset;
    requireValue(source[offset] === '"');
    offset += 1;
    let escaped = false;
    while (offset < source.length) {
      const character = source[offset++];
      if (!escaped && character === '"') {
        const result = JSON.parse(source.slice(start, offset));
        requireValue(hasValidUnicode(result));
        return result;
      }
      if (!escaped && character === '\\') escaped = true;
      else escaped = false;
    }
    throw new Refusal('invalid');
  }
  function value(depth) {
    requireValue(depth <= 32);
    whitespace();
    const character = source[offset];
    if (character === '"') return string();
    if (character === '{') {
      offset += 1;
      whitespace();
      const result = Object.create(null);
      if (source[offset] === '}') {
        offset += 1;
        return result;
      }
      while (true) {
        whitespace();
        const name = string();
        requireValue(!Object.hasOwn(result, name));
        whitespace();
        requireValue(source[offset++] === ':');
        result[name] = value(depth + 1);
        whitespace();
        const separator = source[offset++];
        if (separator === '}') return result;
        requireValue(separator === ',');
      }
    }
    if (character === '[') {
      offset += 1;
      whitespace();
      const result = [];
      if (source[offset] === ']') {
        offset += 1;
        return result;
      }
      while (true) {
        result.push(value(depth + 1));
        whitespace();
        const separator = source[offset++];
        if (separator === ']') return result;
        requireValue(separator === ',');
      }
    }
    for (const [literal, result] of [['true', true], ['false', false], ['null', null]]) {
      if (source.startsWith(literal, offset)) {
        offset += literal.length;
        return result;
      }
    }
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(offset));
    requireValue(match !== null);
    if (integerNumbers) requireValue(/^(?:0|[1-9][0-9]*)$/.test(match[0]));
    offset += match[0].length;
    const result = Number(match[0]);
    requireValue(Number.isFinite(result));
    return result;
  }
  const result = value(0);
  whitespace();
  requireValue(offset === source.length);
  return result;
}

function decodeBase64(value, url = false) {
  requireValue(typeof value === 'string');
  requireValue(url ? /^[A-Za-z0-9_-]+$/.test(value) : /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value));
  const bytes = Buffer.from(value, url ? 'base64url' : 'base64');
  requireValue(bytes.toString(url ? 'base64url' : 'base64') === value);
  return bytes;
}

function validUri(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^[a-z][a-z0-9+.-]*:[!-~]+$/.test(value) || /["\\]/.test(value)) return false;
  const match = /^([a-z][a-z0-9+.-]*):([^?#]*)(?:\?([^#]*))?(?:#([^#]*))?$/.exec(value);
  if (!match || !QUERY_CHARS.test(match[3] ?? '') || !QUERY_CHARS.test(match[4] ?? '')) return false;
  let hierarchy = match[2];
  if (hierarchy.startsWith('//')) {
    const slash = hierarchy.indexOf('/', 2);
    const authority = hierarchy.slice(2, slash === -1 ? hierarchy.length : slash);
    hierarchy = slash === -1 ? '' : hierarchy.slice(slash);
    const at = authority.indexOf('@');
    if (at !== -1 && (!USER_INFO.test(authority.slice(0, at)) || authority.indexOf('@', at + 1) !== -1)) return false;
    const hostPort = authority.slice(at + 1);
    if (hostPort.startsWith('[')) {
      const close = hostPort.indexOf(']');
      if (close === -1 || !/^(?::[0-9]*)?$/.test(hostPort.slice(close + 1))) return false;
      const host = hostPort.slice(1, close);
      if (!(isIP(host) === 6 && /^[0-9A-Fa-f:.]+$/.test(host)) && !/^v[0-9a-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+$/i.test(host)) return false;
    } else {
      const parts = hostPort.split(':');
      if (parts.length > 2 || !REG_NAME.test(parts[0]) || (parts.length === 2 && !/^[0-9]*$/.test(parts[1]))) return false;
    }
  }
  return PATH_CHARS.test(hierarchy);
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{1,128}$/.test(value);
}

function validMediaType(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 255 && /^[ -~]+$/.test(value) && MEDIA_TYPE.test(value);
}

function expirySeconds(value) {
  requireValue(typeof value === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(value));
  const milliseconds = Date.parse(value);
  requireValue(Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value.slice(0, -1) + '.000Z');
  return milliseconds / 1000;
}

function parseOrigin(value) {
  requireValue(typeof value === 'string');
  const match = /^https:\/\/([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/.exec(value);
  requireValue(match !== null);
  const hostname = match[1];
  const port = match[2] === undefined ? 443 : Number(match[2]);
  requireValue(port <= 65535 && (match[2] === undefined || port !== 443) && hostname.length <= 253);
  requireValue(hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
  if (/^[0-9.]+$/.test(hostname)) {
    requireValue(hostname.split('.').length === 4 && hostname.split('.').every(part => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255));
  }
  const parsed = new URL(value);
  requireValue(parsed.origin === value && parsed.hostname === hostname);
  return { origin: value, authority: value.slice(8), hostname, port };
}

function parseEndpoint(value) {
  requireValue(typeof value === 'string');
  const slash = value.indexOf('/', 8);
  requireValue(slash !== -1);
  const origin = parseOrigin(value.slice(0, slash));
  const requestPath = value.slice(slash);
  requireValue(MUTATION_PATHS.has(requestPath));
  return { ...origin, requestPath, endpoint: value, delivery: requestPath === MESSAGE_PATH };
}

function parseMessage(bytes) {
  const event = strictJson(bytes);
  requireValue(hasExactFields(event, MESSAGE_FIELDS) && MESSAGE_FIELDS.every(name => typeof event[name] === 'string'));
  requireValue(event.cayapaprofile === 'direct/0.3', 'unsupported_profile');
  requireValue(event.specversion === '1.0' && event.type === 'dev.cayapa.message');
  requireValue(validUri(event.source) && validUri(event.cayapaowner) && validUri(event.cayapato) && validId(event.id) && validMediaType(event.datacontenttype));
  requireValue(event.data_base64.length <= 87384, 'too_large');
  requireValue(decodeBase64(event.data_base64).length <= PAYLOAD_LIMIT, 'too_large');
  return { event, expiresAt: expirySeconds(event.cayapaexpires) };
}

function parseControl(bytes, requestPath) {
  const control = strictJson(bytes);
  const targetName = requestPath === DELEGATION_PATH ? 'delegation_jti' : 'admission_id';
  const names = ['issuer', 'audience', targetName, 'request_id'];
  requireValue(hasExactFields(control, names) && names.every(name => typeof control[name] === 'string'));
  requireValue(validUri(control.issuer) && validUri(control.audience) && validId(control[targetName]) && validId(control.request_id));
  return { control, targetName };
}

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest();
}

function contentDigest(bytes) {
  return 'sha-256=:' + digest(bytes).toString('base64') + ':';
}

function publicBytes(key) {
  requireValue(key.asymmetricKeyType === 'ed25519', 'unauthorized');
  return key.export({ format: 'jwk' }).x;
}

function coveredComponents(delivery) {
  return '("@method" "@target-uri" "content-type" "content-digest"' + (delivery ? ' "cayapa-delegation"' : '') + ')';
}

function signatureInput(delivery, values) {
  return 'sig1=' + coveredComponents(delivery) + ';created=' + values.created + ';expires=' + values.expires + ';nonce="' + values.nonce + '";keyid="' + values.keyId + '";alg="ed25519";tag="' + (delivery ? 'cayapa-delivery-0.3' : 'cayapa-control-0.3') + '"';
}

function signatureBase(target, contentType, digestValue, delegation, input) {
  const lines = ['"@method": POST', '"@target-uri": ' + target, '"content-type": ' + contentType, '"content-digest": ' + digestValue];
  if (delegation !== undefined) lines.push('"cayapa-delegation": ' + delegation);
  lines.push('"@signature-params": ' + input.slice(5));
  return lines.join('\n');
}

function parseSignatureInput(input, delivery) {
  requireValue(typeof input === 'string', 'unauthorized');
  const prefix = 'sig1=' + coveredComponents(delivery) + ';created=';
  requireValue(input.startsWith(prefix), 'unauthorized');
  const rest = input.slice(prefix.length);
  const match = /^(0|[1-9][0-9]*);expires=(0|[1-9][0-9]*);nonce="([0-9a-f]{32})";keyid="([^"\\\r\n]+)";alg="ed25519";tag="(cayapa-delivery-0\.3|cayapa-control-0\.3)"$/.exec(rest);
  requireValue(match !== null && match[5] === (delivery ? 'cayapa-delivery-0.3' : 'cayapa-control-0.3'), 'unauthorized');
  const result = { created: Number(match[1]), expires: Number(match[2]), nonce: match[3], keyId: match[4] };
  requireValue(isSafeTime(result.created) && isSafeTime(result.expires) && validUri(result.keyId), 'unauthorized');
  requireValue(signatureInput(delivery, result) === input, 'unauthorized');
  return result;
}

function verifySignatureTime(signature, now, delegation) {
  requireValue(signature.created <= now + 30 && signature.created < signature.expires && signature.expires - signature.created <= 60 && now < signature.expires, 'unauthorized');
  if (delegation) requireValue(signature.expires <= delegation.exp, 'unauthorized');
}

function verifyDelegationTime(claims, now) {
  requireValue(isSafeTime(claims.iat) && isSafeTime(claims.nbf) && isSafeTime(claims.exp), 'unauthorized');
  requireValue(claims.iat <= claims.nbf && claims.nbf < claims.exp && claims.exp - claims.iat <= 900 && claims.iat <= now + 30 && claims.nbf <= now && now < claims.exp, 'unauthorized');
}

function tuple(...values) {
  return JSON.stringify(values);
}

function verifyDelegation(token, pins) {
  try {
    requireValue(typeof token === 'string' && token.length <= 8192 && /^[!-~]+$/.test(token));
    const segments = token.split('.');
    requireValue(segments.length === 3);
    const header = strictJson(decodeBase64(segments[0], true), true);
    const claims = strictJson(decodeBase64(segments[1], true), true);
    const proof = decodeBase64(segments[2], true);
    requireValue(proof.length === 64 && hasExactFields(header, ['typ', 'alg', 'kid']) && header.typ === 'cayapa-delegation+jwt' && header.alg === 'Ed25519' && validUri(header.kid));
    requireValue(hasExactFields(claims, ['iss', 'sub', 'aud', 'iat', 'nbf', 'exp', 'jti', 'scope', 'cnf']));
    requireValue(validUri(claims.iss) && validUri(claims.sub) && validUri(claims.aud) && validId(claims.jti) && claims.scope === 'cayapa:deliver');
    requireValue(hasExactFields(claims.cnf, ['jwk']) && hasExactFields(claims.cnf.jwk, ['kty', 'crv', 'x', 'kid']));
    const jwk = claims.cnf.jwk;
    requireValue(jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && validUri(jwk.kid) && decodeBase64(jwk.x, true).length === 32);
    const pin = pins.get(tuple(claims.iss, header.kid));
    requireValue(pin !== undefined && ![...pins.values()].some(ownerKey => publicBytes(ownerKey) === jwk.x));
    requireValue(crypto.verify(null, Buffer.from(segments[0] + '.' + segments[1], 'ascii'), pin, proof));
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    return { claims, key, ownerKeyId: header.kid, ownerPublicBytes: publicBytes(pin), publicBytes: publicBytes(key) };
  } catch {
    throw new Refusal('unauthorized');
  }
}

function readBoundedFile(filename, limit) {
  const descriptor = fs.openSync(filename, 'r');
  try {
    requireValue(fs.fstatSync(descriptor).isFile() && fs.fstatSync(descriptor).size <= limit);
    const result = fs.readFileSync(descriptor);
    requireValue(result.length <= limit);
    return result;
  } finally {
    fs.closeSync(descriptor);
  }
}

function validateAdmission(admission) {
  requireValue(hasExactFields(admission, ['id', 'owner', 'actor', 'recipient', 'scope', 'notBefore', 'expiresAt', 'active']));
  requireValue(validId(admission.id) && validUri(admission.owner) && validUri(admission.actor) && validUri(admission.recipient) && admission.scope === 'cayapa:deliver');
  requireValue(isSafeTime(admission.notBefore) && isSafeTime(admission.expiresAt) && admission.notBefore < admission.expiresAt && typeof admission.active === 'boolean');
}

function readConfiguration(filename, command) {
  requireValue(path.isAbsolute(filename));
  const config = strictJson(readBoundedFile(filename, 1048576));
  requireValue(isRecord(config));
  if (command === 'request') {
    requireValue(typeof config.clientCaFile === 'string' && path.isAbsolute(config.clientCaFile));
    return config;
  }
  config.endpointOrigin = parseOrigin(config.origin);
  requireValue(isRecord(config.recipient) && validUri(config.recipient.actor) && validUri(config.recipient.owner));
  requireValue(typeof config.statePath === 'string' && path.isAbsolute(config.statePath));
  config.limits = { nonces: 4096, messages: 4096, controls: 4096, ...(config.limits ?? {}) };
  requireValue(['nonces', 'messages', 'controls'].every(name => isSafeTime(config.limits[name]) && config.limits[name] > 0));
  if (command === 'inspect') return config;
  requireValue(isSafeTime(config.port) && config.port > 0 && config.port <= 65535 && config.port === config.endpointOrigin.port);
  requireValue(typeof config.listenHost === 'string' && config.listenHost.length > 0);
  for (const name of ['tlsCertificateFile', 'tlsPrivateKeyFile']) requireValue(typeof config[name] === 'string' && path.isAbsolute(config[name]));
  requireValue(Array.isArray(config.trustedOwners) && Array.isArray(config.admissions));
  requireValue(config.testMode === undefined || typeof config.testMode === 'boolean');
  if (config.testMode && config.faultFile !== undefined) requireValue(typeof config.faultFile === 'string' && path.isAbsolute(config.faultFile));
  const admissionIds = new Set();
  for (const admission of config.admissions) {
    validateAdmission(admission);
    requireValue(!admissionIds.has(admission.id));
    admissionIds.add(admission.id);
  }
  config.pins = new Map();
  for (const owner of config.trustedOwners) {
    requireValue(hasExactFields(owner, ['owner', 'keyId', 'publicKeyFile']) && validUri(owner.owner) && validUri(owner.keyId) && typeof owner.publicKeyFile === 'string' && path.isAbsolute(owner.publicKeyFile));
    const encoded = readBoundedFile(owner.publicKeyFile, 8192).toString('ascii');
    requireValue(/^-----BEGIN PUBLIC KEY-----\r?\n/.test(encoded) && !encoded.includes('PRIVATE KEY'));
    const key = crypto.createPublicKey(encoded);
    requireValue(key.asymmetricKeyType === 'ed25519' && !config.pins.has(tuple(owner.owner, owner.keyId)));
    config.pins.set(tuple(owner.owner, owner.keyId), key);
  }
  requireValue(config.trustedOwners.some(owner => owner.owner === config.recipient.owner));
  return config;
}

function durableReplace(filename, value) {
  const directory = path.dirname(filename);
  const temporary = filename + '.pending-' + crypto.randomBytes(12).toString('hex');
  let descriptor;
  let renamed = false;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(value));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, filename);
    renamed = true;
    const directoryDescriptor = fs.openSync(directory, 'r');
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (!renamed) {
      try { fs.unlinkSync(temporary); } catch {}
    }
    const failure = new Error('storage');
    failure.indeterminate = renamed;
    throw failure;
  }
}

function readState(config) {
  const maximum = 1048576 + config.limits.messages * (BODY_LIMIT * 2 + 8192) + config.limits.nonces * 512 + config.limits.controls * (BODY_LIMIT * 2 + 8192);
  const state = strictJson(readBoundedFile(config.statePath, maximum));
  requireValue(isRecord(state) && state.format === 'cayapa-node-direct-store-1' && state.origin === config.origin && isRecord(state.recipient) && state.recipient.actor === config.recipient.actor && state.recipient.owner === config.recipient.owner);
  for (const name of ['admissions', 'messages', 'nonces', 'controls', 'revokedDelegations', 'revokedAdmissions']) requireValue(Array.isArray(state[name]));
  requireValue(state.messages.length <= config.limits.messages && state.nonces.length <= config.limits.nonces && state.controls.length <= config.limits.controls);
  requireValue(state.revokedDelegations.length + state.revokedAdmissions.length <= state.controls.length);
  const admissionIds = new Set();
  for (const admission of state.admissions) {
    validateAdmission(admission);
    requireValue(!admissionIds.has(admission.id));
    admissionIds.add(admission.id);
    if (state.revokedAdmissions.includes(admission.id)) requireValue(admission.active === false);
  }
  const messageIds = new Set();
  for (const message of state.messages) {
    requireValue(isRecord(message) && typeof message.bodyBase64 === 'string' && isRecord(message.receipt));
    const bytes = decodeBase64(message.bodyBase64);
    requireValue(bytes.length <= BODY_LIMIT);
    const parsed = parseMessage(bytes);
    requireValue(validateMessageReceipt(message.receipt, 201, parsed, bytes) && parsed.event.cayapato === config.recipient.actor);
    const identity = tuple(parsed.event.source, parsed.event.id);
    requireValue(!messageIds.has(identity));
    messageIds.add(identity);
  }
  const nonceIds = new Set();
  for (const nonce of state.nonces) {
    requireValue(isRecord(nonce) && typeof nonce.publicBytes === 'string' && decodeBase64(nonce.publicBytes, true).length === 32 && /^[0-9a-f]{32}$/.test(nonce.nonce) && isSafeTime(nonce.retainUntil));
    const identity = tuple(nonce.publicBytes, nonce.nonce);
    requireValue(!nonceIds.has(identity));
    nonceIds.add(identity);
  }
  const controlIds = new Set();
  const delegationTargets = new Set();
  const admissionTargets = new Set();
  for (const control of state.controls) {
    requireValue(isRecord(control) && (control.path === ADMISSION_PATH || control.path === DELEGATION_PATH));
    const parsed = parseControl(decodeBase64(control.bodyBase64), control.path);
    requireValue(control.issuer === parsed.control.issuer && control.requestId === parsed.control.request_id && parsed.control.audience === config.recipient.actor && validateControlReceipt(control.receipt, parsed.control) && control.receipt.duplicate === false);
    const identity = tuple(control.issuer, control.requestId);
    requireValue(!controlIds.has(identity));
    controlIds.add(identity);
    if (control.path === DELEGATION_PATH) delegationTargets.add(tuple(control.issuer, parsed.control.delegation_jti));
    else {
      requireValue(control.issuer === config.recipient.owner);
      admissionTargets.add(parsed.control.admission_id);
    }
  }
  requireValue(state.revokedDelegations.length === delegationTargets.size && state.revokedAdmissions.length === admissionTargets.size);
  for (const entry of state.revokedDelegations) {
    requireValue(isRecord(entry) && validUri(entry.issuer) && validId(entry.jti) && delegationTargets.delete(tuple(entry.issuer, entry.jti)));
  }
  for (const id of state.revokedAdmissions) requireValue(validId(id) && admissionTargets.delete(id));
  return state;
}

class Journal {
  constructor(config) {
    this.config = config;
    this.poisoned = false;
    if (fs.existsSync(config.statePath)) {
      this.state = readState(config);
    } else {
      fs.mkdirSync(path.dirname(config.statePath), { recursive: true, mode: 0o700 });
      this.state = { format: 'cayapa-node-direct-store-1', origin: config.origin, recipient: config.recipient, admissions: config.admissions, messages: [], nonces: [], controls: [], revokedDelegations: [], revokedAdmissions: [] };
      durableReplace(config.statePath, this.state);
    }
  }

  transact(authentication, parsed, bytes, requestPath) {
    if (this.poisoned) throw new Error('storage');
    const now = Math.floor(Date.now() / 1000);
    const signature = authentication.signature;
    const delivery = requestPath === MESSAGE_PATH;
    verifySignatureTime(signature, now, authentication.delegation?.claims);
    const currentPin = this.config.pins.get(tuple(authentication.issuer, authentication.ownerKeyId));
    requireValue(currentPin !== undefined && publicBytes(currentPin) === authentication.ownerPublicBytes, 'unauthorized');
    if (delivery) {
      const claims = authentication.delegation.claims;
      verifyDelegationTime(claims, now);
      requireValue(!this.state.revokedDelegations.some(entry => entry.issuer === claims.iss && entry.jti === claims.jti), 'unauthorized');
      requireValue(this.state.admissions.some(admission => admission.active && !this.state.revokedAdmissions.includes(admission.id) && admission.owner === claims.iss && admission.actor === claims.sub && admission.recipient === claims.aud && admission.scope === claims.scope && admission.notBefore <= now && now < admission.expiresAt), 'not_admitted');
      requireValue(parsed.expiresAt > now, 'expired');
      requireValue(parsed.expiresAt <= now + 86400);
    } else {
      requireValue(parsed.control.audience === this.config.recipient.actor, 'unauthorized');
      if (requestPath === ADMISSION_PATH) requireValue(parsed.control.issuer === this.config.recipient.owner, 'not_admitted');
    }
    const nonces = this.state.nonces.filter(entry => entry.retainUntil >= now);
    requireValue(!nonces.some(entry => entry.publicBytes === authentication.publicBytes && entry.nonce === signature.nonce), 'replay');
    requireValue(nonces.length < this.config.limits.nonces, 'capacity');
    const messages = this.state.messages.filter(entry => entry.receipt.expiresAt >= now);
    const next = { ...this.state, messages, nonces: [...nonces, { publicBytes: authentication.publicBytes, nonce: signature.nonce, retainUntil: signature.expires + 30 }] };
    const encoded = bytes.toString('base64');
    let receipt;
    let status;
    if (delivery) {
      const event = parsed.event;
      const previous = messages.find(entry => entry.receipt.source === event.source && entry.receipt.id === event.id);
      if (previous) {
        requireValue(previous.bodyBase64 === encoded, 'conflict');
        receipt = { ...previous.receipt, duplicate: true };
        status = 200;
      } else {
        requireValue(messages.length < this.config.limits.messages, 'capacity');
        receipt = { coreVersion: '0.3', profile: 'direct/0.3', outcome: 'accepted', delivery: 'receiver-custody', source: event.source, id: event.id, to: event.cayapato, bodySha256: digest(bytes).toString('hex'), acceptedAt: now, expiresAt: parsed.expiresAt, duplicate: false };
        next.messages = [...messages, { bodyBase64: encoded, receipt }];
        status = 201;
      }
    } else {
      const control = parsed.control;
      const previous = this.state.controls.find(entry => entry.issuer === control.issuer && entry.requestId === control.request_id);
      if (previous) {
        requireValue(previous.path === requestPath && previous.bodyBase64 === encoded, 'conflict');
        receipt = { ...previous.receipt, duplicate: true };
      } else {
        requireValue(this.state.controls.length < this.config.limits.controls, 'capacity');
        receipt = { coreVersion: '0.3', outcome: 'revoked', scope: 'receiver', request_id: control.request_id, effectiveAt: now, duplicate: false };
        next.controls = [...this.state.controls, { issuer: control.issuer, requestId: control.request_id, path: requestPath, bodyBase64: encoded, receipt }];
        if (requestPath === DELEGATION_PATH) {
          if (!this.state.revokedDelegations.some(entry => entry.issuer === control.issuer && entry.jti === control.delegation_jti)) next.revokedDelegations = [...this.state.revokedDelegations, { issuer: control.issuer, jti: control.delegation_jti }];
        } else if (!this.state.revokedAdmissions.includes(control.admission_id)) {
          next.revokedAdmissions = [...this.state.revokedAdmissions, control.admission_id];
          next.admissions = this.state.admissions.map(admission => admission.id === control.admission_id ? { ...admission, active: false } : admission);
        }
      }
      status = 200;
    }
    try {
      durableReplace(this.config.statePath, next);
      this.state = next;
    } catch (error) {
      if (error.indeterminate) this.poisoned = true;
      throw error;
    }
    return { status, receipt };
  }
}

function collectHeaders(request) {
  const headers = new Map();
  let total = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const originalName = request.rawHeaders[index];
    const name = originalName.toLowerCase();
    const value = request.rawHeaders[index + 1].replace(/^[ \t]+|[ \t]+$/g, '');
    total += Buffer.byteLength(originalName, 'latin1') + Buffer.byteLength(value, 'latin1');
    requireValue(total <= HEADER_LIMIT, 'too_large');
    if (PROTECTED_HEADERS.has(name)) {
      requireValue(!headers.has(name));
      requireValue(/^[\x00-\x7f]*$/.test(value) && !/[\r\n]/.test(value));
    }
    headers.set(name, value);
  }
  return headers;
}

function requestHeaders(headers, config, delivery) {
  requireValue(headers.get('host') === config.endpointOrigin.authority, 'unauthorized');
  requireValue(!headers.has('content-encoding') && !headers.has('transfer-encoding'), 'unsupported_media_type');
  requireValue(!headers.has('trailer'));
  requireValue(headers.get('content-type') === (delivery ? 'application/cloudevents+json' : 'application/json'), 'unsupported_media_type');
  const contentLength = headers.get('content-length');
  requireValue(typeof contentLength === 'string' && /^[0-9]+$/.test(contentLength));
  const length = Number(contentLength);
  requireValue(Number.isSafeInteger(length) && length <= BODY_LIMIT, 'too_large');
  if (delivery) {
    requireValue(headers.has('cayapa-delegation'), 'unauthorized');
    requireValue(headers.get('cayapa-delegation').length <= 8192, 'too_large');
  } else {
    requireValue(!headers.has('cayapa-delegation'));
  }
  return { headers, length };
}

async function requestBody(request, length) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    requireValue(total <= BODY_LIMIT && total <= length, 'too_large');
    chunks.push(chunk);
  }
  requireValue(request.complete && total === length && request.rawTrailers.length === 0);
  return Buffer.concat(chunks, total);
}

function authenticate(config, requestPath, headers, bytes, parsed) {
  const delivery = requestPath === MESSAGE_PATH;
  try {
    requireValue(headers.get('content-digest') === contentDigest(bytes));
    const signature = parseSignatureInput(headers.get('signature-input'), delivery);
    const signatureValue = /^sig1=:([A-Za-z0-9+/]+={0,2}):$/.exec(headers.get('signature') ?? '');
    requireValue(signatureValue !== null);
    const proof = decodeBase64(signatureValue[1]);
    requireValue(proof.length === 64);
    let key;
    let authority;
    if (delivery) {
      const delegation = verifyDelegation(headers.get('cayapa-delegation'), config.pins);
      const claims = delegation.claims;
      const event = parsed.event;
      requireValue(signature.keyId === claims.cnf.jwk.kid && event.source === claims.sub && event.cayapaowner === claims.iss && event.cayapato === claims.aud && claims.aud === config.recipient.actor);
      key = delegation.key;
      authority = { delegation, issuer: claims.iss, ownerKeyId: delegation.ownerKeyId, ownerPublicBytes: delegation.ownerPublicBytes, publicBytes: delegation.publicBytes };
    } else {
      key = config.pins.get(tuple(parsed.control.issuer, signature.keyId));
      requireValue(key !== undefined && parsed.control.audience === config.recipient.actor);
      authority = { issuer: parsed.control.issuer, ownerKeyId: signature.keyId, ownerPublicBytes: publicBytes(key), publicBytes: publicBytes(key) };
    }
    const base = signatureBase(config.origin + requestPath, headers.get('content-type'), headers.get('content-digest'), delivery ? headers.get('cayapa-delegation') : undefined, headers.get('signature-input'));
    requireValue(crypto.verify(null, Buffer.from(base, 'utf8'), key, proof));
    return { ...authority, signature };
  } catch {
    throw new Refusal('unauthorized');
  }
}

function problem(code, status = REFUSALS[code]) {
  return { type: 'about:blank', title: 'Request rejected', status, coreVersion: '0.3', profile: 'direct/0.3', outcome: 'rejected', code };
}

function writeResponse(response, status, value, contentType = 'application/json', extra = {}) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { 'Content-Type': contentType, 'Content-Length': String(body.length), 'Cache-Control': 'no-store', Connection: 'close', ...extra });
  response.end(body);
}

function consumeFault(config, operation) {
  if (config.testMode !== true || typeof config.faultFile !== 'string') return false;
  try {
    const fault = strictJson(readBoundedFile(config.faultFile, 4096));
    if (!hasExactFields(fault, ['operation', 'phase']) || fault.operation !== operation || fault.phase !== 'after-commit') return false;
    fs.unlinkSync(config.faultFile);
    const directory = fs.openSync(path.dirname(config.faultFile), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    return true;
  } catch {
    return false;
  }
}

function audit(requestId, status, outcome) {
  process.stderr.write(JSON.stringify({ event: 'request', requestId, status, outcome }) + '\n');
}

async function serve(config) {
  const journal = new Journal(config);
  const server = https.createServer({ cert: readBoundedFile(config.tlsCertificateFile, 262144), key: readBoundedFile(config.tlsPrivateKeyFile, 32768), minVersion: 'TLSv1.2', maxHeaderSize: 65536, handshakeTimeout: DEADLINE_MS, requestTimeout: DEADLINE_MS, headersTimeout: DEADLINE_MS, keepAliveTimeout: 1000 }, async (request, response) => {
    const requestId = crypto.randomBytes(12).toString('hex');
    const deadline = setTimeout(() => request.destroy(), DEADLINE_MS);
    deadline.unref();
    response.once('close', () => clearTimeout(deadline));
    try {
      const collectedHeaders = collectHeaders(request);
      const requestPath = request.url;
      const recognized = MUTATION_PATHS.has(requestPath) || requestPath === CAPABILITIES_PATH;
      if (!recognized) {
        writeResponse(response, 404, problem('invalid', 404), 'application/problem+json');
        audit(requestId, 404, 'rejected');
        return;
      }
      const method = requestPath === CAPABILITIES_PATH ? 'GET' : 'POST';
      if (request.method !== method) {
        writeResponse(response, 405, problem('invalid', 405), 'application/problem+json', { Allow: method });
        audit(requestId, 405, 'rejected');
        return;
      }
      if (requestPath === CAPABILITIES_PATH) {
        writeResponse(response, 200, CAPABILITIES);
        audit(requestId, 200, 'capabilities');
        return;
      }
      const delivery = requestPath === MESSAGE_PATH;
      const { headers, length } = requestHeaders(collectedHeaders, config, delivery);
      const bytes = await requestBody(request, length);
      const parsed = delivery ? parseMessage(bytes) : parseControl(bytes, requestPath);
      const authentication = authenticate(config, requestPath, headers, bytes, parsed);
      const result = journal.transact(authentication, parsed, bytes, requestPath);
      if (consumeFault(config, delivery ? 'message' : 'control')) {
        audit(requestId, 0, 'committed-response-dropped');
        response.destroy();
        return;
      }
      writeResponse(response, result.status, result.receipt);
      audit(requestId, result.status, result.receipt.outcome);
    } catch (error) {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof Refusal) {
        writeResponse(response, error.status, problem(error.code, error.status), 'application/problem+json');
        audit(requestId, error.status, 'rejected');
      } else if (error instanceof SyntaxError || error instanceof TypeError) {
        writeResponse(response, 400, problem('invalid'), 'application/problem+json');
        audit(requestId, 400, 'rejected');
      } else {
        writeResponse(response, 503, { coreVersion: '0.3', outcome: 'unknown' });
        audit(requestId, 503, 'unknown');
      }
    }
  });
  server.maxConnections = CONNECTION_LIMIT;
  server.maxRequestsPerSocket = 100;
  server.maxHeadersCount = 0;
  server.setTimeout(DEADLINE_MS, socket => socket.destroy());
  server.on('clientError', (error, socket) => {
    if (!socket.writable) return;
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? 413 : 400;
    const body = Buffer.from(JSON.stringify(problem(status === 413 ? 'too_large' : 'invalid')));
    socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\nContent-Type: application/problem+json\r\nCache-Control: no-store\r\nContent-Length: ' + body.length + '\r\n\r\n' + body.toString('utf8'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.listenHost, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.on('error', () => process.stderr.write('{"event":"server-error"}\n'));
  process.stdout.write('{"ready":true}\n');
  const stop = () => {
    server.close();
    server.closeAllConnections();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

function validateMessageReceipt(receipt, status, parsed, bytes) {
  if (!isRecord(receipt) || !parsed) return false;
  const event = parsed.event;
  return receipt.coreVersion === '0.3' && receipt.profile === 'direct/0.3' && receipt.outcome === 'accepted' && receipt.delivery === 'receiver-custody' && receipt.source === event.source && receipt.id === event.id && receipt.to === event.cayapato && receipt.bodySha256 === digest(bytes).toString('hex') && isSafeTime(receipt.acceptedAt) && isSafeTime(receipt.expiresAt) && receipt.acceptedAt < receipt.expiresAt && receipt.expiresAt === parsed.expiresAt && ((status === 201 && receipt.duplicate === false) || (status === 200 && receipt.duplicate === true));
}

function validateControlReceipt(receipt, control) {
  return isRecord(receipt) && isRecord(control) && receipt.coreVersion === '0.3' && receipt.outcome === 'revoked' && receipt.scope === 'receiver' && receipt.request_id === control.request_id && isSafeTime(receipt.effectiveAt) && typeof receipt.duplicate === 'boolean';
}

function responseContentType(response) {
  const values = [];
  for (let index = 0; index < response.rawHeaders.length; index += 2) {
    if (response.rawHeaders[index].toLowerCase() === 'content-type') values.push(response.rawHeaders[index + 1]);
  }
  return values.length === 1 ? values[0] : undefined;
}

function normalizeResponse(response, bytes, endpoint, requestBytes, parsed) {
  const status = response.statusCode ?? 0;
  const unknown = { outcome: 'unknown', httpStatus: status, code: 'response' };
  try {
    const result = strictJson(bytes);
    const type = responseContentType(response);
    if (type === 'application/json') {
      if (endpoint.delivery && validateMessageReceipt(result, status, parsed, requestBytes)) return { outcome: 'accepted', httpStatus: status, receipt: result };
      if (!endpoint.delivery && status === 200 && parsed && validateControlReceipt(result, parsed.control)) return { outcome: 'revoked', httpStatus: status, receipt: result };
    }
    if (status >= 400 && status < 500 && type === 'application/problem+json' && isRecord(result) && Object.hasOwn(REFUSALS, result.code) && REFUSALS[result.code] === status && result.type === 'about:blank' && result.title === 'Request rejected' && result.status === status && result.coreVersion === '0.3' && result.profile === 'direct/0.3' && result.outcome === 'rejected') return { outcome: 'rejected', httpStatus: status, code: result.code };
    return unknown;
  } catch {
    return unknown;
  }
}

async function readStdin() {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    requireValue(length <= 262144);
    chunks.push(chunk);
  }
  return strictJson(Buffer.concat(chunks, length));
}

async function nativeRequest(config, input) {
  requireValue(isRecord(input));
  const allowed = new Set(['endpoint', 'bodyBase64', 'delegation', 'keyId', 'privateKeyFile', 'nonce', 'created', 'expires']);
  requireValue(Object.keys(input).every(name => allowed.has(name)) && ['endpoint', 'bodyBase64', 'keyId', 'privateKeyFile'].every(name => Object.hasOwn(input, name)));
  const endpoint = parseEndpoint(input.endpoint);
  const bytes = decodeBase64(input.bodyBase64);
  requireValue(bytes.length <= BODY_LIMIT && validUri(input.keyId) && typeof input.privateKeyFile === 'string' && path.isAbsolute(input.privateKeyFile));
  let delegation;
  if (endpoint.delivery) {
    requireValue(typeof input.delegation === 'string' && input.delegation.length <= 8192 && /^[!-~]+$/.test(input.delegation));
    delegation = input.delegation;
  } else {
    requireValue(input.delegation === undefined);
  }
  const nonce = input.nonce ?? crypto.randomBytes(16).toString('hex');
  const created = input.created ?? Math.floor(Date.now() / 1000);
  let expires = input.expires ?? created + 60;
  if (input.expires === undefined && delegation) {
    try {
      const claims = strictJson(decodeBase64(delegation.split('.')[1], true), true);
      if (isSafeTime(claims.exp)) expires = Math.min(expires, claims.exp);
    } catch {}
  }
  requireValue(typeof nonce === 'string' && /^[0-9a-f]{32}$/.test(nonce) && isSafeTime(created) && isSafeTime(expires));
  const encodedKey = readBoundedFile(input.privateKeyFile, 8192).toString('ascii');
  requireValue(/^-----BEGIN PRIVATE KEY-----\r?\n/.test(encodedKey));
  const key = crypto.createPrivateKey(encodedKey);
  requireValue(key.asymmetricKeyType === 'ed25519');
  const inputValue = signatureInput(endpoint.delivery, { created, expires, nonce, keyId: input.keyId });
  const type = endpoint.delivery ? 'application/cloudevents+json' : 'application/json';
  const digestValue = contentDigest(bytes);
  const base = signatureBase(endpoint.endpoint, type, digestValue, delegation, inputValue);
  const proof = crypto.sign(null, Buffer.from(base, 'utf8'), key).toString('base64');
  const headers = { Host: endpoint.authority, 'Content-Type': type, 'Content-Length': String(bytes.length), 'Content-Digest': digestValue, 'Signature-Input': inputValue, Signature: 'sig1=:' + proof + ':', Connection: 'close' };
  if (delegation) headers['Cayapa-Delegation'] = delegation;
  let parsed;
  try { parsed = endpoint.delivery ? parseMessage(bytes) : parseControl(bytes, endpoint.requestPath); } catch {}
  const ca = readBoundedFile(config.clientCaFile, 1048576);
  return await new Promise(resolve => {
    let complete = false;
    let observedStatus = 0;
    let deadline;
    const finish = value => {
      if (complete) return;
      complete = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const request = https.request({ protocol: 'https:', hostname: endpoint.hostname, port: endpoint.port, path: endpoint.requestPath, method: 'POST', headers, ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', agent: false, maxHeaderSize: HEADER_LIMIT }, response => {
      observedStatus = response.statusCode ?? 0;
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > RESPONSE_LIMIT) {
          finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'response' });
          response.destroy();
          request.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        if (!response.complete) finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'transport' });
        else finish(normalizeResponse(response, Buffer.concat(chunks, length), endpoint, bytes, parsed));
      });
      response.on('error', () => finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'transport' }));
      response.on('aborted', () => finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'transport' }));
    });
    deadline = setTimeout(() => {
      finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'transport' });
      request.destroy();
    }, DEADLINE_MS);
    request.on('error', () => finish({ outcome: 'unknown', httpStatus: observedStatus, code: 'transport' }));
    request.end(bytes);
  });
}

async function main() {
  const [command, option, filename, ...extra] = process.argv.slice(2);
  try {
    requireValue(['serve', 'request', 'inspect'].includes(command) && option === '--config' && typeof filename === 'string' && extra.length === 0);
    const config = readConfiguration(filename, command);
    if (command === 'serve') await serve(config);
    else if (command === 'inspect') {
      const state = readState(config);
      process.stdout.write(JSON.stringify({ messages: state.messages, revokedDelegations: state.revokedDelegations, revokedAdmissions: state.revokedAdmissions }) + '\n');
    } else {
      const result = await nativeRequest(config, await readStdin());
      process.stdout.write(JSON.stringify(result) + '\n');
      process.exitCode = result.outcome === 'accepted' || result.outcome === 'revoked' ? 0 : result.outcome === 'rejected' ? 1 : 2;
    }
  } catch {
    if (command === 'request') process.stdout.write('{"outcome":"unknown","httpStatus":0,"code":"configuration"}\n');
    else process.stderr.write('{"event":"configuration-or-state-error"}\n');
    process.exitCode = 2;
  }
}

export { strictJson, decodeBase64, validUri, validMediaType, parseOrigin, parseMessage, parseControl, signatureInput, parseSignatureInput, signatureBase, contentDigest, verifyDelegation, verifyDelegationTime, verifySignatureTime, normalizeResponse, nativeRequest };

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) await main();
