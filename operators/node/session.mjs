import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { strictJson, decodeBase64, validUri, parseMessage } from './operator.mjs';

const CONFIG_LIMIT = 16384;
const INPUT_LIMIT = 196608;
const OUTPUT_LIMIT = 2097152;
const JOURNAL_LIMIT = 2097152;
const KEY_LIMIT = 4096;
const BODY_LIMIT = 98304;
const INPUT_DEADLINE_MS = 8000;
const LOCK_DEADLINE_MS = 1500;
const FORMAT = 'cayapa-node-host-session/1';
const OWNER_OPERATIONS = new Set(['new', 'fork', 'rotate', 'retire']);
const OUTCOMES = { new: 'created', fork: 'forked', rotate: 'rotated', retire: 'retired' };
const REQUEST_FIELDS = {
  new: ['op', 'requestId', 'ownerPrivateKeyFile', 'sessionRef', 'actorKeyId', 'actorPrivateKeyFile'],
  fork: ['op', 'requestId', 'ownerPrivateKeyFile', 'sourceRef', 'sessionRef', 'expectedRevision', 'actorKeyId', 'actorPrivateKeyFile'],
  rotate: ['op', 'requestId', 'ownerPrivateKeyFile', 'sessionRef', 'expectedRevision', 'actorKeyId', 'actorPrivateKeyFile'],
  retire: ['op', 'requestId', 'ownerPrivateKeyFile', 'sessionRef', 'expectedRevision'],
  resume: ['op', 'sessionRef', 'expectedRevision', 'actorPrivateKeyFile'],
  prepare: ['op', 'sessionRef', 'expectedRevision', 'actorPrivateKeyFile', 'bodyBase64'],
  pending: ['op', 'sessionRef', 'expectedRevision', 'actorPrivateKeyFile']
};
const MUTATION_FIELDS = {
  new: ['op', 'requestId', 'fingerprint', 'sessionRef', 'actor', 'keyId', 'publicKey'],
  fork: ['op', 'requestId', 'fingerprint', 'sourceRef', 'sessionRef', 'expectedRevision', 'actor', 'keyId', 'publicKey'],
  rotate: ['op', 'requestId', 'fingerprint', 'sessionRef', 'expectedRevision', 'keyId', 'publicKey'],
  retire: ['op', 'requestId', 'fingerprint', 'sessionRef', 'expectedRevision']
};

class AttemptError extends Error {
  constructor(outcome, code) {
    super(code);
    this.outcome = outcome;
    this.code = code;
  }
}

function reject(code = 'invalid') {
  throw new AttemptError('rejected', code);
}

function unknown(code = 'storage') {
  throw new AttemptError('unknown', code);
}

function requireInput(value, code = 'invalid') {
  if (!value) reject(code);
}

function exactFields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function validReference(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{1,128}$/.test(value);
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value);
}

function parseJson(bytes) {
  try {
    return strictJson(bytes, true);
  } catch {
    reject();
  }
}

function readDescriptor(descriptor, limit) {
  const information = fs.fstatSync(descriptor);
  requireInput(information.isFile() && information.size <= limit);
  const buffer = Buffer.alloc(limit + 1);
  let length = 0;
  while (length <= limit) {
    const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
    if (count === 0) break;
    length += count;
  }
  requireInput(length <= limit);
  return buffer.subarray(0, length);
}

function readFile(filename, limit) {
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    return readDescriptor(descriptor, limit);
  } finally {
    fs.closeSync(descriptor);
  }
}

function readKey(filename, privateKey) {
  let bytes;
  try {
    bytes = readFile(filename, KEY_LIMIT);
  } catch (error) {
    if (error instanceof AttemptError) throw error;
    if (privateKey) reject('unauthorized');
    unknown();
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const label = privateKey ? 'PRIVATE KEY' : 'PUBLIC KEY';
    const pattern = new RegExp('^-----BEGIN ' + label + '-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END ' + label + '-----\r?\n?$');
    const match = pattern.exec(text);
    requireInput(match !== null);
    const der = decodeBase64(match[1].replace(/[\r\n]/g, ''));
    requireInput(der[0] === 0x30 && der.length >= 2);
    let headerLength = 2;
    let sequenceLength = der[1];
    if (sequenceLength >= 128) {
      const count = sequenceLength & 127;
      requireInput(count > 0 && count <= 4 && der.length > count + 1 && der[2] !== 0);
      sequenceLength = 0;
      for (let index = 0; index < count; index += 1) sequenceLength = sequenceLength * 256 + der[index + 2];
      requireInput(sequenceLength >= 128);
      headerLength += count;
    }
    requireInput(headerLength + sequenceLength === der.length);
    const key = privateKey ? crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }) : crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    requireInput(key.asymmetricKeyType === 'ed25519');
    const publicKey = privateKey ? crypto.createPublicKey(key) : key;
    const encoded = publicKey.export({ format: 'jwk' }).x;
    requireInput(decodeBase64(encoded, true).length === 32);
    return encoded;
  } catch {
    reject();
  }
}

function readConfiguration(filename) {
  requireInput(validPath(filename));
  const config = parseJson(readFile(filename, CONFIG_LIMIT));
  requireInput(exactFields(config, ['owner', 'statePath', 'limits', 'testMode', 'faultFile']));
  requireInput(exactFields(config.owner, ['id', 'keyId', 'publicKeyFile']));
  requireInput(validUri(config.owner.id) && validUri(config.owner.keyId) && validPath(config.owner.publicKeyFile));
  requireInput(validPath(config.statePath) && validPath(config.faultFile) && typeof config.testMode === 'boolean');
  requireInput(exactFields(config.limits, ['sessions', 'intents', 'requests']));
  for (const [name, maximum] of [['sessions', 64], ['intents', 8], ['requests', 256]]) {
    requireInput(validRevision(config.limits[name]) && config.limits[name] <= maximum);
  }
  const reserved = [config.statePath, config.statePath + '.lock', config.statePath + '.next'].map(value => path.resolve(value));
  requireInput(!reserved.includes(path.resolve(config.owner.publicKeyFile)));
  requireInput(!reserved.includes(path.resolve(config.faultFile)));
  return { ...config, ownerPublicKey: readKey(config.owner.publicKeyFile, false) };
}

function parseRequest(raw) {
  const request = parseJson(raw);
  requireInput(request !== null && typeof request === 'object' && !Array.isArray(request) && typeof request.op === 'string');
  requireInput(Object.hasOwn(REQUEST_FIELDS, request.op) && exactFields(request, REQUEST_FIELDS[request.op]));
  for (const name of ['sessionRef', 'sourceRef', 'requestId']) {
    if (Object.hasOwn(request, name)) requireInput(validReference(request[name]));
  }
  for (const name of ['ownerPrivateKeyFile', 'actorPrivateKeyFile']) {
    if (Object.hasOwn(request, name)) requireInput(validPath(request[name]));
  }
  if (Object.hasOwn(request, 'actorKeyId')) requireInput(validUri(request.actorKeyId));
  if (Object.hasOwn(request, 'expectedRevision')) requireInput(validRevision(request.expectedRevision));
  if (request.op === 'prepare') requireInput(typeof request.bodyBase64 === 'string');
  return request;
}

function parseBody(encoded) {
  try {
    requireInput(typeof encoded === 'string' && encoded.length <= Math.ceil(BODY_LIMIT / 3) * 4);
    const bytes = decodeBase64(encoded);
    requireInput(bytes.length <= BODY_LIMIT);
    return { bytes, event: parseMessage(bytes).event };
  } catch {
    reject();
  }
}

function validPublicKey(value) {
  try {
    return typeof value === 'string' && decodeBase64(value, true).length === 32;
  } catch {
    return false;
  }
}

function initialJournal(config) {
  return {
    format: FORMAT,
    owner: { id: config.owner.id, keyId: config.owner.keyId, publicKey: config.ownerPublicKey },
    limits: { ...config.limits },
    mutations: [],
    intents: []
  };
}

function materialize(journal, config, allowEmpty = false) {
  requireInput(exactFields(journal, ['format', 'owner', 'limits', 'mutations', 'intents']) && journal.format === FORMAT);
  requireInput(exactFields(journal.owner, ['id', 'keyId', 'publicKey']));
  requireInput(journal.owner.id === config.owner.id && journal.owner.keyId === config.owner.keyId && journal.owner.publicKey === config.ownerPublicKey);
  requireInput(exactFields(journal.limits, ['sessions', 'intents', 'requests']));
  requireInput(Object.keys(config.limits).every(name => journal.limits[name] === config.limits[name]));
  requireInput(Array.isArray(journal.mutations) && journal.mutations.length <= config.limits.requests && (allowEmpty || journal.mutations.length > 0));
  requireInput(Array.isArray(journal.intents) && journal.intents.length <= config.limits.intents);
  const sessions = new Map();
  const requests = new Map();
  const actors = new Set();
  const keys = new Set();
  for (const mutation of journal.mutations) {
    requireInput(mutation !== null && typeof mutation === 'object' && Object.hasOwn(MUTATION_FIELDS, mutation.op));
    requireInput(exactFields(mutation, MUTATION_FIELDS[mutation.op]) && validReference(mutation.requestId) && validReference(mutation.sessionRef));
    requireInput(typeof mutation.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(mutation.fingerprint) && !requests.has(mutation.requestId));
    if (mutation.op !== 'retire') {
      requireInput(validUri(mutation.keyId) && validPublicKey(mutation.publicKey));
      requireInput(mutation.publicKey !== config.ownerPublicKey && !keys.has(mutation.publicKey));
      keys.add(mutation.publicKey);
    }
    if (mutation.op === 'new' || mutation.op === 'fork') {
      requireInput(!sessions.has(mutation.sessionRef) && sessions.size < config.limits.sessions);
      requireInput(typeof mutation.actor === 'string' && /^urn:uuid:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(mutation.actor));
      requireInput(!actors.has(mutation.actor) && mutation.actor !== config.owner.id);
      if (mutation.op === 'fork') {
        requireInput(validReference(mutation.sourceRef) && mutation.sourceRef !== mutation.sessionRef && validRevision(mutation.expectedRevision));
        const source = sessions.get(mutation.sourceRef);
        requireInput(source !== undefined && source.state === 'active' && source.revision === mutation.expectedRevision);
      }
      sessions.set(mutation.sessionRef, { actor: mutation.actor, owner: config.owner.id, keyId: mutation.keyId, publicKey: mutation.publicKey, revision: 1, state: 'active' });
      actors.add(mutation.actor);
    } else {
      const session = sessions.get(mutation.sessionRef);
      requireInput(session !== undefined && session.state === 'active' && validRevision(mutation.expectedRevision) && mutation.expectedRevision === session.revision && session.revision < Number.MAX_SAFE_INTEGER);
      session.revision += 1;
      if (mutation.op === 'rotate') {
        session.keyId = mutation.keyId;
        session.publicKey = mutation.publicKey;
      } else {
        session.state = 'retired';
      }
    }
    requests.set(mutation.requestId, mutation);
  }
  const intents = new Map();
  for (const intent of journal.intents) {
    requireInput(exactFields(intent, ['sessionRef', 'revision', 'id', 'bodyBase64']));
    requireInput(validReference(intent.sessionRef) && validReference(intent.id) && validRevision(intent.revision));
    const session = sessions.get(intent.sessionRef);
    requireInput(session !== undefined && intent.revision <= session.revision && (session.state !== 'retired' || intent.revision < session.revision));
    const { event } = parseBody(intent.bodyBase64);
    requireInput(event.id === intent.id && event.source === session.actor && event.cayapaowner === session.owner);
    const key = intent.sessionRef + '\0' + intent.id;
    requireInput(!intents.has(key));
    intents.set(key, intent);
  }
  return { sessions, requests, actors, keys, intents };
}

function privateDescriptor(descriptor) {
  const information = fs.fstatSync(descriptor);
  return information.isFile() && information.uid === process.geteuid() && (information.mode & 0o077) === 0 && information.nlink === 1;
}

function openPrivate(filename, flags, integrityCode = 'storage') {
  const descriptor = fs.openSync(filename, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
  if (!privateDescriptor(descriptor)) {
    fs.closeSync(descriptor);
    unknown(integrityCode);
  }
  return descriptor;
}

function readJournal(config, request) {
  let descriptor;
  try {
    descriptor = openPrivate(config.statePath, fs.constants.O_RDONLY, 'continuity');
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (request.op !== 'new') unknown('continuity');
      const journal = initialJournal(config);
      return { journal, view: materialize(journal, config, true) };
    }
    if (error.code === 'ELOOP') unknown('continuity');
    throw error;
  }
  let raw;
  try {
    raw = readDescriptor(descriptor, JOURNAL_LIMIT);
  } catch (error) {
    if (error instanceof AttemptError && error.outcome === 'rejected') unknown('continuity');
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    const envelope = parseJson(raw);
    requireInput(exactFields(envelope, ['journal', 'sha256']) && typeof envelope.sha256 === 'string');
    requireInput(crypto.createHash('sha256').update(JSON.stringify(envelope.journal)).digest('hex') === envelope.sha256);
    const journal = envelope.journal;
    return { journal, view: materialize(journal, config) };
  } catch {
    unknown('continuity');
  }
}

function flushDirectory(filename) {
  const descriptor = fs.openSync(path.dirname(filename), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function commitJournal(config, journal) {
  const serialized = JSON.stringify(journal);
  const raw = Buffer.from(JSON.stringify({ journal, sha256: crypto.createHash('sha256').update(serialized).digest('hex') }) + '\n');
  if (raw.length > JOURNAL_LIMIT) unknown();
  const staging = config.statePath + '.next';
  const descriptor = openPrivate(staging, fs.constants.O_WRONLY | fs.constants.O_CREAT);
  try {
    fs.ftruncateSync(descriptor, 0);
    fs.writeFileSync(descriptor, raw);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(staging, config.statePath);
  flushDirectory(config.statePath);
}

function readFault(config) {
  if (!config.testMode) return null;
  let descriptor;
  try {
    descriptor = fs.openSync(config.faultFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const fault = parseJson(readDescriptor(descriptor, CONFIG_LIMIT));
    requireInput(exactFields(fault, ['operation', 'phase']) && fault.operation === 'session' && fault.phase === 'after-commit');
    return fs.fstatSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function consumeFault(config, original) {
  const current = fs.lstatSync(config.faultFile);
  if (!current.isFile() || current.dev !== original.dev || current.ino !== original.ino || current.size !== original.size) unknown();
  fs.unlinkSync(config.faultFile);
  flushDirectory(config.faultFile);
}

function selectSession(view, reference, revision, active) {
  const session = view.sessions.get(reference);
  if (session === undefined) reject('not_found');
  requireInput(session.revision === revision, 'conflict');
  if (active) requireInput(session.state === 'active', 'retired');
  return session;
}

function freshActor(view, owner) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const actor = 'urn:uuid:' + crypto.randomUUID();
    if (!view.actors.has(actor) && actor !== owner) return actor;
  }
  unknown();
}

function ownerOperation(config, request, raw, journal, view) {
  const fingerprint = crypto.createHash('sha256').update(raw).digest('hex');
  const previous = view.requests.get(request.requestId);
  if (previous !== undefined) {
    requireInput(previous.fingerprint === fingerprint, 'conflict');
    return { outcome: OUTCOMES[previous.op], duplicate: true, session: view.sessions.get(previous.sessionRef) };
  }
  requireInput(journal.mutations.length < config.limits.requests, 'capacity');
  if (request.op === 'new' || request.op === 'fork') {
    requireInput(!view.sessions.has(request.sessionRef), 'conflict');
    requireInput(view.sessions.size < config.limits.sessions, 'capacity');
  }
  if (request.op === 'fork') {
    requireInput(request.sourceRef !== request.sessionRef, 'conflict');
    selectSession(view, request.sourceRef, request.expectedRevision, true);
  } else if (request.op !== 'new') {
    const session = selectSession(view, request.sessionRef, request.expectedRevision, true);
    requireInput(session.revision < Number.MAX_SAFE_INTEGER, 'capacity');
  }
  const mutation = { op: request.op, requestId: request.requestId, fingerprint, sessionRef: request.sessionRef };
  if (request.op !== 'new') mutation.expectedRevision = request.expectedRevision;
  if (request.op !== 'retire') {
    const publicKey = readKey(request.actorPrivateKeyFile, true);
    requireInput(publicKey !== config.ownerPublicKey, 'unauthorized');
    requireInput(!view.keys.has(publicKey), 'conflict');
    mutation.keyId = request.actorKeyId;
    mutation.publicKey = publicKey;
  }
  if (request.op === 'new' || request.op === 'fork') mutation.actor = freshActor(view, config.owner.id);
  if (request.op === 'fork') mutation.sourceRef = request.sourceRef;
  const fault = readFault(config);
  journal.mutations.push(mutation);
  const updated = materialize(journal, config);
  commitJournal(config, journal);
  if (fault !== null) {
    consumeFault(config, fault);
    return null;
  }
  return { outcome: OUTCOMES[request.op], duplicate: false, session: updated.sessions.get(request.sessionRef) };
}

function actorOperation(config, request, journal, view) {
  const session = selectSession(view, request.sessionRef, request.expectedRevision, false);
  requireInput(readKey(request.actorPrivateKeyFile, true) === session.publicKey, 'unauthorized');
  if (request.op === 'pending') {
    return { outcome: 'pending', messages: journal.intents.filter(intent => intent.sessionRef === request.sessionRef).map(intent => ({ id: intent.id, bodyBase64: intent.bodyBase64 })) };
  }
  requireInput(session.state === 'active', 'retired');
  if (request.op === 'resume') return { outcome: 'resumed', session };
  const { event } = parseBody(request.bodyBase64);
  requireInput(event.source === session.actor && event.cayapaowner === session.owner, 'unauthorized');
  const previous = view.intents.get(request.sessionRef + '\0' + event.id);
  if (previous !== undefined) {
    requireInput(previous.bodyBase64 === request.bodyBase64, 'conflict');
    return { outcome: 'prepared', duplicate: true, id: event.id };
  }
  requireInput(journal.intents.length < config.limits.intents, 'capacity');
  journal.intents.push({ sessionRef: request.sessionRef, revision: session.revision, id: event.id, bodyBase64: request.bodyBase64 });
  commitJournal(config, journal);
  return { outcome: 'prepared', duplicate: false, id: event.id };
}

function transact(config, request, raw) {
  if (process.platform === 'win32' || typeof process.geteuid !== 'function') unknown();
  const directory = fs.statSync(path.dirname(config.statePath));
  if (!directory.isDirectory() || directory.uid !== process.geteuid() || (directory.mode & 0o022) !== 0) unknown();
  const lockPath = config.statePath + '.lock';
  const descriptor = openPrivate(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT);
  try {
    if (fs.fstatSync(descriptor).size > 65536) unknown();
  } finally {
    fs.closeSync(descriptor);
  }
  const lock = new DatabaseSync(lockPath, { allowExtension: false, enableDoubleQuotedStringLiterals: false });
  let acquired = false;
  try {
    lock.exec('PRAGMA busy_timeout=' + LOCK_DEADLINE_MS);
    lock.exec('BEGIN IMMEDIATE');
    acquired = true;
    const { journal, view } = readJournal(config, request);
    return OWNER_OPERATIONS.has(request.op) ? ownerOperation(config, request, raw, journal, view) : actorOperation(config, request, journal, view);
  } finally {
    if (acquired) lock.exec('ROLLBACK');
    lock.close();
  }
}

function readStdin() {
  return new Promise((resolve, rejectPromise) => {
    const chunks = [];
    let length = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      if (error) {
        process.stdin.destroy();
        rejectPromise(error);
      } else resolve(value);
    };
    const timer = setTimeout(() => finish(new AttemptError('unknown', 'storage')), INPUT_DEADLINE_MS);
    process.stdin.on('data', chunk => {
      length += chunk.length;
      if (length > INPUT_LIMIT) finish(new AttemptError('rejected', 'invalid'));
      else chunks.push(chunk);
    });
    process.stdin.on('end', () => finish(null, Buffer.concat(chunks, length)));
    process.stdin.on('error', () => finish(new AttemptError('unknown', 'storage')));
  });
}

async function main() {
  process.umask(0o077);
  const auditId = crypto.randomUUID();
  let result;
  try {
    const [option, filename, ...extra] = process.argv.slice(2);
    requireInput(option === '--config' && extra.length === 0 && validPath(filename));
    const config = readConfiguration(filename);
    const raw = await readStdin();
    const request = parseRequest(raw);
    if (OWNER_OPERATIONS.has(request.op)) requireInput(readKey(request.ownerPrivateKeyFile, true) === config.ownerPublicKey, 'unauthorized');
    result = transact(config, request, raw);
  } catch (error) {
    result = error instanceof AttemptError ? { outcome: error.outcome, code: error.code } : { outcome: 'unknown', code: 'storage' };
  }
  if (result === null) {
    process.exitCode = 2;
    process.stderr.write(JSON.stringify({ event: 'host-session-result', requestId: auditId, outcome: 'unknown', code: 'result-loss' }) + '\n');
    return;
  }
  let serialized = JSON.stringify(result) + '\n';
  if (Buffer.byteLength(serialized) > OUTPUT_LIMIT) {
    result = { outcome: 'unknown', code: 'storage' };
    serialized = JSON.stringify(result) + '\n';
  }
  process.exitCode = result.outcome === 'rejected' ? 1 : result.outcome === 'unknown' ? 2 : 0;
  process.stdout.write(serialized);
  process.stderr.write(JSON.stringify({ event: 'host-session-result', requestId: auditId, outcome: result.outcome, ...(result.code ? { code: result.code } : {}) }) + '\n');
}

await main();
