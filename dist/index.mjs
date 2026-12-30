import { homedir, hostname } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, sep } from "node:path";
import { chmodSync, closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { advertisedEndpointSchema, directEndpointUrl, jsonRpcNotificationSchema, jsonRpcRequestSchema, jsonRpcResponseSchema, pairingQrSchema, relayEndpointSchema, remoteFailureSchema, remoteLimits, uploadAckSchema, uploadTransferLimits } from "@cherrystudio/remote-protocol";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { RemoteSocketStream, connectSecureChannel, createDeviceIdentity, deviceIdentityId } from "@cherrystudio/remote-transport";
import { createHash, randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { connectRelayStream } from "@cherrystudio/relay-client";
import { peerIdFromString } from "@libp2p/peer-id";
/**
* Adds the candidate addresses a peer ADVERTISED that this record does not
* already dial, returning how many hosts were added (issue #143).
*
* The rule is ADD-ONLY, deliberately:
*
*  - a host already in `hosts` is left exactly as it is, INCLUDING its port and
*    its scheme. The peer's snapshot describes where it listens NOW, while a
*    record entry may be an operator's choice (a pinned port, a TLS proxy) that
*    every reconnect must keep honouring; re-pointing it would silently rewrite
*    the operator's address book on a schedule. "Already dials" is judged
*    CASE-INSENSITIVELY: a hostname is case-insensitive, the peer's schema
*    lowercases what it advertises, and a PATCHed record stores what the
*    operator typed — without this, `MyNAS.example` and `mynas.example` would
*    both hold a dial slot. (An IPv6 literal in a different EXPANSION is NOT
*    reconciled here; the PATCH path owns the archive's spelling, and it does
*    not canonicalize either.)
*  - nothing is removed HERE: a host the peer still advertises is re-learned
*    after an operator PATCH drops it, because the peer is the source of truth
*    for where it listens. The operator's answer to that is `forgetEndpoints`
*    (issue #185), whose mark this function honours — addition stays add-only,
*    and forgetting is a separate, explicit decision;
*  - host, port and scheme are appended TOGETHER, which is what keeps the v4
*    one-entry-per-host invariant true. That invariant is enforced on the READ
*    path by `assertValidSecurity`/`assertValidPorts`, and a semantic failure
*    there is NOT a quarantine (that class covers unreadable bytes): the throw
*    escapes `parseArchive` out of `list()`, so a split entry would break every
*    tool until an operator repaired the file;
*  - past {@link MAX_CANDIDATE_HOSTS} nothing is added, and the loop stops
*    rather than scanning the rest.
*
* `endpoints` must already have passed the peer's own `advertisedEndpointSchema`
* (which bounds the port to 1..65535, the scheme to `ws`/`wss`, and rejects a
* loopback destination), so every value written here is archive-valid without a
* second validation pass.
*/
function mergeAdvertisedEndpoints(record, endpoints) {
	const dialed = new Set(record.hosts.map((host) => host.toLowerCase()));
	const forgotten = new Set((record.forgottenHosts ?? []).map((host) => host.toLowerCase()));
	let added = 0;
	for (const endpoint of endpoints) {
		const key = endpoint.host.toLowerCase();
		if (dialed.has(key) || forgotten.has(key)) continue;
		if (record.hosts.length >= 32) break;
		record.hosts.push(endpoint.host);
		record.ports[endpoint.host] = endpoint.port;
		record.security[endpoint.host] = endpoint.security;
		dialed.add(key);
		added += 1;
	}
	return added;
}
const FILE_MODE = 384;
/**
* Version-to-version migrations, keyed by the version they upgrade from.
*
* `{ 1 -> 2 }` is a mechanism sample only, mirroring the plan's convention that
* real schema evolution starts at version 2 after release. A v1 archive is the
* current field set minus `schemaVersion`.
*
* `{ 2 -> 3 }` (issue #126) adds the per-host `security` map. v2 had `hosts` +
* one `port` and no scheme at all, so every host is backfilled `ws` — the
* plain dial v2 always used. An archive that already carries SOME entries
* (a half-migrated file, or one a newer build wrote) keeps them: a scheme the
* record remembers is never overwritten by the default, because that would
* downgrade a TLS-proxied desktop to a dial that cannot connect.
*
* `{ 3 -> 4 }` (issue #135) adds the per-host `ports` map. v3 had `hosts` + one
* shared `port` (the winner candidate's), so the step backfills `ports` from
* `port` for every host — the only one v3 ever dialed. A half-migrated file
* keeps the entries it already carries, for the same reason the scheme step
* does: a remembered port is the address the pairing actually used, and
* overwriting it would point the host at the winner's port again.
*
* **A legacy file is read loosely, this build's own output strictly —
* deliberately.** Each step fills its map for the CURRENT host list and
* nothing else: an entry naming a host the older file no longer lists is
* silently DROPPED (it was unreachable anyway), a non-object `security`/`ports`
* degrades to "every host on `ws`"/"every host at `port`", and a junk scheme or
* port VALUE is not repaired here at all — the migrated entry then continues
* down the chain and `assertValidSecurity`/`assertValidPorts` reject the whole
* archive. That split is the point: a v2 or v3 file is a supported legacy shape
* and is normalised into one, while a v4 file is this build's own output and
* any deviation from it is a hand edit worth failing loudly on.
*/
const MIGRATIONS = {
	1: (record) => ({
		...record,
		schemaVersion: 2
	}),
	2: (record) => ({
		...record,
		schemaVersion: 3,
		security: backfilledSecurity(record)
	}),
	3: (record) => ({
		...record,
		schemaVersion: 4,
		ports: backfilledPorts(record)
	})
};
/** Every host of a v2 record, defaulting anything it did not already say. */
function backfilledSecurity(disk) {
	const hosts = Array.isArray(disk.hosts) ? disk.hosts : [];
	const existing = disk.security ?? {};
	return Object.fromEntries(hosts.map((host) => [host, Object.hasOwn(existing, host) ? existing[host] : "ws"]));
}
/** Every host of a v3 record, defaulting anything it did not already say. */
function backfilledPorts(disk) {
	const hosts = Array.isArray(disk.hosts) ? disk.hosts : [];
	const existing = disk.ports ?? {};
	const fallback = disk.port;
	return Object.fromEntries(hosts.map((host) => [host, Object.hasOwn(existing, host) ? existing[host] : fallback]));
}
/**
* The field set of a v1 entry: what the store wrote before it carried a
* version at all.
*
* FROZEN. It must not track the current record — a v1 archive predates every
* later field, so demanding one here (as `'security'` was, briefly) fails the
* completeness gate on an archive that is perfectly intact and quarantines it
* instead of migrating it. Later fields are the migration chain's business
* (`backfilledSecurity`/`backfilledPorts` supply `security`/`ports`).
*/
const V1_KEYS = [
	"deviceId",
	"displayName",
	"hosts",
	"port",
	"desktopIdentity",
	"grants",
	"enabled"
];
/**
* Every field of the CURRENT set plus `schemaVersion`. Unlike {@link V1_KEYS}
* this is not a historical snapshot: it grows with the record, and it is what
* `upsert` and the post-migration exit demand (which is why a v4 entry without
* `security`/`ports` never reaches its own validator).
*/
const REQUIRED_KEYS = [
	...V1_KEYS,
	"security",
	"ports",
	"schemaVersion"
];
/**
* A version-less entry reads as the legacy (v1) shape only when every v1 field
* is present. A missing `schemaVersion` alone means v1; a missing
* `schemaVersion` plus missing fields means corruption, and the entry must be
* rejected rather than migrated.
*/
function hasCompleteFieldSet(disk) {
	return V1_KEYS.every((key) => disk[key] !== void 0);
}
/** Asserts the required `DeviceRecord` shape. The read path's exit. */
function assertValidRecord(disk) {
	if (disk.schemaVersion !== 4) throw new Error(`device archive entry has unsupported schemaVersion ${String(disk.schemaVersion)}; expected 4`);
	const missing = REQUIRED_KEYS.filter((key) => disk[key] === void 0);
	if (missing.length > 0) throw new Error(`device archive entry is missing required field(s): ${missing.join(", ")}`);
	if (!Array.isArray(disk.hosts)) throw new Error("device archive entry field hosts must be an array");
	const relayOnly = disk.hosts.length === 0 && disk.relay !== void 0;
	if (typeof disk.port !== "number" || !Number.isInteger(disk.port) || disk.port < 0 || disk.port > 65535 || disk.port === 0 && !relayOnly) throw new Error("device archive entry field port must be an integer in 1..65535 (0 only for a relay-only record)");
	assertValidSecurity(disk.hosts, disk.security);
	assertValidPorts(disk.hosts, disk.ports);
	assertValidForgotten(disk.hosts, disk.forgottenHosts);
	assertValidRelay(disk.relay);
	if (disk.accessToken !== void 0 !== (disk.tokenExpiresAt !== void 0)) throw new Error("device archive entry must carry accessToken and tokenExpiresAt together or not at all");
	return disk;
}
/**
* The `security` map must be EXACTLY one entry per host, each a known scheme.
*
* Keyed by host, so a record can carry an entry the dial will never consult
* (a host it no longer lists) and a host the dial will fall back on silently.
* Both are hand-edited-archive states, and both are rejected rather than
* repaired in memory: the archive a human edits is the archive the store
* judges, and a silent repair would hide the very mistake. The message names
* the offending HOSTS (they are addresses an operator chose, not secrets).
*/
function assertValidSecurity(hosts, security) {
	if (security === void 0) return;
	if (security === null || typeof security !== "object" || Array.isArray(security)) throw new Error("device archive entry field security must be an object keyed by host");
	const map = security;
	const wanted = new Set(hosts);
	const unknownHost = Object.keys(map).find((host) => !wanted.has(host));
	if (unknownHost !== void 0) throw new Error(`device archive entry field security names host "${unknownHost}", which is not in hosts`);
	for (const host of hosts) {
		const scheme = map[host];
		if (scheme !== "ws" && scheme !== "wss") throw new Error(`device archive entry field security["${host}"] must be "ws" or "wss"`);
	}
}
/**
* The `ports` map must be EXACTLY one entry per host, each an integer port.
*
* The same reasoning as {@link assertValidSecurity}: an entry for a host the
* record no longer lists would never be consulted, and a missing one would
* leave that host on the record-level (winner's) port — the exact failure the
* map exists to prevent. Both are rejected rather than repaired. The
* message names the offending HOST, never the value (a port is not a secret, but
* echoing a junk value back from a hand-edited file adds nothing actionable).
*/
function assertValidPorts(hosts, ports) {
	if (ports === void 0) return;
	if (ports === null || typeof ports !== "object" || Array.isArray(ports)) throw new Error("device archive entry field ports must be an object keyed by host");
	const map = ports;
	const wanted = new Set(hosts);
	const unknownHost = Object.keys(map).find((host) => !wanted.has(host));
	if (unknownHost !== void 0) throw new Error(`device archive entry field ports names host "${unknownHost}", which is not in hosts`);
	for (const host of hosts) {
		const port = map[host];
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`device archive entry field ports["${host}"] must be an integer in 1..65535`);
	}
}
/**
* `forgottenHosts`, when present, must be a list of non-empty strings with no
* case-variant duplicates and no overlap with `hosts`.
*
* Each rule refuses a state whose MEANING is ambiguous: two spellings of one
* host make "is this address suppressed?" depend on which entry the comparison
* hit first, and a host that is both dialed and forgotten makes the dial list
* and the suppression list disagree about the same address. The message names
* the offending host — these are addresses an operator chose, not secrets.
*/
function assertValidForgotten(hosts, forgotten) {
	if (forgotten === void 0) return;
	if (!Array.isArray(forgotten)) throw new Error("device archive entry field forgottenHosts must be an array");
	const dialed = new Set(hosts.map((host) => host.toLowerCase()));
	const seen = /* @__PURE__ */ new Set();
	for (const entry of forgotten) {
		if (typeof entry !== "string" || entry.length === 0) throw new Error("device archive entry field forgottenHosts must list non-empty strings");
		const key = entry.toLowerCase();
		if (seen.has(key)) throw new Error(`device archive entry lists host "${entry}" in forgottenHosts more than once`);
		if (dialed.has(key)) throw new Error(`device archive entry names host "${entry}" in both hosts and forgottenHosts`);
		seen.add(key);
	}
}
/**
* `relay` is judged by the PIN's own schema (issue #438), never by a local
* re-implementation: the two official origins and the 64-hex `targetId` rule
* are part of the protocol, and a second copy would drift silently. A failure
* names the FIELD, not the value — an origin can embed a host an operator
* considers sensitive.
*/
function assertValidRelay(relay) {
	if (relay === void 0) return;
	if (!relayEndpointSchema.safeParse(relay).success) throw new Error("device archive entry field relay must be a canonical HTTPS origin and a 64-hex targetId");
}
/**
* Merge ONE advertised relay endpoint into a record (issue #438), the relay's
* sibling of {@link mergeAdvertisedEndpoints}. Returns whether anything
* changed; a `null`/absent advertisement writes nothing (a desktop publishes
* `relay: null` whenever its listener is not ready, so an absent value is not a
* decision to forget — see {@link DeviceRecord.relay}).
*/
function mergeAdvertisedRelay(record, relay) {
	if (!relay) return false;
	if (record.relay?.origin === relay.origin && record.relay?.targetId === relay.targetId) return false;
	record.relay = {
		origin: relay.origin,
		targetId: relay.targetId
	};
	return true;
}
/**
* Repairs ONE cross-build state on the READ path: a host listed in both
* `hosts` and `forgottenHosts` (issue #185).
*
* A build that predates the field PRESERVES it but cannot honour it, so a
* downgrade followed by a still-advertising desktop appends the host to
* `hosts` while the mark stays. Upgrading again then yields a record that says
* both "dial it" and "never dial it". Refusing it would brick every device tool
* until an operator hand-edits a 0600 file, so the READ path keeps the DIAL
* list — what the running build actually did — and drops the mark, with a
* warning naming the device and host (addresses are not secrets).
*
* The WRITE paths stay strict: `upsert`, `forgetEndpoints` and
* `rememberEndpoints` never produce the overlap, and `assertValidRecord`
* refuses it. This runs ONLY on the read path, before that assertion.
*/
function reconcileForgottenMarks(disk) {
	const forgotten = disk.forgottenHosts;
	if (!Array.isArray(forgotten) || !Array.isArray(disk.hosts)) return disk;
	const dialed = new Set(disk.hosts.map((host) => host.toLowerCase()));
	const kept = forgotten.filter((host) => !(typeof host === "string" && dialed.has(host.toLowerCase())));
	if (kept.length === forgotten.length) return disk;
	for (const host of forgotten) {
		if (typeof host !== "string" || !dialed.has(host.toLowerCase())) continue;
		console.warn(`device archive entry ${String(disk.deviceId)} lists host "${host}" as both dialed and forgotten; keeping it dialed and dropping the mark (a plugin downgrade can produce this)`);
	}
	return {
		...disk,
		forgottenHosts: kept
	};
}
/**
* Read path, fixed order: loose parse -> completeness gate -> version judgement
* -> migration -> assert the required `DeviceRecord` type.
*
* `archiveVersion` is the single migration authority: it decides the migration
* chain for every entry, and an entry's own `schemaVersion` is inert — present
* only as a cross-check against the archive, never to drive migration, version
* rejection, or a version-less default of its own.
*
* A version-less entry is the legacy (v1) shape, valid only inside a
* schemaVersion-1 archive; under any newer archive it is rejected.
*
* `archiveVersion` is always a version this build understands, because
* {@link parseArchive} rejects unknown archive versions before reaching here.
*/
function parseRecord(raw, archiveVersion) {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("device archive entry must be a JSON object");
	const disk = raw;
	const declared = disk.schemaVersion;
	if (declared === void 0 && !hasCompleteFieldSet(disk)) throw new Error("device archive entry has no schemaVersion and an incomplete field set; only a complete field set may be read as a legacy (v1) entry");
	if (declared === void 0 && archiveVersion > 1) throw new Error(`device archive entry has no schemaVersion but its archive is schemaVersion ${archiveVersion}; legacy (v1) entries are only valid inside a schemaVersion-1 archive`);
	if (declared !== void 0 && declared !== archiveVersion) throw new Error(`device archive entry declares schemaVersion ${declared} but its archive is schemaVersion ${archiveVersion}; the archive version is authoritative`);
	let migrated = disk;
	for (let step = archiveVersion; step < 4; step += 1) {
		const migrate = MIGRATIONS[step];
		if (migrate === void 0) throw new Error(`no migration registered from device archive schemaVersion ${step}`);
		migrated = migrate(migrated);
	}
	return assertValidRecord(reconcileForgottenMarks(migrated));
}
function parseArchive(parsed) {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("device archive must be a JSON object");
	const archive = parsed;
	if (typeof archive.schemaVersion !== "number") throw new Error("device archive is missing a numeric schemaVersion");
	if (archive.schemaVersion > 4) throw new Error(`device archive declares schemaVersion ${archive.schemaVersion}, newer than supported 4; refusing to read it`);
	if (!Array.isArray(archive.devices)) throw new Error("device archive is missing a devices array");
	const archiveVersion = archive.schemaVersion;
	return {
		schemaVersion: archiveVersion,
		devices: archive.devices.map((record) => parseRecord(record, archiveVersion))
	};
}
function serializeArchive(devices) {
	return `${JSON.stringify({
		schemaVersion: 4,
		devices
	}, null, 2)}\n`;
}
/**
* Reads the archive at `file`, degrading to "unreadable" at the FILE layer
* only, and letting semantic rejections propagate.
*
* Graceful (empty archive + warning, never a throw):
*  - a MISSING file (ENOENT) — first-run has no archive yet, and an archive
*    deleted underneath the plugin must not take it down. This is the one
*    read failure that leaves the store writable: there is nothing to lose.
*
* Quarantined (empty read-only view + warning, see {@link QuarantinedArchiveError}):
*  - any OTHER read failure (EACCES/EBUSY/EIO/…), and
*  - bytes that are not parsable JSON.
*
*  Both mean the same thing — bytes exist on disk that this build cannot read
*  — so neither may be treated as "empty". Degrading a corrupt archive to an
*  empty one and then overwriting it destroys every pairing and token in it,
*  unrecoverably. Instead the bad file is COPIED to `<file>.corrupt` (best
*  effort, the original is never moved or truncated), an empty read-only view
*  is served, and the store is poisoned so {@link DeviceStore} refuses to
*  write until an operator moves the bad file aside.
*
* Rejected (thrown to the caller), because a readable archive that declares
* something this build cannot honour must never be silently discarded:
*  - a version-less entry with an incomplete field set;
*  - an unknown higher `schemaVersion`.
*/
function readArchive(file) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if (isNotFound(error)) {
			console.info(`device archive ${file} does not exist yet; starting from an empty archive`);
			return;
		}
		throw new QuarantinedArchiveError(file, error);
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new QuarantinedArchiveError(file, error);
	}
	return parseArchive(parsed);
}
/** ENOENT is the only "there is nothing here yet" read failure. */
function isNotFound(error) {
	return error?.code === "ENOENT";
}
/** A JSON error's message, for the operator-facing half of the throw. */
function reasonOf(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* The one recovery instruction for a quarantined archive, shared by every face
* that reports it (the HTTP 503 body, the SSE `archive-quarantined` stage, and
* `cherry_pair`'s structured result).
*
* It lives beside the error because the error is the only thing that knows the
* condition, and three independently-worded copies of "move the file aside"
* would drift into three different instructions the first time one is edited.
*/
const QUARANTINE_RECOVERY = "the device archive cannot be read and the plugin will not overwrite it; move the bad file aside (then restart or re-apply the plugin) to resume device management";
/**
* The structured write-refusal raised by an archive the store could not read.
*
* It is deliberately NOT a plain {@link Error}: the assembly and the HTTP API
* distinguish "this device is unavailable" from "the archive must be repaired
* by hand", and the latter is only safe to report if the operator is told
* exactly which two files to look at. Nothing in this build ever deletes the
* two paths named here.
*/
var QuarantinedArchiveError = class QuarantinedArchiveError extends Error {
	/** The archive that could not be read; still on disk, byte-for-byte. */
	file;
	/** The best-effort preservation copy, or `undefined` when the copy failed. */
	corruptPath;
	/** The underlying read/parse failure the quarantine was raised for. */
	cause;
	constructor(file, cause, corruptPath) {
		super(`device archive ${file} is unreadable (${reasonOf(cause)}); it was preserved as ${corruptPath ?? `${file}.corrupt`} and the store is now READ-ONLY — refusing to overwrite it, because that would destroy every pairing and stored token. Move the bad file aside to resume writing.`);
		this.name = "QuarantinedArchiveError";
		this.file = file;
		this.corruptPath = corruptPath;
		this.cause = cause;
		Object.setPrototypeOf(this, new.target.prototype);
	}
	/**
	* The same failure, describing the preservation copy that was actually made.
	* The read path can only name the path it WOULD copy to; the store re-raises
	* with the path it DID, so an operator is never sent to a file that does not
	* exist (the copy is best effort).
	*/
	withCorruptPath(corruptPath) {
		return new QuarantinedArchiveError(this.file, this.cause, corruptPath);
	}
};
/**
* Refusal raised by {@link DeviceStore.forgetEndpoints} when the operation
* would leave a record with NO dial candidate.
*
* A record with nothing to dial is worse than the stale address the operator
* wanted gone: every tool would answer `offline` until a RE-PAIR or a PATCH
* with a non-empty `hosts` list writes a fresh one, and the archive would look
* healthy the whole time. The check is ATOMIC — the whole call refuses, so a
* name for the last host cannot remove a different host on its way to failing.
* Nothing is written when this is thrown.
*/
var LastCandidateHostError = class extends Error {
	deviceId;
	constructor(deviceId) {
		super(`device ${deviceId}: refusing to forget the last dial candidate — the record would have nothing to dial. Keep at least one address.`);
		this.name = "LastCandidateHostError";
		this.deviceId = deviceId;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* Preserves an unreadable archive as `<file>.corrupt` (best effort — a failed
* copy must not mask the original problem) and returns the path it landed at.
*/
function quarantine(file) {
	const target = `${file}.corrupt`;
	try {
		copyFileSync(file, target);
		chmodSync(target, FILE_MODE);
		return target;
	} catch (error) {
		console.warn(`device archive ${file} could not be preserved as ${target}:`, error);
		return;
	}
}
/**
* Writes the archive atomically and flushes it to disk.
*
* The archive is serialized into `<file>.tmp`, fsynced, and only then renamed
* over the target. `renameSync` is atomic within one filesystem, so an observer
* (including the next process to start) sees either the whole old archive or
* the whole new one — never the truncated middle. Truncating the target in
* place is what turns a crash or a full disk into an unparsable archive, and
* that is exactly the destruction chain the quarantine path exists to stop.
*
* `mode` only applies when a file is created, and `rename` carries the temp
* file's own mode over to the target, so the temp file is chmod'd explicitly:
* both halves of the swap are 0600, and a pre-existing looser archive is
* re-tightened by the rename rather than left as it was.
*
* `fsync` follows the plan's write-path requirement: a crash must not be able
* to acknowledge a pairing that never reached the disk. The rename itself is
* what makes the *name* switch durable; the data was already flushed before it.
*
* File I/O is synchronous because the store's API is synchronous (per the
* plan's Interfaces) — `list`/`resolve` consume the store directly.
*/
function persistArchive(file, devices) {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.tmp`;
	const fd = openSync(temp, "w", FILE_MODE);
	try {
		writeSync(fd, serializeArchive(devices), void 0, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	chmodSync(temp, FILE_MODE);
	try {
		renameSync(temp, file);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}
/**
* Versioned archive of paired devices, persisted as one 0600 JSON file.
*
* Crash durability: every write is atomic — serialized to `<file>.tmp`, fsynced,
* then renamed over the target — so a crash at any point leaves either the old
* archive or the new one, never a truncated one.
*
* Reads are lazy and synchronous: the archive is loaded on first use and
* migrated to {@link CURRENT_SCHEMA_VERSION} — written back only when the
* stored version actually trails the current one, so re-reading a
* current-version archive is a pure no-op. Writes persist immediately.
*
* Corruption is quarantined, never overwritten: a missing archive is an empty
* one (first run), but an archive that EXISTS and cannot be read or parsed is
* preserved as `<file>.corrupt`, served as an empty read-only view, and every
* subsequent write REFUSES with {@link QuarantinedArchiveError} until an
* operator moves the bad file aside. An archive that reads but declares an
* unsupported schema is rejected loudly instead (a throw from the read path).
*/
var DeviceStore = class {
	#file;
	#devices;
	/**
	* Set when the archive on disk was unreadable and had to be quarantined.
	* While set, {@link #persist} refuses to write — the whole point of the flag
	* is that the bytes on disk are the only remaining copy of the pairings.
	*/
	#quarantine;
	constructor(file) {
		this.#file = file;
	}
	/**
	* Whether the archive has been found unreadable and quarantined.
	*
	* A READ-ONLY PROBE, and deliberately not a `list()`-shaped one. The whole
	* problem it solves is that a quarantined store's empty view is
	* INDISTINGUISHABLE from a genuinely empty one: `list()` returns `[]` either
	* way, so a caller that only looks at the returned array cannot tell "no
	* devices are paired" from "the device list is unknowable". Faces that would
	* otherwise answer with that empty view — every device tool, and the HTTP
	* reads — ask this instead and report the real condition.
	*
	* It consults `#load()` so a store that has never been read still answers
	* truthfully (reading is what DISCOVERS the corruption), and so a store whose
	* archive went bad mid-life is reported as it is NOW rather than as it was at
	* construction. `#load()` cannot throw for this reason: a corrupt archive is
	* quarantined into the empty view rather than propagated.
	*/
	get quarantined() {
		this.#load();
		return this.#quarantine !== void 0;
	}
	/**
	* The quarantine, when there is one: the file, the preservation copy, and the
	* underlying failure. `undefined` for a healthy store.
	*
	* Same read-only contract as {@link quarantined}, for the faces that need to
	* NAME the two files the operator has to look at rather than only report that
	* something is wrong.
	*/
	quarantineInfo() {
		this.#load();
		return this.#quarantine;
	}
	list() {
		return this.#load().map((record) => structuredClone(record));
	}
	/**
	* Resolves a selector to exactly one record, the ambiguous candidates, or a
	* miss.
	*
	* Order of precedence: an exact `deviceId` wins outright, then a prefix of
	* EITHER the `deviceId` or the display name — the one abbreviation every
	* tool documents ("exact deviceId, or a unique prefix of a deviceId or
	* display name"), so a truncated id resolves like a truncated name does.
	* Candidates keep archive order, so the same selector always answers the
	* same list.
	*
	* A miss is its own member ({@link UnresolvedDevice}): nothing matching is
	* not several things matching, and folding the two together made
	* `cherry_devices` answer `ambiguous-device` with `candidates: []` on a
	* machine with a single paired device.
	*
	* AN EMPTY SELECTOR IS A MISS (v0.1.3 review, P3-1). `''.startsWith('')` is
	* true, so the prefix branch used to match EVERY record: one paired device
	* resolved silently to it and several answered `ambiguous` — an answer about
	* a selector that names nothing. The guard sits AFTER the exact branch, not
	* before it, so a record whose own `deviceId` is the empty string still
	* resolves exactly; only the PREFIX branch refuses the empty selector.
	*/
	resolve(device) {
		const devices = this.list();
		const exact = devices.find((record) => record.deviceId === device);
		if (exact !== void 0) return exact;
		if (device === "") return { notFound: true };
		const matches = devices.filter((record) => record.deviceId.startsWith(device) || record.displayName.startsWith(device));
		if (matches.length === 1) return matches[0];
		if (matches.length === 0) return { notFound: true };
		return { ambiguous: matches.map((record) => record.displayName) };
	}
	upsert(record) {
		const insert = assertValidRecord(record);
		const devices = this.#load().filter((existing) => existing.deviceId !== insert.deviceId);
		devices.push(structuredClone(insert));
		this.#persist(devices);
	}
	remove(deviceId) {
		const devices = this.#load().filter((record) => record.deviceId !== deviceId);
		this.#persist(devices);
	}
	/**
	* Merges freshly learned addresses into one record and writes ONLY when that
	* record gained a host (issue #143), returning the number added.
	*
	* It exists so the enrichment is an ARCHIVE operation rather than an
	* `upsert` the assembly assembles by hand, and so a merge that adds nothing
	* never rewrites (and fsyncs) the archive: `connection.endpoints` is asked on
	* every connect, and a stable desktop would otherwise pay a full atomic write
	* per reconnect. The merge runs on a CLONE and is committed as a new list,
	* mirroring `upsert`'s discipline — the store never adopts a caller's object
	* graph, and a write refused at {@link #persist}'s own gate cannot have
	* half-edited the record the archive still holds.
	*
	* `desktopIdentity` is the pin the answering connection belongs to: the
	* record must still name that desktop. A RE-PAIR under the same `deviceId`
	* (the desktop regenerated its identity) would otherwise take an address
	* learned from the previous pairing — a stale candidate whose every dial then
	* fails the Noise pin, permanently, because learning never removes.
	*
	* An unknown `deviceId` is a no-op — the record may have been removed (or
	* re-paired) between the RPC and this write.
	*/
	learnEndpoints(deviceId, endpoints, desktopIdentity) {
		const devices = this.#load();
		const index = devices.findIndex((record) => record.deviceId === deviceId);
		if (index < 0) return 0;
		if (devices[index].desktopIdentity !== desktopIdentity) return 0;
		const merged = structuredClone(devices[index]);
		const added = mergeAdvertisedEndpoints(merged, endpoints);
		if (added === 0) return 0;
		const next = [...devices];
		next[index] = merged;
		this.#persist(next);
		return added;
	}
	/**
	* Learn the desktop's relay endpoint (issue #438) — the relay's sibling of
	* {@link learnEndpoints}, with the same pin guard: a mismatched
	* `desktopIdentity` means the record was re-paired, and the relay belongs to
	* the OLD desktop. A `null` advertisement is NOT a change (see
	* {@link DeviceRecord.relay}). Returns whether the archive was written.
	*/
	learnRelay(deviceId, relay, desktopIdentity) {
		const devices = this.#load();
		const index = devices.findIndex((record) => record.deviceId === deviceId);
		if (index < 0) return false;
		if (devices[index].desktopIdentity !== desktopIdentity) return false;
		const merged = structuredClone(devices[index]);
		if (!mergeAdvertisedRelay(merged, relay)) return false;
		const next = [...devices];
		next[index] = merged;
		this.#persist(next);
		return true;
	}
	/**
	* FORGETS addresses (issue #185): drops each named host from the dial list —
	* host, scheme and port as one unit — and records it so the next
	* advertisement cannot put it back. Returns the hosts that left the dial list
	* (`removed`) and the marks this call added (`marked`).
	*
	* This is the operation learning cannot provide. `connection.endpoints` is
	* asked on every handshake, so an address the desktop still advertises
	* returns after any removal the operator makes by PATCH; forgetting is the
	* explicit decision that outranks it.
	*
	* - Matching is CASE-INSENSITIVE (a PATCHed record keeps the operator's
	*   spelling, the peer's schema lowercases what it advertises), and the mark
	*   records the ARCHIVE's spelling when the host was dialed, the caller's
	*   otherwise.
	* - Naming an address the record does not dial is legal and still marks it:
	*   suppression is the point, and a pre-emptive forget must survive until
	*   the peer advertises the address.
	* - Removing the LAST candidate throws {@link LastCandidateHostError} and
	*   writes NOTHING — no host, no scheme, no port, no mark.
	* - A call that changes no byte (the host was already forgotten) does not
	*   rewrite (or fsync) the archive.
	*
	* The write goes through `#persist` on a CLONE with the result re-validated,
	* so a caller-supplied junk host can never land a record the next read would
	* refuse. An unknown `deviceId` is a no-op, like {@link learnEndpoints}.
	*/
	forgetEndpoints(deviceId, hosts) {
		const devices = this.#load();
		const index = devices.findIndex((record) => record.deviceId === deviceId);
		if (index < 0) return {
			removed: [],
			marked: []
		};
		const merged = structuredClone(devices[index]);
		const wanted = new Set(hosts.map((host) => host.toLowerCase()));
		const removed = merged.hosts.filter((host) => wanted.has(host.toLowerCase()));
		if (removed.length > 0 && removed.length === merged.hosts.length && merged.relay === void 0) throw new LastCandidateHostError(deviceId);
		for (const host of removed) {
			delete merged.security[host];
			delete merged.ports[host];
		}
		merged.hosts = merged.hosts.filter((host) => !wanted.has(host.toLowerCase()));
		const forgotten = merged.forgottenHosts ?? [];
		const known = new Set(forgotten.map((host) => host.toLowerCase()));
		const marked = [];
		for (const host of hosts) {
			const key = host.toLowerCase();
			if (known.has(key)) continue;
			const spelling = removed.find((entry) => entry.toLowerCase() === key) ?? host;
			forgotten.push(spelling);
			known.add(key);
			marked.push(spelling);
		}
		if (removed.length === 0 && marked.length === 0) return {
			removed: [],
			marked: []
		};
		merged.forgottenHosts = forgotten;
		assertValidRecord(merged);
		const next = [...devices];
		next[index] = merged;
		this.#persist(next);
		return {
			removed,
			marked
		};
	}
	/**
	* Lifts a forget mark (issue #185), returning the marks that were removed.
	*
	* It does NOT dial the host again: it only lets the next handshake's
	* advertisement add it back through the ordinary learning path, with the
	* port and scheme the peer reports at that moment. An operator who wants the
	* address back immediately PATCHes it into `hosts`, which clears the mark on
	* the same write.
	*
	* No-op (and no write) when the device is unknown, nothing is forgotten, or
	* none of the named hosts is marked.
	*/
	rememberEndpoints(deviceId, hosts) {
		const devices = this.#load();
		const index = devices.findIndex((record) => record.deviceId === deviceId);
		if (index < 0) return { restored: [] };
		const current = devices[index].forgottenHosts ?? [];
		if (current.length === 0) return { restored: [] };
		const wanted = new Set(hosts.map((host) => host.toLowerCase()));
		const restored = current.filter((host) => wanted.has(host.toLowerCase()));
		if (restored.length === 0) return { restored: [] };
		const merged = structuredClone(devices[index]);
		merged.forgottenHosts = (merged.forgottenHosts ?? []).filter((host) => !wanted.has(host.toLowerCase()));
		const next = [...devices];
		next[index] = merged;
		this.#persist(next);
		return { restored };
	}
	#load() {
		if (this.#devices !== void 0) return this.#devices;
		let archive;
		try {
			archive = readArchive(this.#file);
		} catch (error) {
			if (!(error instanceof QuarantinedArchiveError)) throw error;
			this.#quarantine = error.withCorruptPath(quarantine(error.file));
			console.warn(`device archive ${this.#file} is unreadable and was quarantined; serving an empty read-only archive and refusing all writes until the bad file is moved aside:`, error.cause);
			archive = void 0;
		}
		const devices = archive === void 0 ? [] : archive.devices;
		this.#devices = devices;
		if (archive !== void 0 && archive.schemaVersion < 4) this.#persist(devices);
		return devices;
	}
	#persist(devices) {
		if (this.#quarantine !== void 0) throw this.#quarantine;
		this.#devices = devices;
		persistArchive(this.#file, devices);
	}
};
//#endregion
//#region src/identity.ts
const IDENTITY_FILENAME = "identity.key";
const IDENTITY_MODE = 384;
function identityPath(dataDir) {
	return join(dataDir, IDENTITY_FILENAME);
}
/**
* Parses raw private key bytes through the transport's identity reader.
* Throws when the bytes are not a valid Ed25519 private key.
*/
function parseIdentity(bytes) {
	return {
		key: bytes,
		id: deviceIdentityId(bytes)
	};
}
async function persistIdentity(path, key) {
	await writeFile(path, key, { mode: IDENTITY_MODE });
	await chmod(path, IDENTITY_MODE);
}
/**
* Loads the persistent Ed25519 device identity from `dataDir/identity.key`,
* generating and persisting a new one when the file is missing or corrupt.
*
* The file holds the raw protobuf-encoded private key bytes with 0600
* permissions.
*
* The two failure modes are deliberately NOT treated alike:
*
*  - MISSING (`ENOENT`) is the normal first run: a new identity is generated
*    silently, which is exactly what the caller asked for. ONLY `ENOENT` counts
*    as missing. Every other read failure (EACCES/EISDIR/EIO/…) means bytes are
*    there that this process could not read, and regenerating over them would
*    destroy the only evidence of the previous key — so those take the CORRUPT
*    path below and say so, instead of posing as a quiet first run.
*  - CORRUPT is a data-loss event with a consequence the operator cannot infer
*    from a fresh key alone: the desktop pinned the OLD public key, so every
*    stored pairing is now invalid and will be refused until re-approved. The
*    original bytes are preserved as `<file>.corrupt` and the regeneration is
*    traced on stderr BEFORE it happens, because regenerating silently would
*    destroy the only evidence of what the previous identity was.
*/
async function loadOrCreateIdentity(dataDir) {
	const path = identityPath(dataDir);
	let stored;
	let readError;
	try {
		stored = new Uint8Array(await readFile(path));
	} catch (error) {
		if (error?.code === "ENOENT") return generateIdentity(dataDir, path);
		readError = error;
	}
	try {
		if (stored === void 0) throw readError;
		return parseIdentity(stored);
	} catch (error) {
		const reserved = await quarantineIdentity(path);
		console.error(`[cherry-remote] device identity ${path} is corrupt and could not be parsed (${error instanceof Error ? error.message : String(error)}); it was preserved as ${reserved ?? `${path}.corrupt`} (best effort) and a NEW identity is being generated — every paired device will need re-approval, because the desktop still pins the old public key.`);
		return generateIdentity(dataDir, path);
	}
}
/**
* Copies an unparsable identity file to `<path>.corrupt` so the original bytes
* survive the regeneration. Best effort by design: this runs on the startup
* path, and failing to make a copy must not stop the identity from being
* replaced — the caller reports whatever this returns either way.
*/
async function quarantineIdentity(path) {
	const target = `${path}.corrupt`;
	try {
		await copyFile(path, target);
		await chmod(target, IDENTITY_MODE);
		return target;
	} catch (error) {
		console.warn(`[cherry-remote] identity ${path} could not be preserved as ${target}:`, error);
		return;
	}
}
async function generateIdentity(dataDir, path) {
	const key = await createDeviceIdentity();
	await mkdir(dataDir, { recursive: true });
	await persistIdentity(path, key);
	return parseIdentity(key);
}
//#endregion
//#region src/text.ts
/**
* Bounded rendering for peer- and payload-controlled text (issue #155).
*
* The ONE helper this audit STANDARDISED ON — not the first attempt at the
* idea: `src/diagnostics.ts`'s `truncateErrorMessage` (the diagnostics error
* digest) and `src/rpc/jsonRpcClient.ts`'s `bounded()` (the frame-drop
* warning's classification fields) predate it and stay where they are, for
* their own callers. #155 is where the rendering rule was stated once and
* applied to the SIX sites the audit found — four files: pairing's unknown-key
* warning and stage verdict, the link-recovery line, the two connection error
* lines, and the JSON-RPC notification-handler line. Each was unbounded for a
* different "why not" (a 10 KiB payload cap, a hello-advertised field, the
* 64 KiB record budget), which is exactly how the class of defect recurs: each
* site answered the question for itself.
*
* The rule these helpers establish is stated once, here: bound the text where
* it is RENDERED (never where it is carried — an error message is a value
* until a log line or a verdict makes it text), name the amount removed with
* the `… (+N chars)` marker, and never drop a list ENTRY silently (the
* `(+K more)` count is explicit).
*
* Issue #161 swept the SAME SHAPE at the sites #155 did not name — a catch
* handing an error OBJECT to `console.warn`'s second argument — on the paths
* PEER traffic reaches. One renderer states the answer there, {@link
* failureText}: the message alone, bounded. A purely LOCAL catch keeps the
* object print, deliberately: its stack is the useful part and no peer text
* can reach it (fs quarantine, the host registry, our own listener / settle
* fan-out, a REST route's synchronous construction). The two earlier forms it
* did NOT absorb — `truncateErrorMessage` (the diagnostics digest) and
* `bounded()` (the frame-drop path) — are left alone: each emits a different
* marker (`…[truncated]`, a bare `…`) that callers and docs depend on, so
* folding would change output rather than converge on the rule.
*/
/**
* Clips `text` into `max` characters, the `… (+N chars)` marker included in
* the count. `kept` is a fixed point — the number of removed characters sets
* the marker's own digits — and it is the LARGEST prefix that fits, so a
* caller's ceiling is used without ever being exceeded.
*
* The final guard never ends the kept prefix between a UTF-16 surrogate pair: a
* clip there would emit a lone surrogate, which is not valid unicode text (the
* peer's `unicodeText` params face refuses it) and would travel in a
* user-visible verdict. Dropping one char pays for a marker that can grow by
* one digit at a 9→10 boundary, and the marker is re-derived from the new
* dropped count. Pinned by `tests/unit/text.test.ts` — the branch used to be a
* declared coverage gap while the clip point was private to pairing.
*/
function clipText(text, max) {
	if (text.length <= max) return text;
	let kept = max;
	for (;;) {
		const next = max - `… (+${text.length - kept} chars)`.length;
		if (next === kept) break;
		if (next < 0) return "…".slice(0, max);
		kept = next;
	}
	const before = text.charCodeAt(kept - 1);
	const after = text.charCodeAt(kept);
	if (kept > 0 && before >= 55296 && before <= 56319 && after >= 56320 && after <= 57343) kept -= 1;
	return `${text.slice(0, kept)}… (+${text.length - kept} chars)`;
}
/**
* Renders `items` as a comma-joined list under `limits.max`, each item clipped
* to `limits.itemMax` FIRST. When anything is left out the list says so:
* ` (+K more)` where K is the number of items NOT named.
*
* Caller contract: `itemMax <= max`, so the first item always fits and a list
* carrying a single over-long entry never renders an empty one. The marker
* rides ON TOP of `limits.max` — it is a count, not an item, so the named text
* never has to absorb its length. `[]` renders as `''`.
*
* Pairing's progress line (`stageHosts`) deliberately does NOT use this helper:
* it always shows the FIRST host in full even above its own budget, because
* that host is the run's identity. That is not an oversight, and it is not a
* reason to weaken the contract here.
*/
function boundedJoin(items, limits) {
	const rendered = items.map((item) => clipText(item, limits.itemMax));
	const first = rendered[0];
	if (first === void 0) return "";
	let text = first;
	let shown = 1;
	for (; shown < rendered.length; shown += 1) {
		if (text.length + 2 + rendered[shown].length > limits.max) break;
		text += `, ${rendered[shown]}`;
	}
	const omitted = items.length - shown;
	return omitted > 0 ? `${text} (+${omitted} more)` : text;
}
/**
* Renders ONE caught failure for a log line: the message alone, clipped to
* {@link LOG_TEXT_MAX}.
*
* This is the ONE form a caught failure takes in a PEER-TRIGGERED catch (issue
* #161): a catch reached from peer traffic or a peer-triggered callback. The
* old shape — `console.warn(prefix, error)` — handed the console the OBJECT.
* On Node the console prints the error's name, message and stack (own
* properties only when inspected), so the peer-controlled message and the
* stack were both unbounded; for a defensive catch the stack is the noise.
*
* A caught failure from a purely LOCAL path (an fs copy, the host registry, our
* own observers) keeps the object print: its stack is the useful part and no
* peer text can reach it.
*
* TOTAL by construction: it runs INSIDE catch blocks, so a captured value whose
* `toString` (or an Error subclass whose `message` getter) throws must not
* escape the catch. The extraction is guarded and falls back to the fixed token
* `<unrenderable failure>`.
*/
function failureText(error) {
	try {
		return clipText(error instanceof Error ? error.message : String(error), 240);
	} catch {
		return "<unrenderable failure>";
	}
}
//#endregion
//#region src/rpc/jsonRpcClient.ts
/** Default cap on business requests in flight on a single connection. */
const DEFAULT_MAX_IN_FLIGHT = 8;
/**
* Default per-request timeout in milliseconds.
*
* ALIGNED WITH THE PROTOCOL'S IDLE TERM (v0.1.3 review, P3-4): the peer's
* `remoteLimits.idleMs` is 60,000ms, the window after which the desktop may
* consider the session idle and close it. A client-side timeout SHORTER than
* that decides a request is dead while the peer still considers the session
* live — it turns a slow-but-legal answer into a spurious local failure, and
* (because the connection replays reads) into a second arrival the peer never
* asked for. Waiting at least as long as the peer means every timeout this
* client reports is a real one. `remoteLimits` is not imported here on purpose:
* this module stays free of the protocol package's runtime surface, and the
* value is pinned by the review that set it.
*/
const DEFAULT_TIMEOUT_MS = 6e4;
/** Rejection message used once the channel can no longer carry responses. */
const CHANNEL_CLOSED_MESSAGE = "JSON-RPC channel closed";
/** Bounded number of schema issues quoted in one drop warning. */
const ISSUE_LIMIT = 3;
/**
* Longest peer-supplied identifier (`method` / `id`) quoted in a drop warning.
*
* A LOG-SIZE bound, not a protocol one: the frame has already failed validation
* when this applies, so the peer is either broken or hostile, and the log line
* must not grow with whatever it sent.
*/
const FRAME_FIELD_LIMIT = 120;
/**
* Whether a rejection is this client's "the channel can no longer answer" face.
*
* Exported so the connection layer classifies a dead channel WITHOUT keeping a
* second copy of {@link CHANNEL_CLOSED_MESSAGE}: the literal lives here, in the
* module that produces it, and every consumer asks this predicate instead. Two
* copies of the text are two places to change and one place to forget, and the
* failure mode before this predicate existed was exactly that — see
* {@link writeLossError}.
*/
function isChannelClosedError(error) {
	return error instanceof Error && error.message === CHANNEL_CLOSED_MESSAGE;
}
/**
* The classified error for a FAILED WRITE, with the transport's own diagnosis
* preserved as `cause`.
*
* A write failure means the frame never reached the peer: nothing can adjudicate
* a request that was never sent, which is the transport-loss condition, not a
* peer refusal. The upstream transport raises two such failures on this path —
* "Remote record budget exceeded" (also aborting the connection) and "Remote
* socket unavailable or congested" — and both used to be passed through
* verbatim, so the connection layer (which classifies losses by the channel
* message) neither recognised them nor replayed the read.
*
* The message is therefore the SAME classified face every in-flight request on
* a dead link gets, and the upstream text rides along as `cause` instead of in
* the message: operators keep the diagnosis (a record-budget kill reads
* differently from congestion) while consumers key on one stable signal.
*/
function writeLossError(error) {
	const detail = error instanceof Error ? error : /* @__PURE__ */ new Error(`JSON-RPC write failed (${String(error)})`);
	return new Error(CHANNEL_CLOSED_MESSAGE, { cause: detail });
}
/**
* A request that was NOT answered before its own client-side timeout, as its own
* type rather than a message (issue #21).
*
* The distinction is only observable to a caller that chose the timeout: a
* deadline-bounded walk derives every per-request timeout from its remaining
* budget ({@link JsonRpcClient.request}'s `deadline`), so a timeout there means
* "my budget ran out, stop the walk" — which is a STOP, not a failure of the
* peer or of the request. Matching the message text would make that decision
* depend on wording; the class makes it depend on the event.
*
* The message is unchanged, byte for byte, because it is what every existing
* operator-facing report and test quotes.
*/
var RequestTimeoutError = class extends Error {
	method;
	timeoutMs;
	/**
	* Whether {@link timeoutMs} was DERIVED from the caller's deadline (it was
	* shorter than the requested timeout), i.e. whether the budget is what ran out.
	*
	* This is a positive flag rather than a clock comparison on purpose: a timer
	* may fire a millisecond EARLY, so "has the deadline passed by the time I
	* handle the rejection" is a race, while "my timeout was clamped by it" is a
	* fact about how the error was produced.
	*/
	clampedByDeadline;
	constructor(method, timeoutMs, clampedByDeadline = false) {
		super(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`);
		this.name = "RequestTimeoutError";
		this.method = method;
		this.timeoutMs = timeoutMs;
		this.clampedByDeadline = clampedByDeadline;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* The structured error a peer returns for a request. `code` is the literal
* 1000 the transport reserves for protocol failures; `data.reason` is the
* discriminator consumers switch on.
*/
var JsonRpcRequestError = class extends Error {
	code;
	data;
	constructor(code, message, data) {
		super(message);
		this.name = "JsonRpcRequestError";
		this.code = code;
		this.data = data;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* The peer's own failure discriminator, or `undefined` when it gave none.
*
* `JsonRpcRequestError.data` is `unknown`, so this function IS the definition of
* "the peer classified this failure": the data must be a plain object and
* `reason` must be a string. Every caller compares the answer against a string
* enum (`RATE_LIMITED`, `RESOURCE_EXHAUSTED`, …), so a number or an object in
* that slot would silently never match — which is why this is a judgement rather
* than a field access, and why it lives HERE (#265): it is a property of the
* error class, not of any one consumer.
*
* There were FIVE copies of this rule before — `tools.ts`, `subscriptions.ts`,
* an inline one in `httpApi.ts`, and `rpcReason` in both `connection.ts` and
* `pairing.ts` — and they had already drifted: some excluded arrays from "plain
* object" and others did not, which is exactly the kind of difference that makes
* two faces classify one peer error differently without either of them failing.
*
* No `Array.isArray` guard: `data` is what a peer put on the wire, and a JSON
* array cannot carry a `reason` key, so such a check could never answer
* differently from the plain one — an unreachable guard reads as though there is
* an input that reaches it.
*/
function failureReason(error) {
	if (!(error instanceof JsonRpcRequestError)) return void 0;
	const data = error.data;
	if (typeof data !== "object" || data === null) return void 0;
	const reason = data["reason"];
	return typeof reason === "string" ? reason : void 0;
}
/**
* The JSON-RPC code a server answers when it has no handler for a method:
* `-32601`, `Method not found`.
*
* It arrives with NO `data`, so {@link failureReason} answers `undefined` for it
* — which is the whole reason this predicate exists rather than a `reason`
* comparison. A peer older than the method simply never registered it
* (`json-rpc-2.0`'s `createMethodNotFoundResponse`), and that absence is a
* CAPABILITY verdict for a face the protocol made optional (#381).
*/
const JSONRPC_METHOD_NOT_FOUND = -32601;
/** Whether the peer refused the METHOD itself, rather than anything about the call. */
function isMethodNotFound(error) {
	return error instanceof JsonRpcRequestError && error.code === JSONRPC_METHOD_NOT_FOUND;
}
/** Serialises a frame for the channel; the channel itself carries objects. */
function encodeFrame(value) {
	return JSON.parse(JSON.stringify(value));
}
/**
* Bounded, payload-free description of a dropped frame.
*
* The drop paths fire on frames that FAILED validation, which is exactly the
* set of frames whose contents are least trustworthy — and a peer frame
* carries user content (chat text, tool arguments, file paths). Logging the
* frame itself would therefore publish arbitrary peer-supplied bytes at warn
* level, in a log an operator shares when filing a bug. What an operator
* actually needs is classification: which branch rejected it, the method name
* (a bounded identifier the remote controls, and the only part that routes the
* report), the request id when the frame carries one, and the schema path that
* failed. Everything else stays out.
*
* BOUNDED IN LENGTH TOO, not only in content. `method` and `id` are
* peer-supplied strings, and a hostile or merely broken peer can put a
* megabyte in either: the frame fails validation, and this function then writes
* that megabyte into the operator's log at warn level. Excluding payload fields
* is not enough when the CLASSIFICATION fields are themselves unbounded, so
* both are truncated with an explicit ellipsis (the marker matters — a silently
* clipped value reads as the peer's actual method name, and an operator would
* go looking for a tool that never existed).
*/
function describeFrame(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return `frame is ${value === null ? "null" : Array.isArray(value) ? "an array" : typeof value}`;
	const record = value;
	const parts = [];
	if (typeof record["method"] === "string") parts.push(`method="${bounded(record["method"])}"`);
	if ("id" in record) parts.push(`id=${bounded(JSON.stringify(record["id"]))}`);
	return parts.length === 0 ? "frame has no method or id" : parts.join(" ");
}
/**
* A peer-supplied identifier, clipped to {@link FRAME_FIELD_LIMIT} for logging.
*
* The limit is generous enough to keep every realistic method name and request
* id intact — 120 characters is longer than any name the protocol defines — so
* the clip only ever fires on a frame that is already malformed or hostile.
*/
function bounded(text) {
	return text.length <= FRAME_FIELD_LIMIT ? text : `${text.slice(0, FRAME_FIELD_LIMIT)}…`;
}
/** The zod issue paths of a failed parse, joined for one bounded log line. */
function describeIssues(error) {
	return error.issues.slice(0, ISSUE_LIMIT).map((issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`).join("; ");
}
/**
* The full, payload-free drop warning: the branch that rejected the frame, its
* classification, and the validation-error path that explains the rejection.
*/
function dropWarning(branch, value, error) {
	return `[cherry-remote] dropped invalid JSON-RPC ${branch} (${describeFrame(value)}): ${describeIssues(error)}`;
}
/**
* JSON-RPC 2.0 client riding on a Noise-encrypted `SecureChannel`.
*
* The published transport package ships only a server, so this layer owns the
* client half: id-keyed request/response correlation, in-flight limits, request
* timeouts, and schema validation in both directions. One instance per
* connection keeps multi-device dispatch isolated by construction.
*/
var JsonRpcClient = class {
	channel;
	/**
	* Current admission cap. Mutable (unlike the other options) because the peer
	* reports its own concurrent-request allowance in `connection.hello`, and the
	* spec's half-the-report rule (§3.4) can only be honoured once that reply has
	* been seen — which is after this client was constructed.
	*/
	maxInFlight;
	defaultTimeoutMs;
	nextId = 0;
	pending = /* @__PURE__ */ new Map();
	handlers = [];
	inFlight = 0;
	queue = [];
	disposed = false;
	reading = false;
	/**
	* Set once the channel is known dead. Kept separate from `disposed` because
	* the two differ in who may still act: a closed channel is terminal for
	* requests, while `disposed` is a deliberate local shutdown.
	*/
	closed = false;
	constructor(channel, opts = {}) {
		this.channel = channel;
		this.maxInFlight = opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
		this.defaultTimeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.startReadLoop();
	}
	request(method, params, opts) {
		if (this.disposed) return Promise.reject(/* @__PURE__ */ new Error("JSON-RPC client disposed"));
		if (this.closed) return Promise.reject(/* @__PURE__ */ new Error(CHANNEL_CLOSED_MESSAGE));
		const id = this.nextId;
		this.nextId += 1;
		const envelope = {
			jsonrpc: "2.0",
			id,
			method,
			...params === void 0 ? {} : { params }
		};
		const parsed = jsonRpcRequestSchema.safeParse(envelope);
		if (!parsed.success) return Promise.reject(/* @__PURE__ */ new Error(`Invalid JSON-RPC request for method "${method}"`));
		const requestedTimeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
		const timeoutFor = () => {
			const remainingMs = opts?.deadline === void 0 ? void 0 : opts.deadline - performance.now();
			if (remainingMs === void 0) return {
				timeoutMs: requestedTimeoutMs,
				clipped: false
			};
			const clampedMs = Math.max(1, Math.ceil(remainingMs));
			return clampedMs < requestedTimeoutMs ? {
				timeoutMs: clampedMs,
				clipped: true
			} : {
				timeoutMs: requestedTimeoutMs,
				clipped: false
			};
		};
		return new Promise((resolve, reject) => {
			const send = (abortError) => {
				if (this.disposed || abortError !== void 0) {
					reject(abortError ?? /* @__PURE__ */ new Error("JSON-RPC client disposed"));
					return;
				}
				if (this.closed) {
					reject(/* @__PURE__ */ new Error(CHANNEL_CLOSED_MESSAGE));
					for (const send of this.queue.splice(0, this.queue.length)) send();
					return;
				}
				const { timeoutMs, clipped } = timeoutFor();
				const timer = setTimeout(() => {
					this.finish(id, new RequestTimeoutError(method, timeoutMs, clipped));
				}, timeoutMs);
				this.pending.set(id, {
					resolve,
					reject,
					timer
				});
				this.inFlight += 1;
				this.channel.write(encodeFrame(parsed.data)).catch((error) => {
					this.closed = true;
					const pending = this.pending.get(id);
					if (pending === void 0) return;
					this.release(id);
					pending.reject(writeLossError(error));
				});
			};
			if (this.inFlight < this.maxInFlight) send();
			else this.queue.push(send);
		});
	}
	onNotification(handler) {
		this.handlers.push(handler);
	}
	/**
	* Resizes the admission window: `n` is the new cap on requests that may be in
	* flight at once. Only ADMISSIONS are affected — requests already in flight
	* are never cancelled, re-queued, or rejected, because they have already been
	* written to the peer and the peer counts arrivals, not intentions.
	*
	* Shrinking takes effect immediately for new admissions: with more requests
	* in flight than the new cap, the queue simply drains back down to it before
	* anything further is admitted. Growing the window drains the queue at once.
	*
	* The cap is floored at 1: a cap of 0 would queue every request forever with
	* no event that could ever release one, which is a deadlock, not a limit.
	*/
	updateMaxInFlight(n) {
		if (!Number.isFinite(n)) return;
		this.maxInFlight = Math.max(1, Math.floor(n));
		this.drainQueue();
	}
	/**
	* Admits queued requests while the window has room.
	*
	* The bound is re-checked every iteration because `send()` is what increments
	* `inFlight`, and it can also reject without incrementing (disposed or
	* aborted), which must not spin this loop forever.
	*/
	drainQueue() {
		while (this.queue.length > 0 && this.inFlight < this.maxInFlight) {
			const before = this.inFlight;
			this.queue.shift()();
			if (this.inFlight === before) return;
		}
	}
	dispose() {
		if (this.disposed) return;
		this.disposed = true;
		this.failAll("JSON-RPC client disposed");
	}
	/**
	* Tears the client down because its LINK went away, not because the local
	* side chose to stop using it.
	*
	* The distinction is the whole point of a separate entry point. `dispose()`
	* describes this object's own lifetime ("this client was disposed"), which is
	* an internal-sounding statement about the plugin's bookkeeping; a caller
	* holding an in-flight request needs to hear about the DEVICE — the spec §6
	* `{device, state}` condition — and this is the message every layer above
	* already classifies as a dead channel. So the link-loss path fails in flight
	* with {@link CHANNEL_CLOSED_MESSAGE}, exactly as the read loop's own
	* channel-death path does, and marks the client `closed` so a request issued
	* after the loss fails fast with the same face instead of queueing onto a
	* socket that no longer exists.
	*
	* `disposed` is set too — nothing may use this client again — but it is set
	* AFTER the rejection, so the message a caller sees is the link-loss one.
	*/
	disposeForLinkLoss() {
		if (this.disposed) return;
		this.closed = true;
		this.failAll(CHANNEL_CLOSED_MESSAGE);
		this.disposed = true;
	}
	/**
	* Rejects every request that can no longer be answered — both those in flight
	* and those still queued — with one structured error, and clears the queue so
	* no queued request is silently dropped.
	*/
	failAll(message) {
		const error = new Error(message);
		for (const [, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		this.inFlight = 0;
		const queued = this.queue.splice(0, this.queue.length);
		for (const send of queued) send(error);
	}
	/** Settles one pending request and releases its in-flight slot. */
	finish(id, error) {
		const pending = this.pending.get(id);
		if (pending === void 0) return;
		this.release(id);
		pending.reject(error);
	}
	resolve(id, value) {
		const pending = this.pending.get(id);
		if (pending === void 0) return;
		this.release(id);
		pending.resolve(value);
	}
	/**
	* Removes bookkeeping for one id and admits the next queued request, but only
	* if the window has room. The room check is not redundant with the one in
	* `request`: the cap can shrink while requests are in flight
	* ({@link updateMaxInFlight}), and an unconditional admit here would let the
	* shrunk window be refilled straight back to the old width.
	*/
	release(id) {
		const pending = this.pending.get(id);
		if (pending === void 0) return;
		this.pending.delete(id);
		clearTimeout(pending.timer);
		this.inFlight -= 1;
		this.drainQueue();
	}
	/**
	* Drains the channel until it closes. Frames are dispatched in a fixed order:
	* (a) no `id` → notification, (b) `id` + `method` → request, (c) any other
	* `id` frame → response. A frame matching no branch is dropped with a warning
	* so a forward-compatible peer can never crash the client.
	*/
	startReadLoop() {
		if (this.reading) return;
		this.reading = true;
		(async () => {
			for (;;) {
				let frame;
				try {
					frame = await this.channel.read();
				} catch {
					if (!this.disposed) {
						this.closed = true;
						this.failAll(CHANNEL_CLOSED_MESSAGE);
					}
					return;
				}
				if (this.disposed) return;
				try {
					this.dispatch(frame);
				} catch (error) {
					console.warn(`[cherry-remote] dropped unparsable JSON-RPC frame (${error instanceof Error ? error.message : String(error)})`);
				}
			}
		})();
	}
	dispatch(frame) {
		const value = typeof frame === "string" ? JSON.parse(frame) : frame;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			console.warn(`[cherry-remote] dropped non-object JSON-RPC frame (${describeFrame(value)})`);
			return;
		}
		const record = value;
		if (!("id" in record)) {
			const parsed = jsonRpcNotificationSchema.safeParse(value);
			if (!parsed.success) {
				console.warn(dropWarning("notification", value, parsed.error));
				return;
			}
			const { method, params } = parsed.data;
			for (const handler of [...this.handlers]) try {
				handler(method, params);
			} catch (error) {
				console.warn(`[cherry-remote] notification handler for "${bounded(method)}" threw: ${failureText(error)}`);
			}
			return;
		}
		if ("method" in record) {
			const parsed = jsonRpcRequestSchema.safeParse(value);
			if (!parsed.success) {
				console.warn(dropWarning("request", value, parsed.error));
				return;
			}
			console.warn(`[cherry-remote] ignoring inbound JSON-RPC request "${parsed.data.method}" (client does not serve requests)`);
			return;
		}
		const parsed = jsonRpcResponseSchema.safeParse(value);
		if (!parsed.success) {
			console.warn(dropWarning("response", value, parsed.error));
			return;
		}
		const response = parsed.data;
		if (!("id" in response) || typeof response.id !== "number") {
			console.warn("[cherry-remote] dropped JSON-RPC response with unknown id");
			return;
		}
		if ("error" in response) {
			const { code, message, data } = response.error;
			const known = data !== null && typeof data === "object" && remoteFailureSchema.safeParse(data).success;
			this.reject(response.id, new JsonRpcRequestError(code, message, known ? data : void 0));
			return;
		}
		this.resolve(response.id, response.result);
	}
	reject(id, error) {
		const pending = this.pending.get(id);
		if (pending === void 0) return;
		this.release(id);
		pending.reject(error);
	}
};
//#endregion
//#region src/rpc/relaySocket.ts
function relaySocketFactory(options = {}, Impl = WebSocket) {
	let lastFailure;
	const factory = ((url, protocols) => new RelayWebSocketAdapter(new Impl(url, protocols, options), (message) => {
		lastFailure = message;
	}));
	factory.lastFailure = () => lastFailure;
	return factory;
}
var RelayWebSocketAdapter = class {
	#ws;
	#message = /* @__PURE__ */ new Set();
	#open = /* @__PURE__ */ new Set();
	#close = /* @__PURE__ */ new Set();
	#error = /* @__PURE__ */ new Set();
	#opened = false;
	#onFailure;
	constructor(ws, onFailure) {
		this.#ws = ws;
		this.#onFailure = onFailure;
		ws.binaryType = "arraybuffer";
		ws.on("message", (data, isBinary) => {
			const payload = isBinary ? binaryPayload(data) : textPayload(data);
			for (const listener of [...this.#message]) listener({ data: payload });
		});
		ws.on("open", () => {
			this.#opened = true;
			for (const listener of [...this.#open]) listener();
		});
		ws.on("close", () => {
			for (const listener of [...this.#close]) listener();
		});
		ws.on("error", (error) => {
			this.#onFailure?.(error?.message ?? "");
			for (const listener of [...this.#error]) listener();
		});
	}
	get binaryType() {
		return this.#ws.binaryType;
	}
	set binaryType(type) {
		this.#ws.binaryType = type;
	}
	get readyState() {
		return this.#ws.readyState;
	}
	get bufferedAmount() {
		return this.#ws.bufferedAmount;
	}
	get protocol() {
		return this.#ws.protocol;
	}
	send(data) {
		if (this.#ws.readyState !== 1) return 0;
		try {
			this.#ws.send(data);
			return;
		} catch {
			return 0;
		}
	}
	close(code, reason) {
		this.#ws.close(code, reason);
	}
	addEventListener(type, listener) {
		if (type === "message") this.#message.add(listener);
		else if (type === "close") this.#close.add(listener);
		else if (type === "error") this.#error.add(listener);
		else {
			if (this.#opened) {
				queueMicrotask(() => listener());
				return;
			}
			this.#open.add(listener);
		}
	}
	removeEventListener(type, listener) {
		if (type === "message") this.#message.delete(listener);
		else if (type === "close") this.#close.delete(listener);
		else if (type === "error") this.#error.delete(listener);
		else this.#open.delete(listener);
	}
};
function textPayload(data) {
	if (typeof data === "string") return data;
	if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
	return String(data);
}
function binaryPayload(data) {
	if (data instanceof ArrayBuffer) return data;
	if (Array.isArray(data)) return toArrayBuffer(Buffer.concat(data));
	if (data instanceof Uint8Array) return toArrayBuffer(data);
	return toArrayBuffer(Buffer.from(data));
}
function toArrayBuffer(bytes) {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}
//#endregion
//#region src/rpc/wsAdapter.ts
/**
* Wraps a `ws` library WebSocket in the `RemoteSocket` shape consumed by
* `RemoteSocketStream` from `@cherrystudio/remote-transport`.
*/
function toRemoteSocket(ws) {
	const messageListeners = /* @__PURE__ */ new Set();
	const closeListeners = /* @__PURE__ */ new Set();
	const errorListeners = /* @__PURE__ */ new Set();
	ws.binaryType = "arraybuffer";
	ws.on("message", (data) => {
		for (const listener of [...messageListeners]) listener({ data });
	});
	ws.on("close", () => {
		for (const listener of [...closeListeners]) listener();
	});
	ws.on("error", () => {
		for (const listener of [...errorListeners]) listener();
	});
	return {
		get binaryType() {
			return ws.binaryType;
		},
		set binaryType(type) {
			ws.binaryType = type;
		},
		get bufferedAmount() {
			return ws.bufferedAmount;
		},
		get readyState() {
			return ws.readyState;
		},
		send(data) {
			ws.send(data);
		},
		close(code, reason) {
			ws.close(code, reason);
		},
		addEventListener(type, listener) {
			if (type === "message") messageListeners.add(listener);
			else if (type === "close") closeListeners.add(listener);
			else errorListeners.add(listener);
		},
		removeEventListener(type, listener) {
			if (type === "message") messageListeners.delete(listener);
			else if (type === "close") closeListeners.delete(listener);
			else errorListeners.delete(listener);
		}
	};
}
//#endregion
//#region src/atomicFile.ts
/**
* Crash-durable atomic replacement of one small UTF-8 file.
*
* This is a deliberate REPLICA of `deviceStore.ts`'s `persistArchive` sequence
* (`.tmp` + fsync + chmod 0600 + rename), not a shared helper extracted from it:
* the device archive is an existing subsystem the scope work must not touch
* (spec §3's 永不 non-goal), so the two writers stay independent even though the
* sequence is the same. A future fix to one must be applied to the other.
*
* Why each step is here, in order:
*
*  - `mkdirSync(dirname(file))` — the file's directory is the plugin's own data
*    directory and may not exist on first run; the sequence must not fail there.
*  - `openSync(temp, 'w', mode)` + `writeSync` + `fsyncSync` — the bytes reach
*    the disk before the name switches, so a crash cannot leave a rename that
*    points at unwritten data.
*  - `closeSync` in `finally` — the descriptor is released even if the write or
*    the fsync throws.
*  - `chmodSync(temp, mode)` — `mode` on `open` only applies when the file is
*    CREATED and is masked by the process umask, while `rename` carries the temp
*    file's mode onto the target: chmod'ing the temp explicitly makes both
*    halves of the swap exactly `mode` and re-tightens a pre-existing looser
*    file instead of leaving it as it was.
*  - `renameSync(temp, file)` — the switch itself: a reader sees either the
*    complete old file or the complete new one, never a truncated one. The
*    WHOLE sequence from the `open` that creates the temp to the `rename` that
*    consumes it sits inside ONE cleanup window: any throw in between — the
*    write, the fsync, the close, the chmod, not just the rename — drops the
*    temp file (best effort) so a half-written file is not left for the next
*    reader to trip over, and the original error is what propagates — the
*    target was never touched.
*
* Synchronous by design: the scope document's write path must complete inside
* one uninterruptible critical section (no `await` between validating the
* expected revision and committing the write, spec §6.3).
*/
function writeFileAtomicSync(file, text, mode = 384) {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.tmp`;
	try {
		const fd = openSync(temp, "w", mode);
		try {
			writeSync(fd, text, void 0, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		chmodSync(temp, mode);
		renameSync(temp, file);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {}
		throw error;
	}
}
/**
* The default scope: nobody, write-enabled.
*
* This is what a missing file reads as (first run), and it is also the exact
* shape every unreadable/invalid document falls back to. It carries NO
* `updatedAt` key — the absence is load-bearing, because assertion ① compares
* a fresh state's document to this constant with a deep-equality check.
*/
const DEFAULT_SCOPE = {
	version: 1,
	revision: 0,
	mode: "selected",
	workspaceIds: []
};
/** The id comparison contract: `String(value).trim()`, on both sides. */
function normalizeWorkspaceId(value) {
	return String(value).trim();
}
/**
* Boundary normalization of one registry item.
*
* The registry's return type is not ours to assume (its ids are not guaranteed
* to be strings), so every text field goes through `String(...)`: an item with
* no usable id or path is `undefined` and is dropped by the caller, while
* `sessionIds` that is not an array degrades to `[]` rather than throwing.
*/
function toScopeWorkspace(raw, registry) {
	if (!isRecord$3(raw)) return void 0;
	const id = usableText(raw.id);
	if (id === void 0) return void 0;
	let path = usableText(raw.path);
	if (path === void 0) {
		const environmentId = usableText(raw.defaultEnvironmentId);
		if (environmentId !== void 0 && registry?.environments !== void 0) try {
			path = usableText(registry.environments.mainDirectory(environmentId));
		} catch {}
	}
	if (path === void 0) return void 0;
	return {
		id,
		title: raw.title === void 0 || raw.title === null ? "" : String(raw.title),
		path,
		sessionIds: Array.isArray(raw.sessionIds) ? raw.sessionIds.map((value) => String(value)) : []
	};
}
/** The one version-guard sentence the save refusal and the degraded note share. */
const SCOPE_VERSION_GUARD = "作用域文档版本与本插件支持的不一致（高于或低于皆同一条守卫）：本插件支持 version 1";
/** The normalized form `setWorkspaces` stores, computed without mutating state. */
function normalizeWorkspaceList(list, registry) {
	return list.map((raw) => toScopeWorkspace(raw, registry)).filter((workspace) => workspace !== void 0);
}
/**
* The visibility strictness order (B9), and the single implementation of it that
* the visibility layer, diagnostics, the settings page and the tests share.
*
* `global` is visible for any id — including `undefined`, which is why a
* `global` document never denies an agent for lack of a judgement.
* `selected` is fail-closed: a hit is visible, and a miss, `undefined`, or an
* empty list is not. Both sides of the comparison are normalized through
* {@link normalizeWorkspaceId} first; normalizing still unequal means "not a
* match" — no case folding and no path-level guessing.
*/
function isVisible(doc, workspaceId) {
	if (doc.mode === "global") return true;
	if (workspaceId === void 0) return false;
	const wanted = normalizeWorkspaceId(workspaceId);
	return doc.workspaceIds.some((id) => normalizeWorkspaceId(id) === wanted);
}
/**
* One judgement record.
*
* `visible` is computed in exactly this one place, from {@link isVisible} alone
* — never from `status`, and never from the list's health or the presence of a
* `cwd`. The optional fields are OMITTED when absent rather than set to
* `undefined`, so `Object.hasOwn` still tells "there is no workspace" from
* "there is one".
*/
function judged(doc, agent, status, workspaceId, reason) {
	return {
		agentId: agent.id,
		status,
		...workspaceId === void 0 ? {} : { workspaceId },
		visible: isVisible(doc, workspaceId),
		reason,
		...agent.cwd === void 0 ? {} : { cwd: agent.cwd }
	};
}
/**
* A workspace as a `reason` fragment: the title when the registry supplied one,
* and always the id. This reason travels to the settings page, so it has to name
* a workspace a reader can resolve — the tuple is what makes that true for a
* titleless item (B6).
*/
function describeWorkspace(workspace) {
	return workspace.title === "" ? `工作区 ${workspace.id}` : `工作区「${workspace.title}」(${workspace.id})`;
}
/**
* The one "input → normalized document" entry point; both `load()` and `save()`
* go through it, so the document shape exists in exactly one place.
*
* `input` is either the text read from disk or an already-parsed value.
*  - unparsable text, a type-invalid `version` (missing / non-numeric / a
*    string), or any other invalid field ⇒ `problem: 'parse'` and the STRICT
*    side (`selected` + empty): the caller warns through the existing carrier
*    and the document stays writable (B9);
*  - a type-legal `version` other than {@link SCOPE_DOC_VERSION} ⇒
*    `problem: 'version-unsupported'`, the same strict side, and a read-only
*    degradation the caller records (never a silent "the user selected
*    nothing"). That branch is decided by `version` ALONE, before the remaining
*    field checks: a newer format plausibly carries fields this build cannot
*    parse, and letting that combination read as a parse failure would hand a
*    newer document back as WRITABLE — the exact opposite of the latch's
*    purpose;
*  - otherwise the normalized document, with `workspaceIds` de-duplicated and
*    stably sorted ascending by string comparison. The stored literals are
*    never rewritten — comparison normalization is `isVisible`'s job.
*
* `parseScopeDoc` deliberately does not exist as a separate export: this is the
* only entry, module-internal helpers included.
*/
function normalizeScope(input) {
	const parsed = parseScopeInput(input);
	if (!parsed.ok) return {
		doc: strictScope(),
		problem: "parse"
	};
	const value = parsed.value;
	if (!isRecord$3(value)) return {
		doc: strictScope(),
		problem: "parse"
	};
	const { version, revision } = value;
	if (!isFiniteNumber(version)) return {
		doc: strictScope(),
		problem: "parse"
	};
	if (version !== 1) return {
		doc: strictScope(),
		problem: "version-unsupported"
	};
	if (!isFiniteNumber(revision)) return {
		doc: strictScope(),
		problem: "parse"
	};
	const fields = readScopeFields(value);
	if (fields === void 0) return {
		doc: strictScope(),
		problem: "parse"
	};
	const updatedAt = value.updatedAt;
	if (updatedAt !== void 0 && typeof updatedAt !== "string") return {
		doc: strictScope(),
		problem: "parse"
	};
	return { doc: updatedAt === void 0 ? {
		version,
		revision,
		mode: fields.mode,
		workspaceIds: fields.workspaceIds
	} : {
		version,
		revision,
		updatedAt,
		mode: fields.mode,
		workspaceIds: fields.workspaceIds
	} };
}
/**
* A fresh strict-side document: {@link DEFAULT_SCOPE}'s fields with its own
* `workspaceIds` array, so a caller can never mutate the shared constant.
*/
function strictScope() {
	return {
		...DEFAULT_SCOPE,
		workspaceIds: []
	};
}
/** `JSON.parse` for text input; any other value is taken as already parsed. */
function parseScopeInput(input) {
	if (typeof input !== "string") return {
		ok: true,
		value: input
	};
	try {
		return {
			ok: true,
			value: JSON.parse(input)
		};
	} catch {
		return { ok: false };
	}
}
function isRecord$3(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}
/** `String(value).trim()`, or `undefined` when there is nothing usable. */
function usableText(value) {
	if (value === void 0 || value === null) return void 0;
	const text = String(value).trim();
	return text === "" ? void 0 : text;
}
/**
* The field-and-type validation shared by the PUT body and the document: `mode`
* must be one of the two modes and `workspaceIds` must be an array of strings.
* Registry-outside ids are NOT a validation failure — pruning is their ruling
* (B14). The returned ids are de-duplicated and sorted.
*/
function readScopeFields(value) {
	if (!isRecord$3(value)) return void 0;
	const mode = value.mode;
	if (mode !== "global" && mode !== "selected") return void 0;
	const raw = value.workspaceIds;
	if (!Array.isArray(raw)) return void 0;
	const ids = [];
	for (const id of raw) {
		if (typeof id !== "string") return void 0;
		ids.push(id);
	}
	return {
		mode,
		workspaceIds: [...new Set(ids)].sort()
	};
}
/** The on-disk form, matching the shape the rest of the repo writes. */
function serializeScope(doc) {
	return `${JSON.stringify(doc, null, 2)}\n`;
}
/**
* In-memory authority over the scope document.
*
* A missing file is the default scope (D3) and is SILENT — no warn, no note.
* Anything else unreadable lands on the strict side with one warn. The document
* is read at most once per state (`load()` is idempotent), and every read
* accessor loads lazily, so a caller cannot observe a half-initialized state.
*
* The workspace list has exactly three states, fixed by the shape of
* `setWorkspaces`' argument: 未读 (never called — the initial state, written by
* nobody), 读成功 (a non-empty array), 读失败 (`undefined` OR an empty array).
* `[]` counting as read failure is the point of B16: reading an empty registry
* as "every id is gone" would silently prune the user's whole selection.
* `setWorkspaces` is the ONLY production writer, and it holds the only write
* site of the `workspace-list` note in this codebase (added when a read fails,
* dropped again when one succeeds — the note is state, not history, R8).
*
* From Task 3 on this class also owns the judgement: `rebuild()` is the only
* asynchronous method here and the only caller of `setWorkspaces`; it builds one
* whole generation — the registry list, the canonical path map, the per-agent
* judgements and the `pathUnmatched` diagnostics — and swaps it in at once,
* while `judgement()` and `pathUnmatched()` are synchronous reads of it.
*/
var ToolScopeState = class {
	#file;
	#log;
	#loaded = false;
	/**
	* Bumped by every round START and by every writer that voids derived state
	* (`save`, `invalidateDerived`). A round commits only while its token still
	* matches: a late round must not restore a previous mount's judgements.
	*/
	#generation = 0;
	#doc = strictScope();
	/** Set when the on-disk document declared a version this build cannot use. */
	#versionUnsupported = false;
	/** Same source ⇒ one entry, latest reason; different sources coexist. */
	#degraded = /* @__PURE__ */ new Map();
	#host = {
		state: "pending",
		capable: false,
		reason: "等待宿主注入 agents / workspaceRegistry"
	};
	#listState = "unread";
	#workspaces = [];
	/** The current generation's canonical path map: entity path ⇒ workspaceId. */
	#pathMap = /* @__PURE__ */ new Map();
	/** The current generation's per-agent judgements. `rebuild()` replaces it whole. */
	#judgements = /* @__PURE__ */ new Map();
	/** cwd samples that resolved outside the registry: diagnostics, NOT degraded. */
	#pathUnmatched = [];
	constructor(options) {
		this.#file = options.file;
		this.#log = options.log;
	}
	/** Reads the document once. Idempotent, and never throws (B9). */
	load() {
		this.#ensureLoaded();
	}
	/** The current document. The returned object IS the authoritative one. */
	doc() {
		this.#ensureLoaded();
		return this.#doc;
	}
	/** The degradation notes, one per source; `[]` means no degradation. */
	degraded() {
		this.#ensureLoaded();
		return [...this.#degraded.values()];
	}
	/** Records a note: same source replaces the reason, other sources survive. */
	noteDegraded(note) {
		this.#degraded.set(note.source, {
			source: note.source,
			reason: note.reason
		});
	}
	/** The host capability tri-state, as written by the host integration layer.
	* Returned as a COPY under a `Readonly` type: `setHost` is its only writer. */
	host() {
		return { ...this.#host };
	}
	setHost(next) {
		this.#host = next;
	}
	/**
	* The workspace list's single write site.
	*
	* A non-empty array is an authoritative read (reconcile and prune, and the
	* `workspace-list` note is dropped here because a later read succeeded);
	* `undefined` or `[]` is a read FAILURE — the list becomes unavailable, the
	* judgement goes fail-closed for `selected`, the write side is refused (503)
	* and the `workspace-list` note is recorded right here, once, and nowhere
	* else.
	*/
	setWorkspaces(list, registry) {
		if (list === void 0 || list.length === 0) {
			this.#listState = "unavailable";
			this.#workspaces = [];
			this.noteDegraded({
				source: "workspace-list",
				reason: "工作区列表不可用（注册表读取失败或返回空表）；判定 fail-closed，写侧拒绝"
			});
			return;
		}
		this.#listState = "read";
		this.#clearDegraded("workspace-list");
		this.#workspaces = normalizeWorkspaceList(list, registry);
	}
	/**
	* The normalized registry list; `[]` for both 未读 and 读失败.
	*
	* A DETACHED copy (`readonly` on the outside, fresh objects inside), like the
	* sibling reader `degraded()`: the live generation may only be changed by its
	* own writers (`setWorkspaces`, `rebuild`), never by a caller that happens to
	* hold the array.
	*/
	workspaces() {
		return this.#workspaces.map((workspace) => ({
			...workspace,
			sessionIds: [...workspace.sessionIds]
		}));
	}
	/**
	* Document ids the registry no longer has (B14), for the settings page.
	*
	* `[]` for 未读 and for 读失败 as well as for a clean document: "cannot read
	* the list" must never be presented as "every id is stale".
	*/
	staleWorkspaceIds() {
		this.#ensureLoaded();
		if (this.#listState !== "read") return [];
		const known = this.#knownWorkspaceIds();
		return this.#doc.workspaceIds.filter((id) => !known.has(normalizeWorkspaceId(id)));
	}
	/**
	* Recomputes ONE generation — the canonical path map, the per-agent judgement
	* cache and the `pathUnmatched` diagnostics — and swaps it in with a single
	* assignment. The only asynchronous method on this class.
	*
	* The build order is fixed: the list first (`setWorkspaces` is its only
	* production writer, `[]` counting as a read failure exactly as `undefined`
	* does), then the map keyed on each item's ENTITY path, then one judgement per
	* agent. Everything the readers see is built into locals, so a rebuild still
	* awaiting `resolveByPath` leaves them on the PREVIOUS generation instead of
	* exposing a half-built map.
	*/
	async rebuild(registry, agents) {
		this.#ensureLoaded();
		const generation = ++this.#generation;
		const doc = this.#doc;
		let listed;
		let listAvailable = false;
		try {
			const raw = registry.list();
			if (Array.isArray(raw) && raw.length > 0) {
				listed = raw;
				listAvailable = true;
			}
		} catch (error) {
			this.#warn("工作区注册表 list() 抛出，按 B16 视为列表不可用（判定 fail-closed，写侧拒绝）", error);
		}
		this.setWorkspaces(listed, registry);
		if (!listAvailable) {
			this.#pathMap = /* @__PURE__ */ new Map();
			this.#judgements = /* @__PURE__ */ new Map();
			this.#pathUnmatched = [];
		}
		const workspaces = this.#workspaces;
		const pathMap = /* @__PURE__ */ new Map();
		const resolveByPath = registry.resolveByPath;
		if (typeof resolveByPath === "function") for (const workspace of workspaces) {
			let entity;
			try {
				entity = await resolveByPath.call(registry, workspace.path);
			} catch (error) {
				this.#warn(`工作区注册表项 ${workspace.path} 的路径解析失败（resolveByPath reject）；本轮跳过该项，其余项与全部 agent 的判定不受影响`, error);
				continue;
			}
			const resolved = entity === void 0 ? void 0 : toScopeWorkspace(entity, registry);
			if (resolved === void 0) continue;
			pathMap.set(resolved.path, resolved.id);
		}
		else {
			this.noteDegraded({
				source: "path-normalization",
				reason: "宿主无 resolveByPath，路径匹配退化为大小写敏感字符串等价（不做 realpath）；符号链接或拼写差异下规则二可能不命中，此时只剩 sessionIds 一条路"
			});
			for (const workspace of workspaces) pathMap.set(workspace.path, workspace.id);
		}
		const judgements = /* @__PURE__ */ new Map();
		const pathUnmatched = [];
		for (const agent of agents) {
			const judgement = await this.#judge({
				doc,
				workspaces,
				registry,
				pathMap,
				listAvailable
			}, agent);
			judgements.set(agent.id, judgement);
			if (judgement.status === "no-match" && judgement.cwd !== void 0) pathUnmatched.push({
				agentId: judgement.agentId,
				cwd: judgement.cwd
			});
		}
		if (generation !== this.#generation) return {
			listAvailable,
			agents: agents.length,
			resolved: 0,
			unresolved: 0,
			pathUnmatched: 0,
			discarded: true
		};
		this.#pathMap = pathMap;
		this.#judgements = judgements;
		this.#pathUnmatched = pathUnmatched;
		let resolved = 0;
		let unresolved = 0;
		for (const judgement of judgements.values()) if (judgement.status === "resolved") resolved += 1;
		else if (judgement.status === "unresolved") unresolved += 1;
		return {
			listAvailable,
			agents: agents.length,
			resolved,
			unresolved,
			pathUnmatched: pathUnmatched.length,
			discarded: false
		};
	}
	/** The current generation's judgement for one agent, or a cache miss. */
	judgement(agentId) {
		return this.#judgements.get(agentId);
	}
	/**
	* "May this agent be offered the scope-governed tools at all?" — the
	* id-only view of the judgement, kept for callers that hold no Agent object.
	*
	* It is a COMPOSITION of the two things this class already owns, never a
	* second judgement: {@link isVisible} over the current document and the
	* agent's own `workspaceId`. A cache miss passes `undefined` straight
	* through, which is the documented fail-closed reading — `global` answers
	* `true` for any id including that one, `selected` answers `false`. An agent
	* the cache has never seen is exactly the window before the first judgement
	* lands, and it must fail closed rather than throw.
	*
	* LATE-BOUND BY CONSTRUCTION: nothing here is cached beyond the generation,
	* so a config save or a `rebuild()` changes the answer immediately.
	*/
	visibleFor(agentId) {
		return isVisible(this.doc(), this.judgement(agentId)?.workspaceId);
	}
	/**
	* The same question answered with the AGENT in hand (#343) — the predicate
	* the scope host hands to the included registry's per-agent `set`.
	*
	* It composes the cached judgement with {@link resolveNow}: the Agent carries
	* its `cwd`, so a brand-new agent is judged on its first evaluation instead
	* of waiting for the async generation. A genuinely unresolved `cwd` (only
	* realpath can decide) still answers fail-closed until the next rebuild
	* lands, which is the documented conservative direction.
	*/
	visibleForAgent(agent) {
		return isVisible(this.doc(), (this.judgement(agent.id) ?? this.resolveNow(agent))?.workspaceId);
	}
	/**
	* The same two §4 rules as `#judge`, answered from the CURRENT generation
	* without awaiting anything — the synchronous window's fallback when
	* `judgement()` misses.
	*
	* `undefined` means "there is no usable generation": the caller keeps today's
	* fail-closed behaviour. That is NOT the same as a resolution that concluded
	* "no workspace belongs to this agent".
	*
	* PURE READ (D14): no `#ensureLoaded()`, no write to `#judgements`, no await
	* and no host call — the synchronous window reads the cache and never blocks.
	* A read that was never taken, or that failed / returned an empty table, has
	* no generation to read: `'unread'` and `'unavailable'` both mean exactly that.
	* One consequence: this window cannot await a `resolveByPath` realpath, so a
	* `cwd` that would match only AFTER one is concluded `no-match` here, and the
	* asynchronous round is what corrects it.
	*/
	resolveNow(agent) {
		if (this.#listState !== "read") return void 0;
		const doc = this.#doc;
		const shared = this.#sharedRule(doc, this.#workspaces, agent);
		if ("judgement" in shared) return shared.judgement;
		return this.#byCanonicalPath(doc, this.#workspaces, agent, shared.cwd, this.#pathMap) ?? judged(doc, agent, "no-match", void 0, `cwd ${shared.cwd} 在本窗口的规范路径表里没有匹配项（本窗口可能尚无路径表——invalidateDerived() 之后它是空的，重建期间它还是上一代的——也无法 await resolveByPath 的 realpath；异步轮次会给出权威判定）`);
	}
	/**
	* Agents whose `cwd` resolved outside every registered workspace, with the
	* `cwd` sample (§6.1's 路径不匹配诊断). Diagnostics only — no `degraded` entry
	* carries this, so "勾了却无工具" can be told apart from a degraded read.
	*/
	pathUnmatched() {
		return this.#pathUnmatched.map((entry) => ({ ...entry }));
	}
	/**
	* Validates and commits one write, synchronously (no `await` anywhere in the
	* critical section, §6.3).
	*
	* The refusal priority is FIXED: an unsupported document version (503) > an
	* unavailable workspace list (503) > invalid request fields (400) > a missing
	* base revision (400) > a revision conflict (409). Pre-existing state
	* outranks request-body validation — a newer document plus a malformed body
	* must report the newer document, never `invalid-scope`.
	*
	* On success the pruned ids are dropped (only under an authoritative list —
	* never while 未读 or 读失败), the revision is bumped by exactly one, the
	* normalized document is written atomically as 0600, and the in-memory
	* authority holds THAT document: the returned `doc` is the same object
	* `doc()` serves.
	*/
	save(body, expectedRevision) {
		this.#ensureLoaded();
		if (this.#versionUnsupported) return {
			ok: false,
			status: 503,
			error: "scope-version-unsupported",
			message: `${SCOPE_VERSION_GUARD}，不能覆写该文档；已存内容一位不动`
		};
		if (this.#listState === "unavailable") return {
			ok: false,
			status: 503,
			error: "workspace-list-unavailable",
			message: "工作区列表不可用，无法替用户做写决策；已存内容一位不动"
		};
		const fields = readScopeFields(body);
		if (fields === void 0) return {
			ok: false,
			status: 400,
			error: "invalid-scope",
			message: "mode 必须是 global 或 selected，workspaceIds 必须是字符串数组"
		};
		if (!isFiniteNumber(expectedRevision)) return {
			ok: false,
			status: 400,
			error: "missing-expected-revision",
			message: "请求必须携带基准 expectedRevision（读-改-写）"
		};
		const current = this.#doc.revision;
		if (expectedRevision !== current) return {
			ok: false,
			status: 409,
			error: "scope-revision-conflict",
			message: `配置已被他处修改（当前 revision=${current}），请重新读取后再保存`
		};
		const known = this.#listState === "read" ? this.#knownWorkspaceIds() : void 0;
		const pruned = [];
		const kept = [];
		for (const id of fields.workspaceIds) if (known !== void 0 && !known.has(normalizeWorkspaceId(id))) pruned.push(id);
		else kept.push(id);
		const { doc } = normalizeScope({
			version: 1,
			revision: current + 1,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
			mode: fields.mode,
			workspaceIds: kept
		});
		writeFileAtomicSync(this.#file, serializeScope(doc));
		this.#doc = doc;
		this.#generation += 1;
		return {
			ok: true,
			doc,
			pruned
		};
	}
	/**
	* Drops everything derived from a previous mount: the whole judgement
	* generation — the canonical path map, the per-agent
	* judgements and the `pathUnmatched` diagnostics (Task 4's teardown asserts
	* exactly this).
	*
	* N1: the workspace LIST is part of that generation, so `#listState` and
	* `#workspaces` are reset with it. Keeping the previous mount's list made
	* 「no usable generation」 false for {@link resolveNow}: a re-mounted
	* generation's FIRST synchronous pass runs before its own round has read
	* anything, so it would answer §4's rule one from the OLD registry and offer a
	* workspace the operator had already excluded — and `GET /scope` would serve
	* that list until the round landed.
	*
	* `'unread'` and not `'unavailable'` on purpose: nothing FAILED here, so no
	* `workspace-list` note is recorded, and `save()` keeps the never-read
	* behaviour (a write is accepted and prunes NOTHING — an invalidated list is
	* no more authoritative than one never read). `staleWorkspaceIds()` answers
	* `[]` for the same reason.
	*/
	invalidateDerived() {
		this.#generation += 1;
		this.#pathMap = /* @__PURE__ */ new Map();
		this.#judgements = /* @__PURE__ */ new Map();
		this.#pathUnmatched = [];
		this.#listState = "unread";
		this.#workspaces = [];
	}
	/**
	* Rules one and two, in the ONE place both entries read them (#356).
	*
	* `#judge` and {@link resolveNow} used to carry byte-identical copies of the
	* membership projection and the missing-`cwd` verdict — two places to change
	* a §4 rule, and two chances for the reason strings (which travel to the
	* settings page) to drift apart. They differ only in what they do with a
	* `cwd`, so a resolved `cwd` is handed BACK rather than read again: that is
	* also what keeps the caller's narrowing (the agent has a cwd from here on).
	*/
	#sharedRule(doc, workspaces, agent) {
		const member = workspaces.find((workspace) => workspace.sessionIds.includes(agent.id));
		if (member !== void 0) return { judgement: judged(doc, agent, "resolved", member.id, `会话成员命中 ${describeWorkspace(member)}`) };
		if (agent.cwd === void 0) return { judgement: judged(doc, agent, "no-cwd", void 0, "会话 header 无 cwd，路径规则无法判定（D7：仅 selected 下不可见；下一次判定会重新解析）") };
		return { cwd: agent.cwd };
	}
	/**
	* The canonical-path HIT both entries end with. `undefined` means the cwd
	* matches no registered item, and each caller supplies its own `no-match`
	* wording on purpose: the asynchronous round can afford to say "the host does
	* not own this directory", while the synchronous window must warn that its map
	* may be a generation behind (D14).
	*/
	#byCanonicalPath(doc, workspaces, agent, cwd, pathMap) {
		const workspaceId = pathMap.get(cwd);
		return workspaceId === void 0 ? void 0 : judged(doc, agent, "resolved", workspaceId, `规范化路径命中 ${this.#label(workspaces, workspaceId)}`);
	}
	/**
	* One agent's judgement against the generation being built, following §4's
	* two rules in order: the header-validated `sessionIds` projection wins, and
	* the canonical path map is the only path comparison there is.
	*
	* The `round` is the snapshot `rebuild()` took for this WHOLE round, so two
	* agents of one generation can never be judged against two different
	* documents or lists — and a caller cannot pair round A's document with
	* round B's list.
	*/
	async #judge(round, agent) {
		const shared = this.#sharedRule(round.doc, round.workspaces, agent);
		if ("judgement" in shared) return shared.judgement;
		const { cwd } = shared;
		if (!round.listAvailable) return judged(round.doc, agent, "unresolved", void 0, `工作区列表不可用，cwd ${cwd} 本次无法解析（下一次 rebuild 会重新解析）`);
		const resolveByPath = round.registry.resolveByPath;
		if (typeof resolveByPath !== "function") {
			const workspaceId = round.pathMap.get(cwd);
			return workspaceId === void 0 ? judged(round.doc, agent, "no-match", void 0, `宿主无 resolveByPath，cwd ${cwd} 与任何注册表项都不大小写敏感相等（D7：无工作区）`) : judged(round.doc, agent, "resolved", workspaceId, `路径字符串等价命中 ${this.#label(round.workspaces, workspaceId)}`);
		}
		let entity;
		try {
			entity = await resolveByPath.call(round.registry, cwd);
		} catch (error) {
			this.#warn(`cwd ${cwd} 的 resolveByPath 调用失败；判定为 unresolved（下一次 rebuild 会重新解析）`, error);
			return judged(round.doc, agent, "unresolved", void 0, `cwd ${cwd} 本次解析失败（注册表未就绪或 realpath 失败）`);
		}
		if (entity === void 0) return judged(round.doc, agent, "no-match", void 0, `宿主不拥有目录 ${cwd}（resolveByPath 返回 undefined），不属任何已注册工作区（D7）`);
		const resolved = toScopeWorkspace(entity, round.registry);
		return (resolved === void 0 ? void 0 : this.#byCanonicalPath(round.doc, round.workspaces, agent, resolved.path, round.pathMap)) ?? judged(round.doc, agent, "no-match", void 0, `cwd ${cwd} 解析成功但不属任何已注册工作区（D7）`);
	}
	/** The workspace id, plus its title when this generation's list carries one. */
	#label(workspaces, workspaceId) {
		const workspace = workspaces.find((item) => item.id === workspaceId);
		return workspace === void 0 ? `工作区 ${workspaceId}` : describeWorkspace(workspace);
	}
	/**
	* The removal half of the note set. `degraded` is STATE, not history (R8):
	* the `workspace-list` note must not outlive the read failure that produced
	* it, or one transient registry failure would keep Task 8's save button
	* disabled for the rest of the process while `save()` itself accepts the very
	* same `PUT` (it refuses only while the list is CURRENTLY unavailable).
	*
	* Module-private on purpose: the method list is a contract for Tasks 4–9, and
	* `setWorkspaces` is the only place allowed to add OR drop this source. The
	* other four sources stay append-only — none of them has a success trigger.
	*/
	#clearDegraded(source) {
		this.#degraded.delete(source);
	}
	#knownWorkspaceIds() {
		return new Set(this.#workspaces.map((workspace) => normalizeWorkspaceId(workspace.id)));
	}
	/**
	* The one read of the file, and the one place the strictness order is applied
	* to disk content:
	*  - ENOENT ⇒ the default scope, silently (first run, D3);
	*  - another read error ⇒ the strict side + one warn;
	*  - an unsupported version ⇒ the strict side + the `scope-version` note and a
	*    latch that refuses every write;
	*  - a parse failure / invalid field ⇒ the strict side + one warn, writable.
	*/
	#ensureLoaded() {
		if (this.#loaded) return;
		this.#loaded = true;
		let text;
		try {
			text = readFileSync(this.#file, "utf8");
		} catch (error) {
			if (error.code === "ENOENT") return;
			this.#warn(`作用域文档 ${this.#file} 读取失败；按 B9 落到更严一侧（selected + 空列表），写入仍可覆盖`, error);
			return;
		}
		const { doc, problem } = normalizeScope(text);
		this.#doc = doc;
		if (problem === "parse") {
			this.#warn(`作用域文档 ${this.#file} 解析失败或字段非法；按 B9 落到更严一侧（selected + 空列表），写入仍可覆盖`);
			return;
		}
		if (problem === "version-unsupported") {
			this.#versionUnsupported = true;
			this.noteDegraded({
				source: "scope-version",
				reason: `${SCOPE_VERSION_GUARD}；已只读降级并拒绝写入，避免覆写不同格式的文档`
			});
		}
	}
	/** The existing warn channel: the injected `log`, else `console.warn`. */
	#warn(message, error) {
		if (this.#log !== void 0) {
			this.#log(message, error);
			return;
		}
		console.warn(message, error);
	}
};
//#endregion
//#region src/diagnostics.ts
/**
* The six differences, in the order the spec's §7-3 list names them.
*
* Adding a seventh entry here is a TWO-line change (this table plus the
* checklist document); the behavioural work of a new difference belongs in the
* fake and in a new assertion, and the tests will fail until both land.
*/
const CONTRACT_DIFFERENCES = [
	{
		id: "connection-closed-not-sent",
		title: "connection.closed is never sent by the real peer",
		realPeer: "The desktop terminates a session with the SOCKET close code (1000/1011/1013) and never emits a `connection.closed` notification. The frame exists in the schema as a notification shape only: it is absent from connectionMethods/pairingMethods, so no request face produces it.",
		fakePeer: "The fake exposes `pushNotification(\"connection.closed\", ...)` so a client that must TOLERATE the schema-valid frame can be exercised; it never fabricates one on its own.",
		schemaAnchor: "connectionNotificationSchema (@cherrystudio/remote-protocol)",
		checklistStep: "connection-closed-not-sent: with a real desktop connected, force a link drop (disable the desktop's Wi-Fi or quit Cherry Studio) and confirm the plugin logs a socket-close/reconnect path and NOTHING resembling a received `connection.closed` notification."
	},
	{
		id: "approval-card-not-realtime",
		title: "Approval cards are not delivered in real time by the real stream",
		realPeer: "An approval/question card is persisted and is read back through `agent.interactions.list`; it is NOT pushed in real time over the `agent.events` stream the way this fake pushes it, so the list query is the authoritative source and the in-stream event is a bonus.",
		fakePeer: "The fake pushes `interaction.updated` in-stream (`pushInteractionOnRun`) AND serves the same card from `agent.interactions.list`, so both client paths are exercisable.",
		schemaAnchor: "agentNotificationSchema + agentMethods[\"agent.interactions.list\"]",
		checklistStep: "approval-card-not-realtime: trigger a tool call on the real desktop that raises an approval card; confirm `cherry_interactions` finds it through `agent.interactions.list` even when no `interaction.updated` event arrived, and that `cherry_respond` still accepts the listed snapshot."
	},
	{
		id: "rate-limit-terminates-session",
		title: "Over-limit rate limiting is generation-dependent: a whole-session 1011 close (≤2.1.6) or a per-request refusal (≥2.1.7)",
		realPeer: "Through 2.1.6, exceeding the desktop's per-socket budget (64 req/s shared, 512 req/s content; implementation values with no negotiation channel) terminated the ENTIRE session with close code 1011. From 2.1.7 (PR #21687) the shared allowance is 256 req/s and an over-budget request is answered with ONE structured `RATE_LIMITED` failure carrying `retryAfterMs`, while the session survives.",
		fakePeer: "The fake models BOTH generations: `rateLimitMode` `close` (the ≤2.1.6 default) closes the session with 1011 once `rateLimitPerSecond` is exceeded, exercising the offline→backoff→reconnect path; `refuse` answers one structured `RATE_LIMITED` failure with `retryAfterMs` and keeps the session, exercising the bounded replay.",
		schemaAnchor: "remoteLimits + peer close code 1011 (≤2.1.6) / failure data reason RATE_LIMITED + retryAfterMs (≥2.1.7); implementation values, not protocol promises",
		checklistStep: "rate-limit-terminates-session: on a ≥2.1.7 desktop, raise `rateBudgetPerSecond` (or use an unpaced probe) and drive a burst above the allowance; confirm each over-budget request is refused with `RATE_LIMITED` + `retryAfterMs` while the session stays live, a refused READ succeeds after ONE replay, and a refused COMMAND surfaces as a verdict and is not replayed. On ≤2.1.6, the same burst closes the socket with 1011 (state offline, backoff restart)."
	},
	{
		id: "execution-terminal-no-interrupted",
		title: "The real agent journal never produces an `interrupted` execution terminal",
		realPeer: "agentJournal settles an execution on `completed` | `failed` | `cancelled` only. The schema already admits `interrupted`, so the client must handle it, but the current server never emits it for an execution.",
		fakePeer: "The fake injects a schema-valid `interrupted` terminal through `runTerminalStatus` (Task 9⑭) so the client's waiter is proven to converge on it instead of hanging to its timeout.",
		schemaAnchor: "executionSchema (@cherrystudio/remote-protocol/agent)",
		checklistStep: "execution-terminal-no-interrupted: run several real turns (including a cancelled one) and confirm every observed `execution.updated` terminal is completed/failed/cancelled; treat any `interrupted` as a protocol change worth reporting, not as expected noise."
	},
	{
		id: "command-receipt-can-be-interrupted",
		title: "A command receipt status may be `interrupted` (a different dimension)",
		realPeer: "The command receipt's `status` enum is accepted|applied|rejected|interrupted: `interrupted` means the command's OUTCOME IS UNDETERMINED. That is a separate axis from the execution terminal set, and a caller must not fold the two together.",
		fakePeer: "The fake records and replays receipts verbatim through its idempotency ledger, so any schema-valid receipt status — including `interrupted` — round-trips unchanged.",
		schemaAnchor: "commandReceiptSchema (@cherrystudio/remote-protocol/agent)",
		checklistStep: "command-receipt-can-be-interrupted: after a send the plugin reports as undetermined, query the command (or re-issue the same commandId) and confirm an `interrupted` receipt is passed through as an undetermined outcome, NOT reported as a finished run."
	},
	{
		id: "resource-exhausted-receipt-cap",
		title: "RESOURCE_EXHAUSTED on the receipt dimension is a rejected receipt, not a dead link",
		realPeer: "When the peer's command/receipt capacity is exhausted the command comes back as a REJECTED RECEIPT carrying `error.reason: \"RESOURCE_EXHAUSTED\"` while the session stays healthy. (The SUBSCRIPTION dimension, `agent.sessions.subscribe` beyond the cap, is a different injection anchored by Task 7⑨.)",
		fakePeer: "The fake answers `sendOutcome: \"resource-exhausted\"` with that exact rejected receipt, leaving the socket up so a client that mistakes it for a transport failure is caught.",
		schemaAnchor: "commandReceiptSchema.error.reason includes RESOURCE_EXHAUSTED",
		checklistStep: "resource-exhausted-receipt-cap: force the real desktop into receipt exhaustion (repeat commands until it refuses) and confirm the plugin surfaces a structured rejected receipt with `RESOURCE_EXHAUSTED`, keeps the connection up, and does not crash."
	}
];
/**
* B7①'s upgrade hint, as the diagnostics face states it.
*
* Terse because this is a developer surface, and a server-side literal because
* the settings panel's copy lives in another bundle (see
* {@link DiagnosticsScopeReport.upgradeHint}). It is only ever attached to an
* `unsupported` host.
*/
const SCOPE_UPGRADE_HINT = "请升级宿主 / DSH 以获得该能力后再试；升级前本插件不会注册这些工具。";
/**
* Attaches B7①'s hint to the REPORT's scope segment.
*
* Deliberately not done in {@link readScopeSegment} or {@link projectScope}:
* both also build `GET /cherry-remote/api/scope`'s body, whose `host` spec §6.3
* fixes at four fields (see {@link DiagnosticsScopeReport}). The hint is derived
* from the state it explains, so a hand-stuffed input cannot smuggle its own.
*/
function reportScope(segment) {
	return {
		...segment,
		upgradeHint: segment.host.state === "unsupported" ? SCOPE_UPGRADE_HINT : ""
	};
}
/**
* The host projection, and the ONE place `capable` is decided.
*
* `capable` is deliberately not carried alongside `state`: the spec defines it
* as nothing but the boolean projection of the tri-state (「`capable` 仅是
* `state === 'ready'` 的布尔投影」), so it is derived here instead of copied
* from a second field that could contradict it. Every state the plugin's own
* host layer writes is already consistent, so this is the identity in practice —
* and for a hand-stuffed input it is what makes assertion ① hold unconditionally.
*/
function projectHostFace(host, degraded) {
	return {
		state: host.state,
		capable: host.state === "ready",
		reason: host.reason,
		degraded: degraded.map((note) => ({
			source: note.source,
			reason: note.reason
		}))
	};
}
/**
* THE one read of the scope state (Task 9 ②).
*
* Two faces call this and only this: `src/httpApi.ts`'s `GET /scope` handler
* takes its `host` and `pathUnmatched` out of the returned segment, and the
* diagnostics source hands the very same call to {@link buildDiagnostics}.
* There is deliberately no second projection anywhere — a copy built while the
* assembly is wired would freeze the capability tri-state at whatever it was
* during `apply()`, which is exactly the stale second copy assertion ② forbids.
*
* Read-only in both directions: `workspaceIds`, the degraded notes and the
* unmatched-cwd entries are copied out, never aliased to the live state.
*/
function readScopeSegment(scope) {
	const doc = scope.doc();
	return {
		mode: doc.mode,
		revision: doc.revision,
		workspaceIds: [...doc.workspaceIds],
		host: projectHostFace(scope.host(), scope.degraded()),
		pathUnmatched: scope.pathUnmatched().map((entry) => ({
			agentId: entry.agentId,
			cwd: entry.cwd
		}))
	};
}
/** The marker appended when a message was cut, so a reader knows it is partial. */
const ERROR_MESSAGE_ELLIPSIS = "…[truncated]";
/**
* Bounds one error message, KEEPING the ellipsis inside the cap.
*
* Exported because it is the unit the contract suite asserts directly: given a
* 10 000-character message it must return something at most
* {@link ERROR_MESSAGE_MAX} characters long that still starts with the original
* head, so an operator keeps the discriminating part of the reason.
*/
function truncateErrorMessage(message) {
	if (message.length <= 200) return message;
	return `${message.slice(0, 188)}${ERROR_MESSAGE_ELLIPSIS}`;
}
/**
* The 12-hex digest that stands in for a raw pinned identity, or `'unknown'`
* when there is no identity to stand in for.
*
* The empty guard is not cosmetic: sha256('') is a FIXED, perfectly
* well-formed 12-hex string, so digesting an absent identity would publish
* something an operator reads as a real (if unusual) pin — and every
* identity-less device in the report would share it. `'unknown'` is outside
* the digest's own shape, so it cannot be mistaken for one.
*/
function digestIdentity(identity) {
	if (identity === "") return "unknown";
	return createHash("sha256").update(identity).digest("hex").slice(0, 12);
}
/**
* Projects ONE device record onto the whitelist.
*
* Note what is NOT here: the record's `accessToken`/`tokenExpiresAt` never
* leave this function even though they are present on the input, and
* `desktopIdentity` is replaced by its digest. The `state` is passed in rather
* than read from the record because a record has no state — the projection does.
*
* `limits` are the hello-NEGOTIATED caps (or the conservative fallbacks), which
* are pure numbers with no credential in them and are exactly what an operator
* needs to judge whether a refusal was the peer's cap talking.
*/
function sanitizeDevice(record, state, limits) {
	return {
		deviceId: record.deviceId,
		displayName: record.displayName,
		state,
		enabled: record.enabled,
		hosts: [...record.hosts],
		port: record.port,
		desktopIdentity: digestIdentity(record.desktopIdentity),
		...limits === void 0 ? {} : {
			limits: {
				heartbeatMs: limits.heartbeatMs,
				subscriptions: limits.subscriptions,
				pageItems: limits.pageItems,
				inFlightRequests: limits.inFlightRequests
			},
			...limits.messageSummaries === void 0 ? {} : { messageSummaries: limits.messageSummaries },
			...limits.modelSelection === void 0 ? {} : { modelSelection: limits.modelSelection }
		}
	};
}
/** Narrows an unknown bag to the report's own shapes, dropping everything else. */
function projectDevice(raw) {
	const value = raw ?? {};
	const desktopIdentity = typeof value["desktopIdentity"] === "string" ? value["desktopIdentity"] : "";
	return {
		deviceId: typeof value["deviceId"] === "string" ? value["deviceId"] : "",
		displayName: typeof value["displayName"] === "string" ? value["displayName"] : "",
		state: value["state"] ?? "offline",
		enabled: value["enabled"] === true,
		hosts: Array.isArray(value["hosts"]) ? value["hosts"].map((host) => String(host)) : [],
		port: typeof value["port"] === "number" ? value["port"] : 0,
		desktopIdentity: desktopIdentity === "unknown" || /^[0-9a-f]{12}$/.test(desktopIdentity) ? desktopIdentity : digestIdentity(desktopIdentity),
		...projectLimits(value["limits"]),
		...projectMessageSummaries(value["messageSummaries"]),
		...projectModelSelection(value["modelSelection"])
	};
}
/**
* Re-projects the model-selection bit. Only the literal `true` survives: the
* report may only ever AMPLIFY what the peer's hello said, so a truthy
* non-boolean is reported as absent rather than as a capability.
*/
function projectModelSelection(raw) {
	return raw === true ? { modelSelection: true } : {};
}
/**
* Re-projects the ONE capability field, dropping anything that is not a finite
* number: a version this report cannot read is reported as absent (not
* advertised), which is the safe side — the field only ever amplifies what the
* peer's hello said.
*/
function projectMessageSummaries(raw) {
	return typeof raw === "number" && Number.isFinite(raw) ? { messageSummaries: raw } : {};
}
/**
* Re-projects the four numeric limit keys this report carries, dropping any
* foreign key that a caller's `limits` object might carry — including
* `EffectiveLimits`' newer `unackedBytes`, which no diagnostics consumer needs.
* A whitelist inside the whitelist: the shape is rebuilt field by field rather
* than spread, so a future addition cannot arrive here unvetted.
*/
function projectLimits(raw) {
	if (raw === null || typeof raw !== "object") return {};
	const value = raw;
	return { limits: {
		heartbeatMs: numberOr(value["heartbeatMs"], 0),
		subscriptions: numberOr(value["subscriptions"], 0),
		pageItems: numberOr(value["pageItems"], 0),
		inFlightRequests: numberOr(value["inFlightRequests"], 0)
	} };
}
function numberOr(value, fallback) {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
/**
* A delivery-ledger counter (issue #217): a NON-NEGATIVE finite number, or
* nothing at all. Absence means "not reported"; a fabricated zero would read as
* "nothing was delivered", which is a claim this projection has no evidence for.
*/
function countEntry(key, raw) {
	return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? { [key]: raw } : {};
}
/** The loose-bag view every projection in this module takes of its input. */
function bag(raw) {
	return raw ?? {};
}
/** The capability tri-state, or the honest unknown (`pending`) for anything else. */
function hostStateOr(raw) {
	return raw === "ready" || raw === "unsupported" || raw === "pending" ? raw : "pending";
}
/**
* The three degradation sources as a VALUE, and the reason the projection can
* reject a hand-stuffed one without a second list that could drift: `Record<
* DegradedSource, true>` makes TypeScript refuse a missing member when the union
* grows, which a plain array literal could not.
*/
const DEGRADED_SOURCES = {
	"workspace-list": true,
	"scope-version": true,
	"path-normalization": true
};
/** Narrows an unknown value to one of the closed three-source set. */
function isDegradedSource(value) {
	return typeof value === "string" && Object.prototype.hasOwnProperty.call(DEGRADED_SOURCES, value);
}
/** Re-projects the degraded notes onto `{source, reason}`; a foreign source is dropped. */
function projectDegraded(raw) {
	if (!Array.isArray(raw)) return [];
	const notes = [];
	for (const entry of raw) {
		const value = bag(entry);
		const source = value["source"];
		if (!isDegradedSource(source)) continue;
		notes.push({
			source,
			reason: typeof value["reason"] === "string" ? value["reason"] : ""
		});
	}
	return notes;
}
/**
* Re-projects the unmatched-`cwd` evidence onto `{agentId, cwd}`.
*
* `cwd` passes through VERBATIM: not digested, not summarized, not run through
* {@link truncateErrorMessage}. It is a local path, not a credential, and it is
* the one fact that explains "ticked but no tools" — bounding it would destroy
* exactly what an operator opened this endpoint for. An entry whose fields are
* not strings is dropped rather than coerced into a fabricated path.
*/
function projectPathUnmatched(raw) {
	if (!Array.isArray(raw)) return [];
	const entries = [];
	for (const entry of raw) {
		const value = bag(entry);
		const agentId = value["agentId"];
		const cwd = value["cwd"];
		if (typeof agentId !== "string" || typeof cwd !== "string") continue;
		entries.push({
			agentId,
			cwd
		});
	}
	return entries;
}
/**
* Projects the scope segment onto its FIELD whitelist (Task 9 ③).
*
* The whitelist is applied on the way OUT, to whatever the source handed over:
* the shape is rebuilt field by field — `mode`, `revision`, `workspaceIds`,
* `host{state,capable,reason,degraded}` and `pathUnmatched[{agentId,cwd}]`, and
* nothing else — so a probe key (`accessToken`, `desktopIdentity`, `identity`)
* cannot ride along into the report even when a caller stuffs it into the input.
* Applied on the way IN it would not be a whitelist at all: an unlisted field
* would still reach the body.
*
* A missing segment reads as the strict side (`DEFAULT_SCOPE`, "nobody") with
* the capability at `pending` — the same honest unknown a failed device read
* reports as `offline`, not a claim that any document was read.
*/
function projectScope(raw) {
	const value = bag(raw);
	const host = bag(value["host"]);
	return {
		mode: value["mode"] === "global" ? "global" : DEFAULT_SCOPE.mode,
		revision: numberOr(value["revision"], DEFAULT_SCOPE.revision),
		workspaceIds: Array.isArray(value["workspaceIds"]) ? value["workspaceIds"].map((id) => String(id)) : [],
		host: projectHostFace({
			state: hostStateOr(host["state"]),
			reason: typeof host["reason"] === "string" ? host["reason"] : ""
		}, projectDegraded(host["degraded"])),
		pathUnmatched: projectPathUnmatched(value["pathUnmatched"])
	};
}
/**
* The sanitizer, as a pure function over a loose bag.
*
* Exposed (rather than kept private to {@link buildDiagnostics}) because it is
* the unit the contract suite drives with a deliberately over-stuffed input:
* a caller that hands this an object carrying every credential field in the
* record must still get a report without any of them.
*/
function sanitizeDiagnostics(source) {
	return {
		devices: (source.devices ?? []).map(projectDevice),
		sessions: (source.sessions ?? []).map((raw) => {
			const value = raw ?? {};
			const cursor = value["cursor"];
			const deviceId = typeof value["deviceId"] === "string" ? value["deviceId"] : "";
			const sessionId = typeof value["sessionId"] === "string" ? value["sessionId"] : "";
			return {
				sessionId,
				deviceId,
				subscriptions: typeof value["subscriptions"] === "number" ? value["subscriptions"] : 0,
				...cursor === void 0 ? {} : { cursor: {
					sessionId: typeof cursor["sessionId"] === "string" ? cursor["sessionId"] : sessionId,
					streamEpoch: typeof cursor["streamEpoch"] === "string" ? cursor["streamEpoch"] : "",
					seq: typeof cursor["seq"] === "string" ? cursor["seq"] : ""
				} },
				...countEntry("deliveredBytes", value["deliveredBytes"]),
				...countEntry("unackedBytes", value["unackedBytes"]),
				...countEntry("acks", value["acks"])
			};
		}),
		recentErrors: (source.recentErrors ?? []).map((raw) => {
			const value = raw ?? {};
			return {
				at: typeof value["at"] === "string" ? value["at"] : (/* @__PURE__ */ new Date(0)).toISOString(),
				...typeof value["deviceId"] === "string" ? { deviceId: value["deviceId"] } : {},
				...typeof value["sessionId"] === "string" ? { sessionId: value["sessionId"] } : {},
				reason: typeof value["reason"] === "string" ? value["reason"] : "INTERNAL",
				message: truncateErrorMessage(typeof value["message"] === "string" ? value["message"] : "")
			};
		}),
		stats: {
			connections: source.stats?.connections ?? 0,
			sockets: source.stats?.sockets ?? 0,
			connectionsBuilt: source.stats?.connectionsBuilt ?? 0,
			subscriptions: source.stats?.subscriptions ?? 0
		},
		scope: projectScope(source.scope)
	};
}
const DEFAULT_IDENTITY = {
	name: "dsh-cherry-bridge",
	prefix: "/cherry-remote/api"
};
/**
* Aggregates the live report.
*
* Every source is read through a guard: a diagnostics endpoint that throws
* because one device's connection resolver misbehaved would be useless exactly
* when it is needed most. A failed device is reported as `offline` (the honest
* "unknown") and the rest of the report still goes out.
*/
function buildDiagnostics(sources, identity = DEFAULT_IDENTITY) {
	let records = [];
	try {
		records = sources.store.list();
	} catch {
		records = [];
	}
	const devices = [];
	const sessions = [];
	for (const record of records) {
		let state = "offline";
		let limits;
		try {
			const connection = sources.connect(record.deviceId);
			state = connection.state;
			limits = connection.limits;
		} catch {
			state = "offline";
			limits = void 0;
		}
		devices.push(sanitizeDevice(record, state, limits));
	}
	try {
		for (const entry of sources.sessions?.() ?? []) sessions.push({
			sessionId: entry.sessionId,
			deviceId: entry.deviceId,
			subscriptions: entry.subscriptions,
			...entry.cursor === void 0 ? {} : { cursor: { ...entry.cursor } },
			...entry.deliveredBytes === void 0 ? {} : { deliveredBytes: entry.deliveredBytes },
			...entry.unackedBytes === void 0 ? {} : { unackedBytes: entry.unackedBytes },
			...entry.acks === void 0 ? {} : { acks: entry.acks }
		});
	} catch {}
	let recentErrors = [];
	try {
		recentErrors = sources.recentErrors?.() ?? [];
	} catch {
		recentErrors = [];
	}
	let stats = {};
	try {
		stats = sources.stats?.() ?? {};
	} catch {
		stats = {};
	}
	let scope;
	try {
		scope = sources.scope?.();
	} catch {
		scope = void 0;
	}
	const projected = sanitizeDiagnostics({
		devices,
		sessions,
		recentErrors,
		stats,
		scope
	});
	return {
		generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
		plugin: {
			name: identity.name,
			prefix: identity.prefix
		},
		devices: projected.devices,
		sessions: projected.sessions,
		stats: projected.stats,
		recentErrors: projected.recentErrors,
		scope: reportScope(projected.scope),
		contractDifferences: CONTRACT_DIFFERENCES.map((entry) => ({
			id: entry.id,
			title: entry.title
		}))
	};
}
//#endregion
//#region src/defaults.ts
/**
* The cross-cutting default constants, in ONE place.
*
* These two values are contractual (spec §3.4 / §3.5) and are consumed by three
* different modules: the assembly's config resolver (`index.ts`), the connection
* layer's rate limiter, and the subscription layer's cache budget. They used to
* be declared privately in each, which is a drift surface with a silent failure
* mode: change one copy and the assembly's documented default stops matching the
* behaviour a layer actually applies, with no test able to see the disagreement.
*
* IMPORT CYCLE RULE: this module imports NOTHING from `index.ts`,
* `connection.ts` or `subscriptions.ts`. It is a leaf, so all three can depend
* on it directly. `index.ts` re-exports both names, keeping the public surface
* (and the contract test that pins it) stable.
*/
/**
* The second-level smoothed request budget: admissions per second for business
* RPCs (spec §3.4). Injectable through plugin config; this is the fallback.
*
* This is the SHARED tier: it covers every business RPC EXCEPT the content-read
* tier below (see {@link DEFAULT_CONTENT_READ_BUDGET_PER_SECOND}).
*
* WHY 32: the desktop's allowance for "other" RPCs is 64/s through 2.1.6 and
* 256/s from 2.1.7 (`RemoteAccessService.ts`; the official client paces them at
* 40/s, `DesktopSession.ts:36-37`). What an over-budget request does also
* changed: through 2.1.6 it closes the WHOLE session (1011), while 2.1.7 (PR
* #21687) refuses that one request (`RATE_LIMITED` + `retryAfterMs`) and keeps
* the session. The generations cannot be told apart before one answers, so the
* default is sized for the older, harsher peer: 32 is half of 64 and an eighth
* of 256, leaving room for the housekeeping traffic that shares the socket
* (hello/authenticate/ping/refresh bypass pacing by design) and for arrival
* compression between our admission times and the peer's arrival times.
*
* SOURCES (neither is in this repository): the desktop lines are
* `_research/cherry-studio` @ v2.1.6 (90b234e) and CherryHQ/cherry-studio @
* v2.1.7; the official-client lines are CherryHQ/cherry-studio-app @ v0.4.0,
* both read on 2026-10-22 (issue #102).
*/
const DEFAULT_RATE_BUDGET_PER_SECOND = 32;
/**
* The second-level smoothed request budget for the CONTENT-READ tier, which
* carries exactly one method: `agent.content.read` (see `classifyRateTier` in
* `connection.ts` — the classification is exact-match, not a prefix).
*
* WHY A SEPARATE TIER: an externalized part is read as a walk of
* `agent.content.read` slices, so this one method carries the whole throughput
* of every large reply. Cherry Studio >= 2.1.6 externalizes every part over
* 4,096 characters, which makes long replies the common case, while the desktop
* paces content reads against a 512/s allowance of their own
* (`RemoteAccessService.ts:223-225`) and the official client issues them at
* 480/s (`DesktopSession.ts:33-37`). Pacing them with the 32/s shared tier
* bound a multi-slice walk to ~670 KiB/s and queued it behind unrelated RPCs;
* 256 is half the 512/s content allowance in BOTH desktop generations (the
* shared-tier allowance changed in 2.1.7; this one did not) and lifts the bound
* to the multi-MiB/s range of the official client while leaving the desktop a
* session-sized headroom.
*
* NOT a plugin-config key: the two tiers derive from ONE injected shared budget
* at the ratio below, so an operator who lowers `rateBudgetPerSecond` lowers
* both. A second config key is deliberately deferred until there is a field
* report that needs one.
*
* THE MARGINS ARE A DEFAULT-INJECTION CLAIM: the 2× headroom above holds at
* the default injection (32/s), where this tier is exactly 256/s. An injected
* budget consumes BOTH tiers' headroom up to the point where this tier reaches
* the PEER'S CEILING — at 64/s the shared tier sits on the ≤2.1.6 line (the
* harsher generation, where overrun still closes the session) and this tier
* derives to exactly 512/s, the content allowance BOTH generations share. Above
* 64/s the clamp holds it at 512/s: `contentBudgetFor` (issue #111) still
* derives the ratio, then bounds it — because a knob copied from 2.1.7's shared
* figure (256)
* would otherwise derive 2,048/s and spend the tier being refused. The
* limiter's integer gap means the ACHIEVED rate stays below the nominal one in
* that case (≤ 334/s on this tier, 55.6/s on the shared one; see
* `SecondWindowRateLimiter` in `connection.ts`), which is margin by accident
* rather than by design.
*/
const DEFAULT_CONTENT_READ_BUDGET_PER_SECOND = 256;
/**
* The longest a READ may wait for the peer's rate window to clear before its
* ONE bounded replay (`RATE_LIMITED` + `retryAfterMs`, desktop >= 2.1.7).
*
* Why the peer's own window and not a separate budget: the desktop derives
* `retryAfterMs` from its 1 s accounting window, so a larger value cannot come
* from the peer, and waiting longer would hold a tool call for no reason. The
* caller's own deadline (`JsonRpcRequestOptions.deadline`) still clamps it, and
* a wait answer's `AssemblyDeadline` is what makes a refusal near the budget a
* `'deadline'` stop rather than an overrun. A COMMAND never takes this wait: its
* refusal is a verdict on that arrival, and commands are never replayed.
*/
const RATE_LIMIT_MAX_WAIT_MS = 1e3;
/** The peer's per-file upload ceiling (`agentUploadLimits.fileBytes`). */
const MAX_SEND_ATTACHMENT_BYTES = 1024 ** 3;
/** The peer's per-message attachment ceiling (`agentUploadLimits.messageBytes`). */
const MAX_SEND_MESSAGE_BYTES = 2 * 1024 ** 3;
/** How long one 1 MiB chunk waits for its `agent.uploads.ack` (issue #306). */
const DEFAULT_UPLOAD_ACK_TIMEOUT_MS = 6e4;
/** 2 MiB of event text cached per session (spec §3.5). */
const DEFAULT_PER_SESSION_CACHE_BYTES = 2097152;
/**
* Byte-safe per-page clamps for the aggregated `agent.*.list` walks.
*
* WHY THESE EXIST: every JSON-RPC record on the wire is hard-capped at
* `remoteLimits.recordBytes` = 65,536 bytes — the transport refuses a larger
* record by aborting the connection, so every in-flight request then fails
* with "JSON-RPC channel closed". The Cherry Studio desktop's `pageOf`
* (src/main/services/remoteAccess/agentQueries.ts) slices pages by COUNT
* alone, so a client that asks for `pageItems` (100) fat parts receives a
* record the transport must kill: reading a complex session (many parts per
* message, or many messages) became a deterministic connection reset before
* these clamps.
*
* PARTS_LIST_PAGE_CLAMP and INTERACTIONS_LIST_PAGE_CLAMP are DERIVED from the
* strict UTF-8 worst case (4 bytes per character — emoji and CJK extension
* planes), not tuned: the peer may inline up to 4,096 CHARACTERS of text per
* field (its `INLINE_TEXT_LIMIT`), an interaction record additionally carries
* a 2,048-character summary, and each item adds an envelope (ids are
* schema-capped at 256 characters each — roughly 1 KiB across an item's id
* fields, which the page margin below absorbs). Dividing the 64 KiB record
* budget (minus a 2 KiB page/margin overhead) by each list's worst-case item
* gives the clamp.
*
* LIST_PAGE_CLAMP is pragmatic, not provable: message/session/agent records
* carry large schema-bounded fields (`partIds` up to 4,096 entries, titles up
* to 4,096 characters), so no count is provably sub-budget. 16 covers every
* observed record with headroom. The server-side fix has landed upstream
* (byte-budgeted pages: CherryHQ/cherry-studio#21852 closed by #21854), but
* the clamps stay: deployed peers (2.1.6 and earlier) still page by count
* alone.
*/
/** Usable bytes of one wire record after page/margin overhead. */
const RECORD_BUDGET_BYTES = 63488;
/** Parts per parts.list page: one inline content field per part. */
const PARTS_LIST_PAGE_CLAMP = Math.floor(RECORD_BUDGET_BYTES / 16896);
/** Interactions per interactions.list page: inline input + inline summary. */
const INTERACTIONS_LIST_PAGE_CLAMP = Math.floor(RECORD_BUDGET_BYTES / 25088);
/**
* Hard ceiling on ONE resume token (issues #70 and #74), in characters.
*
* BOTH faces take a token back from the caller — `cursor` on the four list
* tools, `messagesResumeCursor` on `cherry_read` — and both tail it with a
* peer-supplied position whose length we do not control: the desktop's session
* cursor is `entity:<orderKey>:<uuid>` (~57 characters), a message cursor
* `<ms>:<uuid>`, the numeric `pageOf` faces a handful of digits, and a future
* desktop may use something longer — but nothing legitimate comes near this.
* The bound exists so a hand-built or model-mangled string is refused by a
* BOUND instead of being split, hashed and carried to the peer. Both parsers
* enforce it, and both parameter DESCRIPTIONS state it — not a JSON-Schema
* `maxLength`, which the host's enforced parameter subset does not have (issue
* #219). ONE number for both faces: it bounds caller INPUT, not what a token
* means.
*
* The emit side enforces it too (#76): a stop point whose token would exceed
* this is not named at all, because a token this tool refuses to replay is
* worse than no token — `truncated` still says the walk was cut. One number,
* judged in both directions.
*/
const MAX_RESUME_TOKEN_CHARS = 4096;
/**
* The tool name a delegation is exposed to the model under.
*
* `cherry_subagent`, not `subagent_cherry`: it has to read as the seventeenth
* `cherry_*` tool so it falls inside the scope subsystem's governed-name list
* without a second convention.
*/
const CHERRY_SUBAGENT_TOOL_DEFAULT = "cherry_subagent";
/**
* The protocol's `agent.messages.send.text` ceiling, in characters.
*
* A PROTOCOL fact, not a policy: the peer's schema refuses a longer body. It
* lives here because TWO faces pre-validate against it — `cherry_send`'s tool
* arguments and a subagent delegation's assembled prompt — and a second copy
* would drift the moment the peer's ceiling moved. Pre-validating is the whole
* point: a refusal we can explain beats a schema error round-tripped back from
* the wire.
*/
const MESSAGE_TEXT_MAX_CHARS = 32768;
/**
* The relay dial's verdict, shared by pairing and the pool so the two cannot
* drift into two spellings of one judgement.
*
* A refused UPGRADE is the grant arm: the relay answered, and its answer was
* "not without a credential". The status line lives ONLY in the socket's own
* last error — `connectRelayStream` words a refused upgrade generically, and
* raises its `RelayAccessGrantError` solely when it was GIVEN a grant, which
* this plugin never has. Everything else is reachability.
*/
function relayVerdict(error, relay, socketFailure) {
	const origin = clipText(relay.origin, 240);
	if (/response: 40[13]/.test(socketFailure ?? "")) return {
		kind: "grant-required",
		message: `the relay at ${origin} refused the connection (HTTP 401/403): this entry is grant-protected, and this plugin cannot present a Cherry Cloud access grant. Self-host a relay and point the desktop at it, or pair from the official Cherry Studio app.`
	};
	return {
		kind: "unreachable",
		message: `relay ${origin} unreachable: ${clipText(error instanceof Error ? error.message : String(error), 240)}`
	};
}
/**
* How much of a dial budget the relay gets when an invitation offers one
* (issue #438 S4). Direct candidates run against `dialDeadline - reserve`, so
* a long list of dead addresses cannot spend the whole budget before the relay
* is even tried. A reserve of HALF the budget (capped by the per-attempt bound)
* keeps the direct walk first choice without letting it starve the fallback.
*/
function relayReserveMs(hasRelay, dialBudgetMs, connectTimeoutMs) {
	if (!hasRelay) return 0;
	return Math.min(connectTimeoutMs, Math.floor(dialBudgetMs / 2));
}
//#endregion
//#region src/connection.ts
/**
* The relay dial's failure, in the pool's currency (#438): the ONE shared
* verdict, with the KIND kept so the caller can latch a permanent refusal
* (#445). `message` alone could not tell a grant refusal from reachability.
*/
var RelayDialError = class extends Error {
	verdict;
	constructor(verdict) {
		super(verdict.message);
		this.name = "RelayDialError";
		this.verdict = verdict;
	}
};
function relayDialFailure(error, relay, socketFailure) {
	return new RelayDialError(relayVerdict(error, relay, socketFailure));
}
/**
* Whether two relay endpoints name the same entry. The latch is keyed by the
* ENDPOINT, not the connection: `#learnEndpoints` may replace the record's
* relay when the desktop starts self-hosting, and the new entry must get its
* own probe (#445).
*/
function sameRelay(a, b) {
	return a !== void 0 && b !== void 0 && a.origin === b.origin && a.targetId === b.targetId;
}
/**
* The transport call the dial hands a socket to (see
* {@link DeviceConnection}'s channel accessor). An exported SYMBOL rather than a
* `#`-name: `#` members are invisible to reflection by design, and issue #28's
* client-side write failure can be injected nowhere the dial can be observed —
* the transport captures its own write sink at construction, so a test needs
* this one seam, and a symbol is the narrowest one that can be found.
*/
const CHANNEL_SEAM = Symbol("dsh-cherry-bridge.channel");
/**
* The structured §6 "设备离线" error: tool calls against a non-connected
* device fail fast with `{device, state}` and never implicitly reconnect.
*/
var DeviceUnavailableError = class extends Error {
	device;
	state;
	constructor(device, state) {
		super(`device ${device} is ${state}`);
		this.name = "DeviceUnavailableError";
		this.device = device;
		this.state = state;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* The link died UNDER an in-flight request: the request reached the wire and
* its answer was lost. Distinct from {@link DeviceUnavailableError}, which is a
* fail-fast about a device that was already not connected — the difference a
* caller acts on is that this one MAY be retried.
*/
var TransportLostError = class extends Error {
	device;
	state;
	method;
	/** Always true: the peer never gave this request a verdict. */
	retryable = true;
	constructor(device, state, method, options) {
		super(`device ${device}: transport lost while "${method}" was in flight (request may be retried)`, options);
		this.name = "TransportLostError";
		this.device = device;
		this.state = state;
		this.method = method;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* The caller's DEADLINE ran out while a read was being recovered (issue #21).
*
* Distinct from {@link TransportLostError}, which says "the link died and I ran
* out of patience for a reconnect". This one says something the caller already
* knows but must be able to act on: the answer's own time budget is spent, so
* no further attempt is worth making. A deadline-bounded walk treats it as a
* STOP (return what has been read), while a mere link loss is a failure — and
* the two must not be confused, because only one of them has content behind it.
*
* It is NOT `DeviceUnavailableError` either: the device may be perfectly well
* and the budget may have expired in pacing or in a slow peer.
*/
var RpcDeadlineExceededError = class extends Error {
	device;
	method;
	constructor(device, method) {
		super(`device ${device}: the request deadline passed before "${method}" could be attempted again`);
		this.name = "RpcDeadlineExceededError";
		this.device = device;
		this.method = method;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/**
* The peer does not speak the upload surface (issue #306): its hello carried no
* `agentUploadsVersion`. Thrown BEFORE `agent.uploads.prepare`, so an old
* desktop receives zero upload requests.
*/
var UploadUnsupportedError = class extends Error {
	constructor(deviceId) {
		super(`device ${deviceId} does not advertise the upload capability (agentUploadsVersion)`);
		this.name = "UploadUnsupportedError";
	}
};
/**
* The link died while an upload was in flight (#327).
*
* Distinct from every other upload failure because the staged bytes SURVIVE it:
* the peer keeps what it committed, and `agent.uploads.resume` can continue from
* there. This class is what makes that judgement by type instead of by
* inspecting the message.
*/
var UploadInterruptedError = class extends Error {
	/**
	* The `reason` a caller sees when this failure ends an upload (#334).
	*
	* The ONLY reason in that vocabulary that is OURS rather than the peer's: the
	* peer never got to answer, so there is no code of its own to carry. Without
	* it a link lost mid-upload answers `upload-failed` with no `reason` at all,
	* which a caller cannot tell apart from a peer refusal whose code it dropped.
	*/
	code = "LINK_LOST";
	device;
	uploadId;
	constructor(deviceId, uploadId) {
		super(`device ${deviceId}: the link was lost during upload ${uploadId}`);
		this.name = "UploadInterruptedError";
		this.device = deviceId;
		this.uploadId = uploadId;
	}
};
/**
* A refusal the PEER stated, carrying its own code (#339).
*
* `upload-failed`'s `reason` is the peer's vocabulary, not ours: only a code
* that arrived in a peer answer — an `uploads.ack` failure, or a failed
* `uploads.get` snapshot — may travel there. Keeping local failures on other
* classes lets the tool layer decide by TYPE instead of by shape, so an I/O
* errno can never impersonate a peer code.
*/
var UploadRefusedError = class extends Error {
	code;
	constructor(code, message) {
		super(message);
		this.name = "UploadRefusedError";
		this.code = code;
	}
};
/**
* CEILING for the business-request window — not the window itself. The window
* is owned by the rpc layer and is sized from the peer's hello-reported
* `inFlightRequests` (spec §3.4「取回报一半」): see
* {@link businessWindowFor}. The ceiling binds only when HALF the peer's report
* exceeds it — a peer reporting 64 gets 8, not 32.
*
* The FALLBACK is a DIFFERENT path and does not land on this number. When the
* peer's hello says nothing about `inFlightRequests`, {@link FALLBACK_LIMITS}
* supplies 8, and `#handshake` then runs that through the same half-the-report
* rule as any other report: `floor(8 / 2)` = 4. So a silent peer gets a
* business window of 4 — deliberately the CONSERVATIVE reading, since the whole
* point of the halving is to stay inside an allowance the peer never confirmed.
* The client is constructed at 8 only for the window before hello answers.
*/
const BUSINESS_MAX_IN_FLIGHT = 8;
const FALLBACK_LIMITS = {
	heartbeatMs: 2e4,
	subscriptions: 8,
	pageItems: 100,
	inFlightRequests: 8
};
const DEFAULT_BACKOFF_INITIAL_MS = 1e3;
const DEFAULT_BACKOFF_MAX_MS = 6e4;
const DEFAULT_REFRESH_GRACE_MS = 3e4;
const DEFAULT_CONNECT_TIMEOUT_MS$1 = 1e4;
const DEFAULT_PROTOCOL_VERSIONS = [1];
const MIN_REFRESH_DELAY_MS = 3e4;
/**
* Delay until the next `connection.refresh`, measured against the DESKTOP's
* clock. `expiresAt` is issued by the peer in its own clock; `clockOffsetMs`
* (`serverTime - local now`, learned from `connection.ping`) converts it to the
* local one. A 10-minute token refreshes `refreshGraceMs` (30 s) before expiry;
* a shorter token keeps the same relative lead, at least 1 ms. A token that is
* already spent (a desktop clock far ahead, or a long-past expiry) waits the
* 30 s floor — the old `max(ttl - lead, 1)` turned that case into a 1 ms loop.
* An unparseable expiry falls back to the protocol TTL minus the margin.
*/
function refreshDelayMs(expiresAt, now, clockOffsetMs, refreshGraceMs) {
	const remaining = expiresAt - (now + clockOffsetMs);
	if (!Number.isFinite(remaining)) return 54e4;
	if (remaining <= 0) return MIN_REFRESH_DELAY_MS;
	const lead = Math.min(Math.max(Math.floor(remaining / 2), 1), refreshGraceMs);
	return Math.max(remaining - lead, 1);
}
/**
* How long the optional `connection.endpoints` enrichment (issue #143) may hold
* up ONE handshake before the connection gives up on it.
*
* The call runs INSIDE the handshake, so without a bound of its own it would
* inherit the rpc layer's 60 s default: a peer that advertises
* `connectionEndpointsVersion: 1` and then never answers (a wedged API gateway)
* would keep the device in `connecting` for a minute, and every reconnect would
* pay it again. THIS layer bounds it because the enrichment is worth
* milliseconds, not a retry.
*
* WHY 2 s. The peer's handler is a local computation
* (`getRemoteEndpoint()`: `networkInterfaces()` plus two config reads), so a
* round trip is sub-millisecond on a LAN and 2 s is ~4 orders of magnitude of
* slack.
*
* The UPPER bound is NOT derived from a claim about the whole handshake: a dial
* already burns up to `DEFAULT_CONNECT_TIMEOUT_MS` (10 s) and hello/authenticate
* ride the rpc layer's 60 s default, so `connected` can arrive long after a
* tool's `DEVICE_SETTLE_WAIT_MS` (5 s) wait whatever this constant is. What is
* derived is narrower and true: THIS wait alone must stay below that window, so
* a peer that advertises the capability and then hangs on this one call cannot
* by itself push the state flip past the window a tool already waited out. A
* timeout costs one reconnect's worth of enrichment and says nothing about the
* device.
*/
const ENDPOINTS_LEARN_TIMEOUT_MS = 2e3;
/** Ping-silence multiplier: 2×heartbeatMs without a pong judges the line dead. */
const SILENCE_FACTOR = 2;
/** The deliberate local-shutdown face of a disposed client (see the replay path). */
const DISPOSED_RE = /^JSON-RPC client disposed$/;
/**
* The peer's structured over-budget refusal (desktop >= 2.1.7), or undefined.
*
* 2.1.7 answers an over-budget request with ONE `RATE_LIMITED` failure carrying
* `retryAfterMs` and keeps the session; <=2.1.6 instead closed the whole socket
* with 1011, which is the transport-loss path and never reaches this check.
*/
function rateLimitRefusal(error) {
	if (!(error instanceof JsonRpcRequestError)) return void 0;
	const data = error.data;
	if (typeof data !== "object" || data === null) return void 0;
	return data["reason"] === "RATE_LIMITED" ? error : void 0;
}
/**
* How long a refusal asks the caller to wait, bounded by
* {@link RATE_LIMIT_MAX_WAIT_MS}. An absent or unusable value is 0: retry at
* the next pacing slot rather than invent a delay the peer never asked for.
*/
function rateLimitWaitMs(refusal) {
	const raw = refusal.data["retryAfterMs"];
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
	return Math.min(raw, RATE_LIMIT_MAX_WAIT_MS);
}
/**
* The App's content-read retry cadence (spec §6.4): after a transient refusal
* the read waits 50 ms, then 150 ms before the next attempt — three attempts
* in total. `retryAfterMs` from the peer lengthens a `RATE_LIMITED` wait, capped
* at {@link CONTENT_READ_RETRY_AFTER_MAX_MS}.
*/
const CONTENT_READ_RETRY_DELAYS_MS = [50, 150];
const CONTENT_READ_RETRY_AFTER_MAX_MS = 5e3;
/**
* How long to wait before retrying `agent.content.read` after `error`, or
* undefined when it is not a transient refusal. Only the three reasons the
* official client treats as retryable qualify, and a peer that says
* `details.retryable: false` is final — no retry.
*/
function contentReadRetryWaitMs(error, attempt) {
	if (!(error instanceof JsonRpcRequestError)) return void 0;
	const data = error.data;
	if (typeof data !== "object" || data === null) return void 0;
	const record = data;
	const reason = record["reason"];
	if (reason !== "RATE_LIMITED" && reason !== "TOKEN_EXPIRED" && reason !== "RESOURCE_EXHAUSTED") return void 0;
	const details = record["details"];
	if (typeof details === "object" && details !== null && details["retryable"] === false) return;
	const base = CONTENT_READ_RETRY_DELAYS_MS[attempt];
	if (base === void 0) return void 0;
	if (reason !== "RATE_LIMITED") return base;
	const raw = record["retryAfterMs"];
	return Math.max(base, typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.min(raw, CONTENT_READ_RETRY_AFTER_MAX_MS) : 0);
}
/**
* The read methods whose transport loss may be replayed automatically.
*
* Two entries are DEAD today and are kept deliberately, so a future call site
* is covered the day it appears rather than silently un-retried:
*
*  - `connection.ping` — production housekeeping goes through `#houseCall`
*    straight to the link's client and never passes through this facade, so
*    no production ping can reach the replay path.
*  - `agent.interactions.get` — this plugin has no call site for it.
*
* A third entry can look equally dead from here and is NOT:
* `agent.checkpoints.read` is reached through the subscription layer
* (`sessionSubscriptions.#walkCheckpoints`), so it is a live read and its
* presence in this set is what makes a mid-flight loss on it recoverable.
*
* Reads are safe to replay by construction: the peer answers from stored
* revisions and the call has no side effect, so a second copy costs one round
* trip and nothing else. A COMMAND is the opposite — `agent.messages.send`,
* `agent.interactions.respond`, `agent.executions.cancel` — and replaying one
* after a lost answer could double-apply a write whose outcome the peer already
* committed. Admissibility is NOT a property this layer can infer from a method
* name, so it is stated here once and everything absent is treated as a command.
*
* NEW READS MUST BE ADDED HERE: a read left out is simply not retried, which is
* the safe failure, but it gives up the recovery this list exists for.
*/
const RETRYABLE_READ_METHODS = /* @__PURE__ */ new Set([
	"connection.ping",
	"agent.agents.list",
	"agent.workspaces.list",
	"agent.sessions.list",
	"agent.sessions.get",
	"agent.messages.list",
	"agent.parts.list",
	"agent.interactions.list",
	"agent.interactions.get",
	"agent.content.read",
	"agent.checkpoints.read",
	"agent.avatars.read"
]);
/**
* Second-level rate smoothing for business requests: admissions are paced at
* least `(window+margin)/budget` ms apart, so any 1-second window — measured
* on the client's admission times OR the peer's (compressed) arrival times —
* observes at most floor(window/minGap)+1 ≤ budget requests. This is rate
* shaping ONLY — the in-flight concurrency cap belongs to JsonRpcClient.
*
* One instance is one TIER (see {@link RateTier}); a connection holds one per
* tier, so a burst on one tier neither spends nor delays another's admissions.
*/
var SecondWindowRateLimiter = class {
	budgetPerSecond;
	#admitted = [];
	#minGapMs;
	constructor(budgetPerSecond) {
		this.budgetPerSecond = budgetPerSecond;
		this.#minGapMs = Math.ceil(1150 / Math.max(budgetPerSecond, 1));
	}
	async acquire() {
		let release;
		const ahead = this.#queue;
		const next = () => new Promise((resolve) => release = resolve);
		this.#queue = ahead.then(next, next);
		await ahead;
		try {
			for (;;) {
				const now = Date.now();
				while (this.#admitted.length > 0 && now - this.#admitted[0] >= 1150) this.#admitted.shift();
				const last = this.#admitted[this.#admitted.length - 1];
				if (last === void 0 || now - last >= this.#minGapMs) {
					this.#admitted.push(now);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, this.#minGapMs - (now - last) + 1));
			}
		} finally {
			release();
		}
	}
	/** This tier's wait queue (see `acquire`). */
	#queue = Promise.resolve();
};
/**
* Which tier paces `method`. The rule is EXACT-MATCH: `agent.content.read` is
* the only method on the content tier, and every other method — a command, a
* list read, a different `agent.*.read` — keeps the shared tier. A prefix or
* suffix match would silently widen the content tier to methods whose peer-side
* allowance is the shared one — 64/s through 2.1.6, where exceeding it closes
* the SESSION (1011) — so a new content-plane method must be named deliberately.
*/
function classifyRateTier(method) {
	return method === "agent.content.read" ? "content" : "shared";
}
/**
* The reconnect wait one read is granted, and whether the CALLER's deadline is
* what shortens it (issue #21).
*
* Returned together, from the RAW remaining time, because the two answers must
* not be re-derived from the timer value: the wait is CEILED for `setTimeout`
* (which truncates a fractional delay, and a budget-capped wait firing a
* millisecond early would report the deadline as expired sub-ms before it is).
* A raw remaining of 4,999.4 ms against a 5,000 ms allowance therefore yields a
* 5,000 ms wait — EQUAL to the allowance, yet the deadline was the shorter
* bound. Deciding `deadlineCapped` from the ceiled wait would report a spent
* budget as a plain transport loss, and a wait answer converts only the
* deadline class into the graceful stop that keeps its partial content.
*
* A wait is never zero: the caller refuses a spent deadline before this, and
* `setTimeout` treats anything below 1 ms as "as soon as possible".
*/
function reconnectWait(remainingMs, allowanceMs) {
	if (remainingMs === void 0 || remainingMs >= allowanceMs) return {
		waitMs: allowanceMs,
		deadlineCapped: false
	};
	return {
		waitMs: Math.min(allowanceMs, Math.max(1, Math.ceil(remainingMs))),
		deadlineCapped: true
	};
}
/**
* The connection's two pacing tiers: an admission is taken from the tier its
* `method` classifies to (see {@link classifyRateTier}), never from a shared
* pool, so neither tier's burst spends or delays the other's.
*/
var TieredRateLimiter = class {
	#tiers;
	constructor(sharedBudgetPerSecond, contentBudgetPerSecond) {
		this.#tiers = {
			shared: new SecondWindowRateLimiter(sharedBudgetPerSecond),
			content: new SecondWindowRateLimiter(contentBudgetPerSecond)
		};
	}
	/** Waits for one admission on the tier `method` classifies to. */
	acquire(method) {
		return this.#tiers[classifyRateTier(method)].acquire();
	}
};
const noop$1 = () => {};
function makeSilentLogger$1() {
	const log = () => {};
	log.error = noop$1;
	log.trace = noop$1;
	log.enabled = false;
	log.newScope = () => log;
	return log;
}
const silentComponentLogger$1 = { forComponent: () => makeSilentLogger$1() };
/** Noise reported the peer's static key does not match the pinned identity. */
var IdentityMismatchError = class extends Error {
	constructor() {
		super("peer static key does not match the pinned desktopIdentity");
	}
};
/** The peer rejected the hello echo with INVALID_CONNECTION_STATE. */
var ProtocolVersionError = class extends Error {
	constructor(cause) {
		super(`protocol version confirmation rejected: ${cause}`);
	}
};
/** authenticate was rejected with GRANT_REVOKED / UNAUTHENTICATED. */
var AuthRejectedError = class extends Error {
	reason;
	constructor(reason) {
		super(`authenticate rejected with ${reason}`);
		this.reason = reason;
	}
};
/** The attempt was cancelled (close() moved the epoch on). */
var CancelledError = class extends Error {
	constructor() {
		super("connection attempt cancelled");
	}
};
/**
* Every candidate host failed to dial (distinct from a single host failing
* while a later one succeeded). Carries the last per-host error as its message
* so the log still names a concrete socket failure.
*/
var AllHostsUnreachableError = class extends Error {
	deviceId;
	hosts;
	lastError;
	constructor(deviceId, hosts, lastError) {
		super(hosts.length === 0 ? `no direct address and the relay could not connect (last: ${lastError.message})` : `all candidate hosts unreachable (last: ${lastError.message})`);
		this.deviceId = deviceId;
		this.hosts = hosts;
		this.lastError = lastError;
		this.name = "AllHostsUnreachableError";
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/** True when the attempt failed because NO candidate host could be dialed. */
function isAllHostsUnreachable(error) {
	return error instanceof AllHostsUnreachableError;
}
/**
* Whether a failed establishment attempt blames THIS ADDRESS or the PAIRING.
*
* The per-host class is the default because the alternative is worse: a stale
* first address on a multi-homed desktop would otherwise abort the whole pass
* even though a later candidate would have connected. The terminal faces are
* named explicitly:
*
*  - {@link IdentityMismatchError} — the peer's pinned static key is wrong. That
*    is about the PAIRING, and the supervisor marks the device
*    `identity-mismatch`; another address cannot fix it.
*  - {@link ProtocolVersionError} — the peer refused the version echo. Also the
*    pairing, not the address.
*  - {@link AuthRejectedError} — authenticate was refused (GRANT_REVOKED /
*    UNAUTHENTICATED). Same reasoning.
*  - {@link CancelledError} — `close()` raced the attempt; the supervisor's epoch
*    guard handles it, and falling through to another candidate would be wrong.
*/
function isPerHostFailure(error) {
	return !(error instanceof IdentityMismatchError || error instanceof ProtocolVersionError || error instanceof AuthRejectedError || error instanceof CancelledError);
}
function isPeerIdentityMismatch(error) {
	if (!(error instanceof Error)) return false;
	if (error.name === "UnexpectedPeerError") return true;
	return /does not match expected remote identity key/i.test(error.message);
}
/** Parses a positive finite number, or returns undefined for the fallback. */
function positive$2(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : void 0;
}
/**
* Sizes the business in-flight window from the peer's hello-reported
* `inFlightRequests`, per spec §3.4「取回报一半」: take HALF the allowance, so
* the client never saturates the peer's own concurrency budget and leaves room
* for the peer's other sessions.
*
* `BUSINESS_MAX_IN_FLIGHT` is the CEILING on the result, not a floor: a peer
* reporting 64 gets 8, not 32. The floor is 1, because a report of 1 would
* otherwise yield `floor(1/2) = 0` — a window that admits nothing and can never
* be released by anything, i.e. a permanent deadlock rather than a limit.
*/
function businessWindowFor(reportedInFlightRequests) {
	return Math.max(1, Math.min(BUSINESS_MAX_IN_FLIGHT, Math.floor(reportedInFlightRequests / 2)));
}
/**
* The destinations a `connection.endpoints` answer may contribute, in the order
* the peer listed them (issue #143). Empty when the answer must be discarded.
*
* TWO answers are refused WHOLE:
*
*  - **the identity pin.** The answer must name the very desktop this record is
*    pinned to (`DeviceRecord.desktopIdentity`). Noise already pins the peer's
*    static key, so this is not the adversarial case it protects against — it
*    is the defence against a CONFUSED answer (a proxy, a desktop whose identity
*    was regenerated, a future protocol that answers for more than one host):
*    the list decides where this client dials, so a list that cannot be
*    attributed to our own desktop may not change it;
*  - a MISSING or NON-STRING `desktopIdentity`: `undefined !== pin`, and a
*    number is not the pin either, so both fall out of the same comparison.
*
* One refusal is per ENTRY: `advertisedEndpointSchema`, the peer's own
* destination schema, rejects a LOOPBACK destination (a shared address that
* resolves to our own machine would send the next reconnect to the wrong host)
* and normalizes the host (case, IPv6), so the archive never stores a spelling
* the dial cannot use. One unusable row must not discard its neighbours.
*
* NOT total on the wire shape, deliberately: a non-object answer or a non-array
* `endpoints` throws here, and `#learnEndpoints`' one structural `catch` is what
* turns that into the silent no-op the contract promises. Defending each shape
* twice would look safer and be worse: the redundancy masks which guard a test
* actually pins (issue #114's lesson), and the whole ANSWER is untrusted
* anyway, so the boundary belongs at the caller, where the handshake can see
* it. `endpoints ?? []` is the one shape that needs no throw: it is the legal
* "no addresses right now" answer (the desktop's `addresses` can be empty).
*
* No length bound is needed here: one JSON-RPC record is capped at 64 KiB by
* the transport, and the desktop's own snapshot is `addresses.slice(0, 32)`.
*/
/**
* The peer's `connection.endpoints` answer, validated (issue #143, #438): the
* identity pin is judged ONCE for both halves, then each endpoint and the relay
* are filtered by the pinned schemas independently — one junk entry never
* discards a good one, and a junk relay never discards the endpoints.
*/
function advertisedSnapshot(result, desktopIdentity) {
	const answer = result;
	if (answer.desktopIdentity !== desktopIdentity) return { endpoints: [] };
	const endpoints = [];
	for (const raw of answer.endpoints ?? []) {
		const parsed = advertisedEndpointSchema.safeParse(raw);
		if (parsed.success) endpoints.push(parsed.data);
	}
	const relay = relayEndpointSchema.safeParse(answer.relay);
	return relay.success ? {
		endpoints,
		relay: relay.data
	} : { endpoints };
}
/**
* The desktop's content-read allowance: 512/s, and the SAME in both generations
* (`RemoteAccessService.ts` counts `agent.content.read` on its own counter,
* 512 in v2.1.6 and v2.1.7 alike; only the shared line moved, 64 ⇒ 256).
*
* A CEILING on the derived tier, not a third knob. The 8 : 1 ratio exists so an
* operator who LOWERS the shared budget lowers both tiers; upward, the ratio
* would spend headroom the peer does not have — `rateBudgetPerSecond: 256`
* (2.1.7's SHARED figure, an easy number to copy) derives 2,048/s, which the
* limiter's 1 ms gap compresses to ~1,000/s against this allowance, so roughly
* every other content read is refused. On >=2.1.7 each refusal costs up to a
* second plus one replay and a second refusal fails the whole read; on <=2.1.6
* an overrun closes the SESSION (1011). Because this line is
* generation-INDEPENDENT, bounding it needs no generation detection — the one
* bound in this file that does not.
*
* 512 is the ceiling and 333/s is what the limiter then ACHIEVES from it
* (`(1,000 + 150) / 512` ceils to a 3 ms gap), so the saturated tier still
* keeps a 1.5x margin on arrival times.
*/
const CONTENT_BUDGET_CEILING_PER_SECOND = 512;
/**
* The content-read tier's budget for a given SHARED budget.
*
* ONE injected knob, two tiers: an operator who lowers `rateBudgetPerSecond`
* lowers both, and the content tier keeps the production proportion between
* them rather than staying pinned at 256 while the shared tier shrinks. An
* absent injection is the production default (which yields exactly
* `DEFAULT_CONTENT_READ_BUDGET_PER_SECOND`).
*
* Upward the ratio stops at {@link CONTENT_BUDGET_CEILING_PER_SECOND}: past a
* shared budget of 64 the derived value would exceed an allowance that never
* changed, so it is clamped instead of trying to pace past it.
*
* Exported for `tests/unit/contentBudgetCeiling.test.ts`, the same reason
* `reconnectWait` is: the ceiling is a property of this mapping, and asserting
* it through the limiter's timing would be a slower, flakier version of the
* same claim.
*/
function contentBudgetFor(sharedBudgetPerSecond) {
	const derived = Math.ceil((sharedBudgetPerSecond ?? 32) * 8);
	return Math.min(CONTENT_BUDGET_CEILING_PER_SECOND, derived);
}
function defer() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	promise.catch(noop$1);
	return {
		promise,
		resolve,
		reject
	};
}
/**
* One supervised connection per paired device.
*
* Concurrency ownership: the JsonRpcClient is constructed with
* maxInFlight 8 and is the ONLY in-flight limiter; this class adds rate
* smoothing on top and deliberately no second semaphore. Housekeeping RPCs
* (hello/authenticate/ping/refresh) call the raw client directly — they
* bypass the rate smoothing but share the in-flight window, which is the
* documented tradeoff of a single-channel client (see the task report):
* under a fully saturated business window a ping may queue, bounded by the
* 2×heartbeatMs silence window (40s default).
*/
var DeviceConnection = class {
	record;
	#identity;
	#limiter;
	#backoffInitialMs;
	#backoffMaxMs;
	#refreshGraceMs;
	#connectTimeoutMs;
	#rpcTimeoutMs;
	#protocolVersions;
	#helloProtocolVersions;
	#transportRetryWaitMs;
	#onAdvertisedEndpoints;
	#onAdvertisedRelay;
	#stateListeners = /* @__PURE__ */ new Set();
	/**
	* Callers parked in {@link waitForSettled}. Separate from the state listeners
	* because their lifetime is ONE wait: a listener stays for the lifecycle, a
	* settle waiter removes itself the moment it is answered (or times out), and
	* mixing them would leave every answered wait in the multicast set.
	*/
	#settleWaiters = /* @__PURE__ */ new Set();
	/**
	* Waits parked inside `#awaitReconnect`. close() drains them: a shutdown has
	* no reconnect to wait for, and — the case that matters — a close() followed
	* by a fresh connect() must not let an OLD lifecycle's replay ride the new
	* one. close() may fire NO state transition at all (setting 'offline' when
	* the state is already 'offline' is a no-op), so the listeners alone cannot
	* be relied on to notice.
	*/
	#replayWaiters = /* @__PURE__ */ new Set();
	/** Notification handlers, re-attached to every new client after a reconnect. */
	#notificationHandlers = /* @__PURE__ */ new Set();
	/**
	* Subset of {@link #notificationHandlers} already attached to the CURRENT
	* live client's listener list. Cleared whenever the link is torn down, since
	* the next client starts with no listeners of its own.
	*/
	#attachedHandlers = /* @__PURE__ */ new Set();
	#timers = /* @__PURE__ */ new Map();
	/**
	* The transport call the dial hands a socket to.
	*
	* A named accessor, not a bare module import, for the same reason
	* `#houseCall` exists: the connect function is the ONE place the connection
	* decides how a link is turned into a channel, and naming it makes that
	* decision observable from a test (issue #28's client-side write failure can
	* be injected nowhere else, since the `#`-private dial is not addressable and
	* the transport captures its own write sink at construction).
	*/
	[CHANNEL_SEAM] = { connectSecureChannel };
	#state = "offline";
	/**
	* The relay ENDPOINT that refused the upgrade with 401/403 (#445), not a
	* boolean: `#learnEndpoints` can replace the record's relay when the desktop
	* starts self-hosting, and the NEW entry deserves a probe. A boolean would
	* keep suppressing the very remedy the verdict names. Cleared by an explicit
	* close() or identity-mismatch (a new generation); NOT by the transient
	* `offline` the failure itself emits, because that IS the retry the latch
	* exists to suppress.
	*/
	#relayGrantRequiredFor;
	#limits = { ...FALLBACK_LIMITS };
	#running = false;
	#epoch = 0;
	#attempt = 0;
	/**
	* The controller of the attempt in flight — a dial or its Noise handshake.
	* `close()` aborts it: without this, a close that lands while a dial is
	* awaiting can return a link after the lifecycle is down and run a full
	* hello/authenticate against a connection the client has abandoned (#455).
	* It cannot publish `connected`: #handshake's epoch gate runs first.
	*/
	#attemptController;
	#cycle = defer();
	#link;
	#refreshFirstFailureAt;
	/** Measured `serverTime - local now`, from `connection.ping`; 0 until measured. */
	#clockOffsetMs = 0;
	#clockOffsetMeasured = false;
	/** The one refresh call in flight — the timer and the reactive path share it. */
	#refreshInFlight;
	#pendingPings = /* @__PURE__ */ new Set();
	/**
	* Upload-chunk acknowledgements in flight, keyed by the chunk's own
	* `requestId` (issue #306). The apes of the upload window live here rather
	* than in a per-call listener: ONE notification handler is attached for the
	* connection's lifetime, and a waiter registers itself before its chunk is
	* written, so an ack that arrives while `channel.write` is still resolving is
	* never lost.
	*/
	#uploadAcks = /* @__PURE__ */ new Map();
	#token;
	#tokenExpiresAt;
	/**
	* Hosts whose LAST attempt failed for that ADDRESS's own reason (issue #220).
	* A pass dials the hosts it has not failed yet FIRST, so a stale candidate
	* sitting first in `record.hosts` cannot cost its dial timeout on every
	* reconnect — the rule the official client states as "failed candidates
	* rotate behind untried addresses across retries, so the round budget cannot
	* permanently starve a later route"
	* (`.scratch-csa/docs/references/remote-access/connectivity.md` §Connection
	* lifetime; the tree is gitignored, and its remote-agent directory is the
	* same `16e505fe` at app tags v0.5.2 and v0.5.3, so this is not a rule that
	* arrived with a newer app).
	*
	* Demotion is ORDER, never exclusion: with every host marked the list falls
	* back to record order, so a record whose only address is marked still dials
	* it. A mark is cleared when that host itself connects, so a repaired address
	* returns to the front on its own — no expiry timer, no persistence, no
	* config key. A pairing-level verdict and a cancellation never mark (they are
	* not this address's fault: the line `isPerHostFailure` draws for the
	* handshake face, mirrored explicitly in the dial face, where only
	* `IdentityMismatchError` can arise today), and `close()` keeps the marks
	* because they describe addresses, not this lifecycle.
	*/
	#demotedHosts = /* @__PURE__ */ new Set();
	#wsOptions;
	constructor(opts) {
		this.record = opts.record;
		this.#wsOptions = opts.wsOptions;
		this.#identity = opts.identity;
		this.#limiter = new TieredRateLimiter(opts.rateBudgetPerSecond ?? 32, contentBudgetFor(opts.rateBudgetPerSecond));
		this.#backoffInitialMs = opts.backoffInitialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
		this.#backoffMaxMs = opts.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
		this.#refreshGraceMs = opts.refreshGraceMs ?? DEFAULT_REFRESH_GRACE_MS;
		this.#connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS$1;
		this.#rpcTimeoutMs = opts.rpcTimeoutMs;
		this.#protocolVersions = opts.protocolVersions ?? DEFAULT_PROTOCOL_VERSIONS;
		this.#helloProtocolVersions = opts.helloProtocolVersions ?? this.#protocolVersions;
		this.#transportRetryWaitMs = opts.transportRetryWaitMs ?? 5e3;
		this.#onAdvertisedEndpoints = opts.onAdvertisedEndpoints;
		this.#onAdvertisedRelay = opts.onAdvertisedRelay;
		this.rpc.onNotification((method, params) => this.#onUploadNotification(method, params));
	}
	/**
	* The business RPC surface: rate-smoothed and gated on `connected`. Typed
	* as JsonRpcClient (a delegating Proxy), so tools call exactly the landed
	* rpc API while the connection owns pacing and the offline fail-fast.
	*/
	get rpc() {
		return this.#facade;
	}
	/** Effective limits: hello-reported values with conservative fallbacks applied. */
	get limits() {
		return this.#limits;
	}
	get state() {
		return this.#state;
	}
	/**
	* True while the CURRENT relay is the endpoint that refused the upgrade with
	* 401/403 on this connection (#445). `cherry_devices` and the settings page
	* report it so an operator can see why the fallback is not being tried. A
	* record whose relay changed no longer reports the old problem.
	*/
	get relayGrantRequired() {
		return sameRelay(this.#relayGrantRequiredFor, this.record.relay);
	}
	/**
	* TEST INJECTION ONLY: overrides the reconnect backoff computation for
	* EVERY attempt until the test clears it (see {@link #backoffDelay}) — a
	* test sequences a fast first reconnect with slow later ones by returning
	* a small value while `attempts` is low and a large one afterwards. Never
	* set in production wiring.
	*/
	retryBackoffInitialMs;
	/**
	* Whether a dialed link is currently committed.
	*
	* Read-only view of state this class already owns, exposed because the
	* `connecting`-with-a-link window is a REAL state a test must be able to
	* target: `#establish` commits `#link` before `#handshake` completes, so
	* "state is connecting" and "no link exists" are different situations with
	* different correct behaviour for a business request.
	*/
	get hasLink() {
		return this.#link !== void 0;
	}
	/**
	* Business-facing rpc facade.
	*
	* `dispose` is ALWAYS a local no-op, even when a client is live. Tearing down
	* the live JsonRpcClient through this property would kill the connection's
	* own housekeeping channel (heartbeat/refresh) and leave the supervisor
	* believing it is `connected` with no way to notice — `close()` is the only
	* supported teardown. Everything else is forwarded to the live client.
	*
	* `onNotification` is registry-owned: handlers are remembered for the whole
	* lifecycle and re-attached on every reconnect, and an ALREADY-live client is
	* attached to exactly once per handler.
	*/
	#facade = new Proxy({}, { get: (_target, prop) => {
		if (prop === "request") return (method, params, opts) => this.#businessRequest(method, params, opts);
		if (prop === "onNotification") return (handler) => {
			this.#notificationHandlers.add(handler);
			const link = this.#link;
			if (link === void 0) return;
			if (this.#attachedHandlers.has(handler)) return;
			link.client.onNotification(handler);
			this.#attachedHandlers.add(handler);
		};
		if (prop === "dispose") return noop$1;
		const link = this.#link;
		if (link === void 0) return void 0;
		const value = Reflect.get(link.client, prop);
		return typeof value === "function" ? value.bind(link.client) : value;
	} });
	/**
	* Subscribes to state transitions (fired on change only). The state set is
	* closed: connected | connecting | offline | disabled | identity-mismatch.
	*/
	onState(cb) {
		this.#stateListeners.add(cb);
	}
	/**
	* Waits for an attempt that is ALREADY IN FLIGHT to settle, bounded by
	* `timeoutMs`, and answers with the state it ends on.
	*
	* The only state this waits on is `connecting`: an attempt is running, and
	* its outcome is what the caller asked about. `connected` is answered at
	* once, and so are `offline` (parked in backoff), `disabled` and
	* `identity-mismatch` — no wait can change those, and waiting on them would
	* merely delay the caller's answer by the whole bound. `offline` is the
	* common case for a genuinely powered-off desktop, so it is the one that
	* matters: the tools stay fail-fast there.
	*
	* This NEVER starts an attempt — it observes one the pool already started.
	* That is the line the tool face has always drawn (a tool must not dial); the
	* wait only stops the tool from calling a live dial a failure.
	*
	* The bound expiring is not an error: the current state (`connecting`) is
	* returned, and the caller judges it exactly as it would have without the
	* wait.
	*/
	async waitForSettled(timeoutMs) {
		if (this.#state !== "connecting" || timeoutMs <= 0) return this.#state;
		return new Promise((resolve) => {
			let settled = false;
			let timer;
			const finish = (state) => {
				if (settled) return;
				settled = true;
				if (timer !== void 0) clearTimeout(timer);
				this.#settleWaiters.delete(onState);
				resolve(state);
			};
			const onState = (state) => {
				if (state !== "connecting") finish(state);
			};
			timer = setTimeout(() => finish(this.#state), timeoutMs);
			this.#settleWaiters.add(onState);
			if (this.#state !== "connecting") finish(this.#state);
		});
	}
	/**
	* Streams ONE local file through the peer's upload surface (issue #306):
	* `prepare` → 1 MiB binary chunks (window 2) → `complete` → poll `get` to
	* `ready`. Returns the upload id the send will reference; the bytes are never
	* retained by this class.
	*
	* The caller supplies `read`, so the connection stays filesystem-agnostic.
	* The digest is computed HERE, from the exact bytes written, and handed to
	* `complete` as `expectedSha256`: the peer's verification then compares two
	* independent runs of the same hash rather than trusting a caller's claim.
	*
	* ANY failure after `prepare` cancels the upload before rethrowing. A failed
	* `prepare` has nothing to cancel, and a cancelled upload is NOT_FOUND at the
	* peer — both are correct: the staging area must not keep a half file.
	*/
	async uploadFile(input) {
		if (this.#limits.uploads !== 1) throw new UploadUnsupportedError(this.record.deviceId);
		if (this.#state !== "connected") throw new DeviceUnavailableError(this.record.deviceId, this.#state);
		const { signal } = input;
		const uploadId = randomUUID();
		const attemptClient = this.#link?.client;
		let staged = false;
		let writerEpoch = "0";
		try {
			const prepared = await this.rpc.request("agent.uploads.prepare", {
				uploadId,
				filename: input.filename,
				mediaType: input.mediaType,
				checksumAlgorithm: "sha256",
				byteLength: input.byteLength
			});
			staged = true;
			writerEpoch = String(prepared["writerEpoch"] ?? "0");
			const hash = createHash("sha256");
			await this.#sendUploadChunks(uploadId, writerEpoch, input, 0, hash, signal);
			const sha256 = hash.digest("hex");
			await this.rpc.request("agent.uploads.complete", {
				uploadId,
				writerEpoch,
				expectedSha256: sha256
			});
			await this.#waitUploadReady(uploadId, input.pollMs ?? 50, signal);
			return {
				uploadId,
				writerEpoch,
				sha256,
				byteLength: input.byteLength
			};
		} catch (error) {
			if (staged) {
				const resumed = await this.#resumeUpload(uploadId, writerEpoch, input, attemptClient, error, signal);
				if (resumed !== void 0) return resumed;
				try {
					await this.rpc.request("agent.uploads.cancel", { uploadId });
				} catch {}
			}
			throw error;
		}
	}
	/**
	* Writes `input` from `from` to the end, hashing every byte it SENDS.
	*
	* The window is drained before any failure leaves this function: a chunk
	* still in flight when a SIBLING fails would otherwise reject with no
	* observer (link teardown rejects every waiter at once), which surfaces as a
	* process-level unhandledRejection rather than the upload's own error.
	*/
	async #sendUploadChunks(uploadId, writerEpoch, input, from, hash, signal) {
		const window = [];
		let offset = from;
		try {
			while (offset < input.byteLength) {
				signal?.throwIfAborted();
				const length = Math.min(uploadTransferLimits.chunkBytes, input.byteLength - offset);
				const bytes = await input.read(offset, length, signal);
				if (bytes.length !== length) throw new Error(`upload read returned ${bytes.length} bytes at offset ${offset}, expected ${length}`);
				hash.update(bytes);
				const chunkOffset = offset;
				const chunkWrite = this.#writeUploadChunk(uploadId, writerEpoch, chunkOffset, bytes, signal);
				chunkWrite.catch(() => {});
				window.push(chunkWrite);
				if (window.length >= uploadTransferLimits.window) await window.shift();
				offset += length;
			}
			await Promise.all(window);
		} catch (error) {
			await Promise.allSettled(window);
			throw error;
		}
	}
	/**
	* Hashes `[0, upTo)` WITHOUT sending it: after a resume the peer already holds
	* those bytes, but `complete` still needs one digest over the WHOLE file, and
	* the peer's own digest is not a substitute for computing it here (the two
	* independent runs are the point of `expectedSha256`).
	*/
	async #hashUploadPrefix(input, upTo, hash, signal) {
		let offset = 0;
		while (offset < upTo) {
			signal?.throwIfAborted();
			const length = Math.min(uploadTransferLimits.chunkBytes, upTo - offset);
			const bytes = await input.read(offset, length, signal);
			if (bytes.length !== length) throw new Error(`upload read returned ${bytes.length} bytes at offset ${offset}, expected ${length}`);
			hash.update(bytes);
			offset += length;
		}
	}
	/**
	* The single resume attempt of issue #327.
	*
	* Returns the finished upload, or `undefined` when this is not a case the
	* resume can honestly serve — a non-transport failure, no reconnect inside
	* the window, a peer that no longer knows the upload, a different writer
	* epoch, or any failure of the resume itself. `undefined` means "the caller's
	* original error stands"; it never masks that error with a new one.
	*/
	async #resumeUpload(uploadId, writerEpoch, input, deadClient, error, signal) {
		if (!(error instanceof UploadInterruptedError || error instanceof DeviceUnavailableError || error instanceof TransportLostError)) return void 0;
		if ((await this.#awaitReconnect(3e4, deadClient ?? this.#link?.client)).kind !== "connected") return void 0;
		try {
			const state = await this.rpc.request("agent.uploads.get", { uploadId });
			if (String(state["uploadId"] ?? "") !== uploadId) return void 0;
			const peerEpoch = String(state["writerEpoch"] ?? "");
			if (peerEpoch !== writerEpoch) return void 0;
			const hash = createHash("sha256");
			if (state["state"] === "ready") {
				await this.#hashUploadPrefix(input, input.byteLength, hash, signal);
				const sha256 = hash.digest("hex");
				if (String(state["sha256"] ?? "") !== sha256) return void 0;
				return {
					uploadId,
					writerEpoch,
					sha256,
					byteLength: input.byteLength
				};
			}
			if (state["state"] !== "receiving") return void 0;
			const committed = Number(state["committedOffset"]);
			if (!Number.isSafeInteger(committed) || committed < 0 || committed > input.byteLength) return;
			const resumed = await this.rpc.request("agent.uploads.resume", {
				uploadId,
				resumeId: randomUUID(),
				expectedWriterEpoch: peerEpoch
			});
			const resumedFrom = Number(resumed["committedOffset"]);
			if (!Number.isSafeInteger(resumedFrom) || resumedFrom < 0 || resumedFrom > input.byteLength) return;
			await this.#hashUploadPrefix(input, resumedFrom, hash, signal);
			await this.#sendUploadChunks(uploadId, writerEpoch, input, resumedFrom, hash, signal);
			const sha256 = hash.digest("hex");
			await this.rpc.request("agent.uploads.complete", {
				uploadId,
				writerEpoch,
				expectedSha256: sha256
			});
			await this.#waitUploadReady(uploadId, input.pollMs ?? 50, signal);
			return {
				uploadId,
				writerEpoch,
				sha256,
				byteLength: input.byteLength
			};
		} catch {
			return;
		}
	}
	/** One chunk plus its ack. The waiter is registered BEFORE the write, so an
	*  ack that arrives while `channel.write` is still settling cannot be lost. */
	async #writeUploadChunk(uploadId, writerEpoch, offset, bytes, signal) {
		const link = this.#link;
		if (this.#state !== "connected" || link === void 0) throw new DeviceUnavailableError(this.record.deviceId, this.#state);
		const requestId = randomUUID();
		const ack = this.#waitUploadAck(requestId, uploadId, signal);
		try {
			const chunk = {
				kind: "upload",
				requestId,
				uploadId,
				writerEpoch,
				offset: String(offset),
				bytes
			};
			await link.channel.write(chunk);
		} catch (error) {
			ack.cancel(error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
		const committed = await ack.promise;
		if (committed !== offset + bytes.length) throw new Error(`upload ack for ${uploadId} committed ${committed}, expected ${offset + bytes.length}`);
	}
	/** Registers one ack waiter. `cancel` is idempotent: the first settlement wins. */
	#waitUploadAck(requestId, uploadId, signal) {
		let settled = false;
		let settleResolve = () => {};
		let settleReject = () => {};
		const promise = new Promise((resolve, reject) => {
			settleResolve = resolve;
			settleReject = reject;
		});
		promise.catch(() => {});
		let timer;
		const cleanup = () => {
			if (timer !== void 0) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			this.#uploadAcks.delete(requestId);
		};
		const finish = (fn) => {
			if (settled) return;
			settled = true;
			cleanup();
			fn();
		};
		const resolve = (committedOffset) => finish(() => settleResolve(committedOffset));
		const reject = (error) => finish(() => settleReject(error));
		const onAbort = () => {
			reject(signal?.reason instanceof Error ? signal.reason : /* @__PURE__ */ new Error(`upload ${uploadId} aborted`));
		};
		timer = setTimeout(() => {
			reject(/* @__PURE__ */ new Error(`upload ack for ${uploadId} timed out`));
		}, DEFAULT_UPLOAD_ACK_TIMEOUT_MS);
		if (signal?.aborted === true) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		if (!settled) this.#uploadAcks.set(requestId, {
			uploadId,
			resolve,
			reject,
			cleanup
		});
		return {
			promise,
			cancel: (error) => reject(error)
		};
	}
	/** `agent.uploads.ack` arrives as a JSON-RPC notification, never as a reply. */
	#onUploadNotification(method, params) {
		if (method !== "agent.uploads.ack") return;
		const parsed = uploadAckSchema.safeParse({
			jsonrpc: "2.0",
			method,
			params
		});
		if (!parsed.success) return;
		const ack = parsed.data.params;
		const waiter = this.#uploadAcks.get(ack.requestId);
		if (waiter === void 0) return;
		if (ack.ok) {
			if (ack.uploadId !== waiter.uploadId) {
				waiter.reject(/* @__PURE__ */ new Error(`upload ack named ${ack.uploadId}, expected the chunk's own ${waiter.uploadId}`));
				return;
			}
			waiter.resolve(Number(ack.committedOffset));
		} else waiter.reject(new UploadRefusedError(ack.error.reason, ack.error.message));
	}
	/** Polls `agent.uploads.get` until the peer finishes verifying. */
	async #waitUploadReady(uploadId, pollMs, signal) {
		for (let attempt = 0; attempt < 120; attempt += 1) {
			signal?.throwIfAborted();
			const snapshot = await this.rpc.request("agent.uploads.get", { uploadId });
			const state = String(snapshot["state"] ?? "");
			if (state === "ready") return;
			if (state === "failed") {
				const code = String(snapshot["failureCode"] ?? "VERIFICATION_FAILED");
				throw new UploadRefusedError(code, `upload ${uploadId} failed verification (${code})`);
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
		throw new Error(`upload ${uploadId} is still verifying after its poll budget; the peer may be stuck`);
	}
	/** Link teardown rejects every chunk waiter: no ack can arrive any more. */
	#rejectUploadAcks() {
		for (const waiter of [...this.#uploadAcks.values()]) waiter.reject(new UploadInterruptedError(this.record.deviceId, waiter.uploadId));
	}
	/**
	* Starts (or joins) the supervised lifecycle. Resolves once this cycle
	* reaches `connected`; rejects with the cycle's failure. Transient
	* failures keep being retried in the background by the backoff loop even
	* after this promise rejected.
	*/
	connect() {
		if (!this.record.enabled) {
			this.#setState("disabled");
			return Promise.reject(/* @__PURE__ */ new Error(`device ${this.record.deviceId} is disabled`));
		}
		if (this.#state === "connected") return Promise.resolve();
		if (!this.#running) {
			this.#running = true;
			this.#cycle = defer();
			this.#tryEstablish();
		}
		return this.#cycle.promise;
	}
	/** Tears the supervised lifecycle down: timers, channel, client, retries. */
	async close() {
		this.#running = false;
		this.#epoch += 1;
		this.#attemptController?.abort();
		this.#relayGrantRequiredFor = void 0;
		for (const abort of [...this.#replayWaiters]) abort({ kind: "abandoned" });
		this.#clearAllTimers();
		this.#teardownLink();
		this.#setState("offline");
		this.#cycle.reject(/* @__PURE__ */ new Error(`device ${this.record.deviceId}: connection closed`));
	}
	#tryEstablish() {
		if (!this.#running) return;
		const epoch = this.#epoch += 1;
		this.#attempt += 1;
		this.#establish(epoch).then(() => {
			if (epoch !== this.#epoch) return;
			this.#attempt = 0;
			this.#cycle.resolve();
		}, (error) => {
			if (epoch !== this.#epoch) return;
			this.#onAttemptFailed(error);
		});
	}
	#onAttemptFailed(error) {
		this.#teardownLink();
		if (error instanceof CancelledError) return;
		if (error instanceof IdentityMismatchError) {
			this.#running = false;
			this.#relayGrantRequiredFor = void 0;
			this.#setState("identity-mismatch");
			console.error(`[cherry-remote] device ${this.record.deviceId}: ${error.message}; marked identity-mismatch and disconnected — re-pair the device`);
			this.#cycle.reject(/* @__PURE__ */ new Error(`device ${this.record.deviceId}: identity mismatch`));
			return;
		}
		if (error instanceof ProtocolVersionError) {
			this.#running = false;
			this.#setState("offline");
			console.error(`[cherry-remote] device ${this.record.deviceId}: protocol version incompatible (${clipText(error.message, 240)}); upgrade Cherry Studio / the plugin`);
			this.#cycle.reject(/* @__PURE__ */ new Error(`device ${this.record.deviceId}: protocol version incompatible`));
			return;
		}
		if (error instanceof AuthRejectedError) {
			this.#running = false;
			this.#setState("offline");
			const hint = error.reason === "GRANT_REVOKED" ? "grant revoked by the desktop — re-pair the device" : "pairing invalid (local identity regenerated or device removed on the peer) — re-pair the device";
			console.error(`[cherry-remote] device ${this.record.deviceId}: ${hint}`);
			this.#cycle.reject(/* @__PURE__ */ new Error(`device ${this.record.deviceId}: authenticate rejected (${error.reason})`));
			return;
		}
		this.#setState("offline");
		this.#cycle.reject(error instanceof Error ? error : new Error(String(error)));
		this.#cycle = defer();
		if (!this.#running) return;
		const delay = this.#backoffDelay();
		const hint = isAllHostsUnreachable(error) && this.record.hosts.length > 0 ? " — all candidate addresses were unreachable; if the desktop moved, update them via the device card 地址维护 (address maintenance)" : isAllHostsUnreachable(error) ? " — the relay was the only path for this device; check the relay and the desktop's relay settings" : "";
		const detail = error instanceof Error ? error.message : String(error);
		console.warn(`[cherry-remote] device ${this.record.deviceId} offline (${clipText(detail, 240)}); reconnecting in ${delay}ms${hint}`);
		this.#setTimer("backoff", setTimeout(() => this.#tryEstablish(), delay));
	}
	#backoffDelay() {
		const exponent = Math.min(Math.max(this.#attempt - 1, 0), 30);
		const initialMs = this.retryBackoffInitialMs?.() ?? this.#backoffInitialMs;
		const capped = Math.min(initialMs * 2 ** exponent, this.#backoffMaxMs);
		return Math.round(capped * (.8 + Math.random() * .2));
	}
	/**
	* One establishment pass: try each candidate host in order. Per-host
	* network failures fall through to the next candidate — the §6
	* 「候选地址全部不可达」 verdict only holds when EVERY host failed.
	*
	* Each candidate dials with ITS OWN port from `record.ports`; the record-level
	* `port` (the winner's at pairing, the operator's after a PATCH) is the
	* fallback for an in-memory record assembled without the map (issue #135).
	* Before that, one port was shared by every host, so a reconnect to a
	* non-winner host dialed the right scheme at the wrong port.
	*
	* "Per-host" covers the CHANNEL-LEVEL handshake failures as well as the dial:
	* a socket that opens and then dies mid-handshake (the peer accepted the TCP
	* connection and went away, a proxy reset it, the Noise exchange was cut) is a
	* property of THAT ADDRESS, and a multi-homed desktop whose first address is
	* stale is exactly the case the candidate list exists for. The terminal faces
	* — identity mismatch, protocol-version confirmation, rejected authentication —
	* are properties of the PAIRING, so they still abort the whole pass instead of
	* being blamed on one address.
	*/
	async #establish(epoch) {
		const attempt = new AbortController();
		this.#attemptController = attempt;
		try {
			await this.#establishAttempt(epoch, attempt);
		} finally {
			if (this.#attemptController === attempt) this.#attemptController = void 0;
		}
	}
	async #establishAttempt(epoch, attempt) {
		this.#setState("connecting");
		if (this.record.hosts.length === 0 && this.record.relay === void 0) throw new AllHostsUnreachableError(this.record.deviceId, this.record.hosts, /* @__PURE__ */ new Error("the device record has no candidate hosts"));
		let lastError = /* @__PURE__ */ new Error(`device ${this.record.deviceId}: all candidate hosts unreachable`);
		const directDeadline = this.record.relay === void 0 ? Number.POSITIVE_INFINITY : performance.now() + this.#connectTimeoutMs;
		for (const host of this.#dialOrder()) {
			const directRemaining = directDeadline - performance.now();
			if (directRemaining <= 0) {
				lastError = /* @__PURE__ */ new Error(`device ${this.record.deviceId}: the direct dial budget was spent`);
				break;
			}
			if (!this.#running || epoch !== this.#epoch) throw new CancelledError();
			let link;
			try {
				const port = this.record.ports?.[host] ?? this.record.port;
				link = await this.#dial(host, port, epoch, attempt, Math.max(1, Math.floor(Math.min(this.#connectTimeoutMs, directRemaining))));
			} catch (error) {
				if (error instanceof IdentityMismatchError) throw error;
				if (error instanceof CancelledError) throw error;
				lastError = error instanceof Error ? error : new Error(String(error));
				this.#demotedHosts.add(host);
				continue;
			}
			if (!this.#running || epoch !== this.#epoch) {
				link.close();
				throw new CancelledError();
			}
			this.#link = link;
			try {
				await this.#handshake(link, epoch);
				this.#demotedHosts.delete(host);
				return;
			} catch (error) {
				if (error instanceof CancelledError || !this.#running || epoch !== this.#epoch) throw new CancelledError();
				if (!isPerHostFailure(error)) throw error;
				this.#demotedHosts.add(host);
				this.#teardownLink();
				lastError = error instanceof Error ? error : new Error(String(error));
				continue;
			}
		}
		const relay = this.record.relay;
		if (relay !== void 0) {
			if (!this.#running || epoch !== this.#epoch) throw new CancelledError();
			if (sameRelay(this.#relayGrantRequiredFor, relay)) {
				const skipped = `relay ${clipText(relay.origin, 240)} is grant-protected and was not retried`;
				lastError = this.record.hosts.length === 0 ? new Error(skipped) : /* @__PURE__ */ new Error(`${lastError.message}; ${skipped}`);
			} else {
				let link;
				try {
					link = await this.#dialRelay(relay, epoch, attempt);
				} catch (error) {
					if (error instanceof IdentityMismatchError || error instanceof CancelledError) throw error;
					if (this.#running && epoch === this.#epoch && error instanceof RelayDialError && error.verdict.kind === "grant-required") this.#relayGrantRequiredFor = relay;
					throw new AllHostsUnreachableError(this.record.deviceId, this.record.hosts, error instanceof Error ? error : new Error(String(error)));
				}
				if (!this.#running || epoch !== this.#epoch) {
					link.close();
					throw new CancelledError();
				}
				this.#link = link;
				try {
					await this.#handshake(link, epoch);
					return;
				} catch (error) {
					if (error instanceof CancelledError || !this.#running || epoch !== this.#epoch) {
						this.#teardownLink();
						throw new CancelledError();
					}
					this.#teardownLink();
					throw error instanceof Error ? error : new Error(String(error));
				}
			}
		}
		throw new AllHostsUnreachableError(this.record.deviceId, this.record.hosts, lastError);
	}
	/**
	* The pass's dial order (issue #220): hosts this connection has NOT failed
	* yet, in record order, then the demoted ones, in record order.
	*
	* Record order is preserved INSIDE each half, so an ordinary single-address
	* record, a fresh record and an all-demoted record all dial exactly the list
	* the record carries — the demotion can only move an address that failed
	* behind addresses that did not, and can never drop one.
	*/
	#dialOrder() {
		const hosts = this.record.hosts;
		if (this.#demotedHosts.size === 0) return hosts;
		const untried = [];
		const demoted = [];
		for (const host of hosts) if (this.#demotedHosts.has(host)) demoted.push(host);
		else untried.push(host);
		return [...untried, ...demoted];
	}
	async #dial(host, port, epoch, attempt, timeoutMs = this.#connectTimeoutMs) {
		const controller = new AbortController();
		if (attempt.signal.aborted) throw new CancelledError();
		attempt.signal.addEventListener("abort", () => controller.abort(), { once: true });
		const ws = new WebSocket(directEndpointUrl({
			host,
			port,
			security: this.record.security?.[host] ?? "ws"
		}), this.#wsOptions);
		let dead = false;
		const opened = new Promise((resolve) => ws.once("open", () => resolve()));
		const failure = new Promise((_, reject) => {
			const timer = setTimeout(() => reject(/* @__PURE__ */ new Error(`connect to ${host}:${port} timed out`)), timeoutMs);
			const onAbort = () => {
				clearTimeout(timer);
				reject(new CancelledError());
			};
			controller.signal.addEventListener("abort", onAbort, { once: true });
			ws.once("open", () => {
				clearTimeout(timer);
				controller.signal.removeEventListener("abort", onAbort);
			});
			ws.once("error", (error) => {
				clearTimeout(timer);
				controller.signal.removeEventListener("abort", onAbort);
				reject(/* @__PURE__ */ new Error(`host ${host}:${port} unreachable: ${error.message}`));
			});
		});
		try {
			await Promise.race([opened, failure]);
		} catch (error) {
			ws.terminate();
			throw error;
		}
		ws.on("close", () => {
			dead = true;
			this.#onLinkLost(epoch, "socket closed");
		});
		ws.on("error", () => {
			dead = true;
			this.#onLinkLost(epoch, "socket error");
		});
		const stream = new RemoteSocketStream(toRemoteSocket(ws), silentComponentLogger$1.forComponent("device"), "outbound");
		let channel;
		try {
			channel = await this[CHANNEL_SEAM].connectSecureChannel(stream, {
				identity: this.#identity,
				logger: silentComponentLogger$1,
				protocolVersions: [...this.#protocolVersions],
				signal: controller.signal,
				remoteIdentity: this.record.desktopIdentity
			});
		} catch (error) {
			ws.terminate();
			if (controller.signal.aborted) throw new CancelledError();
			if (isPeerIdentityMismatch(error)) throw new IdentityMismatchError();
			throw error instanceof Error ? error : new Error(String(error));
		}
		if (channel.remoteIdentity !== this.record.desktopIdentity) {
			channel.close().catch(noop$1);
			ws.close();
			throw new IdentityMismatchError();
		}
		const client = new JsonRpcClient(channel, {
			maxInFlight: BUSINESS_MAX_IN_FLIGHT,
			...this.#rpcTimeoutMs === void 0 ? {} : { timeoutMs: this.#rpcTimeoutMs }
		});
		return {
			close: () => {
				ws.close();
			},
			channel,
			client,
			controller,
			epoch,
			dead: () => dead
		};
	}
	/**
	* The RELAY dial (#438): rendezvous through the desktop's relay endpoint and
	* run the SAME Noise channel and post-open checks the direct dial runs, so
	* everything above this point is transport-blind.
	*
	* A failure is reported as itself. The pool's caller sees it wrapped in
	* `AllHostsUnreachableError` (the relay is the last path), whose message keeps
	* the relay's own words — a grant-protected entry says so instead of reading
	* like a dead LAN address.
	*/
	async #dialRelay(relay, epoch, attempt) {
		const controller = new AbortController();
		if (attempt.signal.aborted) throw new CancelledError();
		attempt.signal.addEventListener("abort", () => controller.abort(), { once: true });
		const createSocket = relaySocketFactory(this.#wsOptions ?? {});
		let stream;
		try {
			stream = await connectRelayStream(relay.targetId, {
				origin: relay.origin,
				createSocket,
				log: silentComponentLogger$1.forComponent("relay"),
				signal: controller.signal,
				timeoutMs: this.#connectTimeoutMs
			});
		} catch (error) {
			if (controller.signal.aborted) throw new CancelledError();
			throw relayDialFailure(error, relay, createSocket.lastFailure());
		}
		let dead = false;
		stream.addEventListener("close", () => {
			dead = true;
			this.#onLinkLost(epoch, "relay stream closed");
		});
		let channel;
		try {
			channel = await this[CHANNEL_SEAM].connectSecureChannel(stream, {
				identity: this.#identity,
				logger: silentComponentLogger$1,
				protocolVersions: [...this.#protocolVersions],
				signal: controller.signal,
				remoteIdentity: this.record.desktopIdentity
			});
		} catch (error) {
			stream.close().catch(noop$1);
			if (controller.signal.aborted) throw new CancelledError();
			if (isPeerIdentityMismatch(error)) throw new IdentityMismatchError();
			throw error instanceof Error ? error : new Error(String(error));
		}
		if (channel.remoteIdentity !== this.record.desktopIdentity) {
			channel.close().catch(noop$1);
			stream.close().catch(noop$1);
			throw new IdentityMismatchError();
		}
		const client = new JsonRpcClient(channel, {
			maxInFlight: BUSINESS_MAX_IN_FLIGHT,
			...this.#rpcTimeoutMs === void 0 ? {} : { timeoutMs: this.#rpcTimeoutMs }
		});
		return {
			close: () => {
				stream.close().catch(noop$1);
			},
			channel,
			client,
			controller,
			epoch,
			dead: () => dead
		};
	}
	/** hello (protocol confirmation) then authenticate (token acquisition). */
	async #handshake(link, epoch) {
		const { client } = link;
		let hello;
		try {
			hello = await this.#houseCall(link, "connection.hello", { protocolVersions: [...this.#helloProtocolVersions] });
		} catch (error) {
			if (failureReason(error) === "INVALID_CONNECTION_STATE") throw new ProtocolVersionError(String(error));
			throw error instanceof Error ? error : new Error(String(error));
		}
		const unackedBytes = positive$2(hello.limits?.["unackedBytes"]);
		this.#limits = {
			heartbeatMs: positive$2(hello.heartbeatMs) ?? FALLBACK_LIMITS.heartbeatMs,
			subscriptions: positive$2(hello.limits?.["subscriptions"]) ?? FALLBACK_LIMITS.subscriptions,
			pageItems: positive$2(hello.limits?.["pageItems"]) ?? FALLBACK_LIMITS.pageItems,
			inFlightRequests: positive$2(hello.limits?.["inFlightRequests"]) ?? FALLBACK_LIMITS.inFlightRequests,
			...unackedBytes === void 0 ? {} : { unackedBytes },
			...typeof hello.agentMessageSummariesVersion === "number" ? { messageSummaries: hello.agentMessageSummariesVersion } : {},
			...typeof hello.agentUploadsVersion === "number" ? { uploads: hello.agentUploadsVersion } : {},
			...hello.agentSessionModelSelection === true ? { modelSelection: true } : {},
			...typeof hello.agentInteractionFormsVersion === "number" ? { interactionForms: hello.agentInteractionFormsVersion } : {},
			...typeof hello.agentAvatarsVersion === "number" ? { avatars: hello.agentAvatarsVersion } : {}
		};
		link.client.updateMaxInFlight(businessWindowFor(this.#limits.inFlightRequests));
		let auth;
		try {
			auth = await this.#authenticate(link);
		} catch (error) {
			const reason = failureReason(error);
			if (reason === "GRANT_REVOKED" || reason === "UNAUTHENTICATED") throw new AuthRejectedError(reason);
			throw error instanceof Error ? error : new Error(String(error));
		}
		await this.#learnEndpoints(link, hello.connectionEndpointsVersion);
		if (epoch !== this.#epoch) {
			client.dispose();
			link.channel.close().catch(noop$1);
			link.close();
			throw new CancelledError();
		}
		this.#token = auth.accessToken;
		this.#tokenExpiresAt = Date.parse(auth.expiresAt);
		this.record.accessToken = auth.accessToken;
		this.record.tokenExpiresAt = this.#tokenExpiresAt;
		this.#refreshFirstFailureAt = void 0;
		this.#pendingPings.clear();
		for (const handler of this.#notificationHandlers) {
			if (this.#attachedHandlers.has(handler)) continue;
			link.client.onNotification(handler);
			this.#attachedHandlers.add(handler);
		}
		this.#startHeartbeat(epoch);
		this.#scheduleRefresh(epoch);
		if (link.dead()) throw new Error("the link closed during the handshake");
		this.#setState("connected");
		console.info(`[cherry-remote] device ${this.record.deviceId} connected (${digestIdentity(link.channel.remoteIdentity)})`);
	}
	/**
	* Best-effort enrichment of the dial list from the peer's advertised
	* endpoints (issue #143).
	*
	* WHAT THIS BUYS: candidates the pairing never saw — a VPN or second-NIC
	* address that appeared after the QR was minted. It does NOT heal a total
	* address change (the list is captured on the old path) and can never carry
	* TLS (the desktop's snapshot is `security: 'ws'`), so a `wss` route still
	* comes from the QR or the operator.
	*
	* EVERY failure here is SILENT and non-fatal, because this is an enrichment,
	* not a verdict: a peer that does not advertise the capability (`connection`
	* through 2.1.3 has neither the hello bit nor this method), one advertising a
	* version this client cannot speak (strictly `1` — a higher number is not
	* evidence that it speaks 1, the same rule the paged-summaries bit took), a
	* refused call (the desktop throws when its gateway is not running), a wedged
	* one (bounded by {@link ENDPOINTS_LEARN_TIMEOUT_MS}), an unattributable
	* answer, or a store that cannot write. None of them is a CONNECTION failure:
	* the link comes up either way, and only the archive is left without the new
	* addresses — this instance's own record may already carry them, because the
	* merge runs before the callback (see the paragraph below).
	*
	* The MERGE happens in two places on purpose: here (this instance's record,
	* so its next reconnect dials the new address) and through the callback (the
	* assembly's archive, so a restart keeps it). They are the same pure rule
	* against two copies of the record, and each is idempotent.
	*
	* ONE `catch` covers everything after the gate, and that is the contract, not
	* laziness: a refused call, a wedged one (bounded by
	* {@link ENDPOINTS_LEARN_TIMEOUT_MS}), an answer of the wrong SHAPE (the
	* parser throws rather than defending every field twice), a throwing assembly
	* hook (an unwritable archive), or a bug in the merge must all land here —
	* none of them may fail the handshake. The observable promise is therefore
	* structural: this method cannot reject.
	*/
	async #learnEndpoints(link, capability) {
		if (capability !== 1) return;
		try {
			const snapshot = advertisedSnapshot(await this.#houseCall(link, "connection.endpoints", { domain: "agent" }, ENDPOINTS_LEARN_TIMEOUT_MS), this.record.desktopIdentity);
			if (snapshot.relay !== void 0) {
				this.#onAdvertisedRelay?.(snapshot.relay);
				mergeAdvertisedRelay(this.record, snapshot.relay);
			}
			const endpoints = snapshot.endpoints;
			if (endpoints.length === 0) return;
			const added = mergeAdvertisedEndpoints(this.record, endpoints);
			if (added > 0) console.info(`[cherry-remote] device ${this.record.deviceId} learned ${added} advertised endpoint(s)`);
			this.#onAdvertisedEndpoints?.(endpoints);
		} catch (error) {
			if (isChannelClosedError(error)) throw error;
		}
	}
	/**
	* authenticate with the stored token; a stale token (TOKEN_EXPIRED /
	* UNAUTHENTICATED) is retried exactly once without it before the pairing
	* is declared invalid.
	*/
	async #authenticate(link) {
		const stored = this.#token ?? this.record.accessToken;
		const params = (withToken) => ({
			deviceId: this.record.deviceId,
			...withToken && stored !== void 0 ? { accessToken: stored } : {}
		});
		try {
			return await this.#houseCall(link, "connection.authenticate", params(stored !== void 0));
		} catch (error) {
			const reason = failureReason(error);
			if (stored !== void 0 && (reason === "TOKEN_EXPIRED" || reason === "UNAUTHENTICATED")) return await this.#houseCall(link, "connection.authenticate", params(false));
			throw error;
		}
	}
	#startHeartbeat(epoch) {
		this.#setTimer("heartbeat", setInterval(() => this.#pingTick(epoch), this.#limits.heartbeatMs));
	}
	#pingTick(epoch) {
		if (epoch !== this.#epoch || this.#link === void 0) return;
		const windowMs = this.#limits.heartbeatMs * SILENCE_FACTOR;
		const now = Date.now();
		for (const ping of this.#pendingPings) if (now - ping.sentAt >= windowMs) {
			this.#loseLink(epoch, `ping silence exceeded ${windowMs}ms`);
			return;
		}
		const ping = {
			nonce: randomUUID(),
			sentAt: now
		};
		this.#pendingPings.add(ping);
		this.#houseCall(this.#link, "connection.ping", { nonce: ping.nonce }, windowMs).then((answer) => {
			this.#pendingPings.delete(ping);
			this.#noteServerTime(answer.serverTime, epoch);
		}, (error) => {
			if (isChannelClosedError(error)) {
				this.#pendingPings.delete(ping);
				this.#onLinkLost(epoch, "channel closed");
			}
		});
	}
	/**
	* Learn the desktop's clock offset from a pong (`serverTime` is the peer's
	* own clock) and re-arm the refresh schedule when it moved materially. The
	* schedule subtracts the offset, so a desktop whose clock runs ahead of ours
	* would otherwise have its token expire late from our point of view — the
	* App's `DesktopSession` handles the same field the same way.
	*/
	#noteServerTime(serverTime, epoch) {
		if (epoch !== this.#epoch) return;
		if (typeof serverTime !== "string") return;
		const serverMs = Date.parse(serverTime);
		if (!Number.isFinite(serverMs)) return;
		if (this.#token === void 0) return;
		const measured = serverMs - Date.now();
		if (this.#clockOffsetMeasured && Math.abs(measured - this.#clockOffsetMs) < 5e3) return;
		this.#clockOffsetMeasured = true;
		this.#clockOffsetMs = measured;
		this.#scheduleRefresh(epoch);
	}
	/** Schedules the next refresh from the ACTUAL expiresAt, in the desktop's clock. */
	#scheduleRefresh(epoch) {
		this.#clearTimer("refresh");
		if (this.#tokenExpiresAt === void 0) return;
		const delay = refreshDelayMs(this.#tokenExpiresAt, Date.now(), this.#clockOffsetMs, this.#refreshGraceMs);
		this.#setTimer("refresh", setTimeout(() => this.#runRefresh(epoch), delay));
	}
	/**
	* One refresh at a time. The scheduled timer and a reactive `TOKEN_EXPIRED`
	* can race; both go through here, and a second caller joins the first attempt
	* instead of minting a second refresh (which could invalidate the token the
	* first one just received).
	*/
	#runRefresh(epoch) {
		if (this.#refreshInFlight !== void 0) return;
		const task = this.#refresh(epoch).catch(noop$1).finally(() => {
			if (this.#refreshInFlight === task) this.#refreshInFlight = void 0;
		});
		this.#refreshInFlight = task;
	}
	/**
	* React to a request refused because the token expired: refresh NOW rather
	* than waiting for the schedule, without replaying the refused call (the App
	* does the same in `DesktopSession.respond`). Never refreshes from a refresh
	* or a handshake authenticate of its own, and never while a refresh is
	* already running or a retry is pending.
	*/
	#noteTokenExpired(error, method) {
		if (method === "connection.refresh" || method === "connection.authenticate") return;
		if (failureReason(error) !== "TOKEN_EXPIRED") return;
		if (this.#state !== "connected" || this.#token === void 0) return;
		if (this.#refreshInFlight !== void 0 || this.#timers.has("refreshRetry")) return;
		this.#clearTimer("refresh");
		this.#runRefresh(this.#epoch);
	}
	async #refresh(epoch) {
		const link = this.#link;
		if (epoch !== this.#epoch || link === void 0) return;
		try {
			const result = await this.#houseCall(link, "connection.refresh", {});
			this.#token = result.accessToken;
			this.#tokenExpiresAt = Date.parse(result.expiresAt);
			this.record.accessToken = result.accessToken;
			this.record.tokenExpiresAt = this.#tokenExpiresAt;
			this.#refreshFirstFailureAt = void 0;
			this.#scheduleRefresh(epoch);
		} catch (error) {
			if (isChannelClosedError(error)) return;
			const first = this.#refreshFirstFailureAt ??= Date.now();
			if (Date.now() - first >= this.#refreshGraceMs) {
				console.error(`[cherry-remote] device ${this.record.deviceId}: token refresh kept failing beyond the ${this.#refreshGraceMs}ms grace window; going offline — check whether the desktop removed this device`);
				this.#loseLink(epoch, "refresh grace expired");
				return;
			}
			this.#setTimer("refreshRetry", setTimeout(() => this.#runRefresh(epoch), Math.max(1, Math.floor(this.#refreshGraceMs / 4))));
		}
	}
	#onLinkLost(epoch, reason) {
		if (epoch !== this.#epoch || this.#state !== "connected") return;
		this.#loseLink(epoch, reason);
	}
	#loseLink(epoch, reason) {
		if (epoch !== this.#epoch) return;
		this.#teardownLink();
		this.#setState("offline");
		this.#cycle = defer();
		if (!this.#running) return;
		const delay = this.#backoffDelay();
		console.warn(`[cherry-remote] device ${this.record.deviceId} link lost (${reason}); reconnecting in ${delay}ms with fresh authentication`);
		this.#setTimer("backoff", setTimeout(() => this.#tryEstablish(), delay));
	}
	#teardownLink() {
		const link = this.#link;
		this.#link = void 0;
		this.#rejectUploadAcks();
		this.#clearTimer("heartbeat");
		this.#clearTimer("refresh");
		this.#clearTimer("refreshRetry");
		this.#pendingPings.clear();
		this.#refreshFirstFailureAt = void 0;
		this.#attachedHandlers.clear();
		if (link !== void 0) {
			link.client.disposeForLinkLoss();
			link.channel.close().catch(noop$1);
			try {
				link.close();
			} catch {}
			link.controller.abort();
		}
	}
	#setTimer(name, timer) {
		this.#clearTimer(name);
		this.#timers.set(name, timer);
	}
	#clearTimer(name) {
		const timer = this.#timers.get(name);
		if (timer !== void 0) {
			clearTimeout(timer);
			clearInterval(timer);
			this.#timers.delete(name);
		}
	}
	#clearAllTimers() {
		for (const name of [...this.#timers.keys()]) this.#clearTimer(name);
	}
	/**
	* Housekeeping call on the raw client: bypasses rate smoothing (ping and
	* refresh are 1/heartbeatMs-scale and must not be delayed by business
	* pacing) while sharing the rpc layer's in-flight window.
	*/
	#houseCall(link, method, params, timeoutMs) {
		const answer = link.client.request(method, params, timeoutMs === void 0 ? void 0 : { timeoutMs });
		if (method === "connection.refresh" || method === "connection.authenticate") return answer;
		return answer.catch((error) => {
			this.#noteTokenExpired(error, method);
			throw error;
		});
	}
	/**
	* The remaining time this request may still spend, or undefined when it has no
	* deadline (issue #21). Recomputed at each point that waits, so pacing and a
	* reconnect are both charged to the same budget.
	*/
	#remainingMs(opts) {
		return opts?.deadline === void 0 ? void 0 : opts.deadline - performance.now();
	}
	/** Whether the caller's deadline has already passed (false without one). */
	#deadlinePassed(opts) {
		const remaining = this.#remainingMs(opts);
		return remaining !== void 0 && remaining <= 0;
	}
	/**
	* Wait before retrying a transient content read (spec §6.4). The wait is
	* charged to the caller's deadline: with a budget it is capped to what is
	* left and the deadline is re-judged after it (`deadlineSpent` is captured
	* BEFORE the timer, so an early timer cannot launder a spent budget into
	* "ok" — the same race `clampedByDeadline` exists to avoid). A teardown
	* during the wait reports `lost`: the caller's error was the peer's refusal,
	* not ours to convert into a deadline.
	*/
	async #waitForContentReadRetry(waitMs, opts) {
		if (!this.#running || this.#state !== "connected") return "lost";
		const remaining = this.#remainingMs(opts);
		if (remaining !== void 0 && remaining <= 0) return "deadline";
		const wait = Math.min(waitMs, remaining ?? Number.POSITIVE_INFINITY);
		const deadlineSpent = remaining !== void 0 && waitMs >= remaining;
		if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
		if (!this.#running || this.#state !== "connected") return "lost";
		if (deadlineSpent || this.#deadlinePassed(opts)) return "deadline";
		return "ok";
	}
	/**
	* Business request: offline fail-fast, then rate smoothing, then the rpc window.
	*
	* A caller-supplied `deadline` ({@link JsonRpcRequestOptions}) bounds EVERY
	* wait this layer owns: the pacing admission, the reconnect wait before a
	* replay, and the replay itself — while the rpc layer bounds the request's own
	* timeout with it. That is the whole point of the option: without it, a
	* flapping link lets every read absorb another `transportRetryWaitMs`, so an
	* answer whose deadline already passed can still take minutes (issue #21).
	*
	* The pacing admission is judged BEFORE it is taken (so a spent budget never
	* spends a slot, which would otherwise make a walk over many `{ref}` parts
	* pay one queueing gap per part after the budget is gone) and AGAIN after it
	* (the admission itself can consume a whole gap). One gap of overshoot
	* remains, unavoidably: a request already queued for its slot is released by
	* the limiter, not by the deadline, so it may be refused one gap late — that
	* bound is the limiter's `#minGapMs`, and refusing it earlier would mean
	* deadline-aware pacing, which is a different piece of work.
	*/
	async #businessRequest(method, params, opts) {
		if (this.#state !== "connected") {
			console.warn(`[cherry-remote] request "${method}" rejected: device ${this.record.deviceId} is ${this.#state}`);
			throw new DeviceUnavailableError(this.record.deviceId, this.#state);
		}
		if (this.#deadlinePassed(opts)) throw new RpcDeadlineExceededError(this.record.deviceId, method);
		await this.#limiter.acquire(method);
		for (let attempt = 0;; attempt += 1) {
			const link = this.#link;
			if (this.#state !== "connected" || link === void 0) {
				console.warn(`[cherry-remote] request "${method}" rejected: device ${this.record.deviceId} is ${this.#state}`);
				throw new DeviceUnavailableError(this.record.deviceId, this.#state);
			}
			if (this.#deadlinePassed(opts)) throw new RpcDeadlineExceededError(this.record.deviceId, method);
			try {
				return await link.client.request(method, params, opts);
			} catch (error) {
				this.#noteTokenExpired(error, method);
				const contentWait = method === "agent.content.read" ? contentReadRetryWaitMs(error, attempt) : void 0;
				if (contentWait !== void 0) {
					const waited = await this.#waitForContentReadRetry(contentWait, opts);
					if (waited === "deadline") throw new RpcDeadlineExceededError(this.record.deviceId, method);
					if (waited === "lost") throw error;
					await this.#limiter.acquire(method);
					continue;
				}
				const refusal = rateLimitRefusal(error);
				if (method === "agent.content.read" && refusal !== void 0) throw error;
				if (refusal !== void 0) return await this.#replayAfterRateLimit(refusal, method, params, opts);
				if (!this.#isTransportLoss(error)) throw error;
				const lost = new TransportLostError(this.record.deviceId, "connected", method, { cause: error });
				if (!RETRYABLE_READ_METHODS.has(method) || !this.#running) throw lost;
				const remaining = this.#remainingMs(opts);
				if (remaining !== void 0 && remaining <= 0) throw new RpcDeadlineExceededError(this.record.deviceId, method);
				const { waitMs, deadlineCapped } = reconnectWait(remaining, this.#transportRetryWaitMs);
				console.warn(`[cherry-remote] request "${method}" lost its link in flight (device ${this.record.deviceId}); waiting up to ${Math.round(waitMs)}ms for a reconnect to replay it`);
				const waited = await this.#awaitReconnect(waitMs, link.client);
				if (waited.kind === "abandoned") throw lost;
				if (waited.kind === "expired") {
					if (deadlineCapped) throw new RpcDeadlineExceededError(this.record.deviceId, method);
					throw lost;
				}
				const reconnected = waited;
				if (reconnected.epoch !== this.#epoch) throw lost;
				await this.#limiter.acquire(method);
				if (!this.#running || this.#state !== "connected") throw lost;
				if (this.#deadlinePassed(opts)) throw new RpcDeadlineExceededError(this.record.deviceId, method);
				try {
					return await reconnected.client.request(method, params, opts);
				} catch (error) {
					if (this.#isTransportLoss(error) || DISPOSED_RE.test(String(error?.message ?? ""))) throw lost;
					throw error;
				}
			}
		}
	}
	/**
	* ONE bounded replay for a READ the peer refused because the socket is over
	* its rate window.
	*
	* 2.1.7 answers that request with a structured `RATE_LIMITED` failure and a
	* `retryAfterMs` instead of closing the session (see `rateLimitRefusal`), so
	* the caller no longer learns it was throttled by losing its connection:
	* without this, a transient refusal became a failed tool call whose part text
	* the projection would even degrade.
	*
	* The shape mirrors the transport-loss replay, for the same reasons:
	*
	*  - only a READ is replayed (a command's refusal is a verdict on that
	*    arrival, and commands are never replayed — receipts recover them);
	*  - the wait is charged to the caller's deadline and never extends it, so a
	*    wait answer's budget turns a refusal near its bound into a `'deadline'`
	*    stop instead of an overrun;
	*  - the replay takes a FRESH pacing admission: it is a new arrival at the
	*    peer, and skipping the admission would replay into the same full window.
	*
	* A SECOND refusal is a real failure and propagates as itself (the fresh
	* `retryAfterMs` is the more useful one); a link lost under the replay is
	* reported as the classified `TransportLostError`, never as bare text.
	*/
	async #replayAfterRateLimit(refusal, method, params, opts) {
		if (!RETRYABLE_READ_METHODS.has(method) || !this.#running) throw refusal;
		const remaining = this.#remainingMs(opts);
		if (remaining !== void 0 && remaining <= 0) throw new RpcDeadlineExceededError(this.record.deviceId, method);
		const requested = rateLimitWaitMs(refusal);
		const waitMs = Math.min(requested, remaining ?? Number.POSITIVE_INFINITY);
		const deadlineSpent = remaining !== void 0 && requested >= remaining;
		if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
		if (!this.#running || this.#state !== "connected") throw refusal;
		if (deadlineSpent || this.#deadlinePassed(opts)) throw new RpcDeadlineExceededError(this.record.deviceId, method);
		await this.#limiter.acquire(method);
		const link = this.#link;
		if (!this.#running || this.#state !== "connected" || link === void 0) throw refusal;
		if (this.#deadlinePassed(opts)) throw new RpcDeadlineExceededError(this.record.deviceId, method);
		try {
			return await link.client.request(method, params, opts);
		} catch (error) {
			if (this.#isTransportLoss(error)) throw new TransportLostError(this.record.deviceId, "connected", method, { cause: error });
			throw error;
		}
	}
	/** Whether a rejection is the dead channel, as opposed to a peer's own answer. */
	#isTransportLoss(error) {
		return error instanceof Error && !(error instanceof JsonRpcRequestError) && isChannelClosedError(error);
	}
	/**
	* Waits up to `waitMs` for the next AUTHENTICATED link, and says WHY the wait
	* ended ({@link ReplayWait}) instead of resolving `undefined` for all three
	* outcomes — the caller has to tell "my deadline ran out" from "the peer never
	* came back" and from "the lifecycle moved on", and only a reported cause can
	* be trusted (a clock comparison after the fact races an early timer).
	*
	* `connected` is the right condition rather than "a link exists": `#establish`
	* commits `#link` before its hello/authenticate pair completes, and a replay
	* into that window would ride an unauthenticated client.
	*/
	#awaitReconnect(waitMs, deadClient) {
		if (!this.#running) return Promise.resolve({ kind: "abandoned" });
		const established = () => {
			const link = this.#link;
			if (this.#state !== "connected" || link === void 0) return void 0;
			if (link.client === deadClient) return void 0;
			return {
				kind: "connected",
				client: link.client,
				epoch: link.epoch
			};
		};
		const ready = established();
		if (ready !== void 0) return Promise.resolve(ready);
		return new Promise((resolve) => {
			const finish = (outcome) => {
				clearTimeout(timer);
				this.#stateListeners.delete(listener);
				this.#replayWaiters.delete(finish);
				resolve(outcome);
			};
			const listener = (state) => {
				if (!this.#running || state === "disabled" || state === "identity-mismatch") {
					finish({ kind: "abandoned" });
					return;
				}
				if (state !== "connected") return;
				const link = this.#link;
				if (link === void 0 || link.client === deadClient) return;
				finish({
					kind: "connected",
					client: link.client,
					epoch: link.epoch
				});
			};
			const timer = setTimeout(() => finish({ kind: "expired" }), waitMs);
			this.#replayWaiters.add(finish);
			this.#stateListeners.add(listener);
		});
	}
	#setState(next) {
		if (this.#state === next) return;
		this.#state = next;
		console.info(`[cherry-remote] device ${this.record.deviceId} state: ${next}`);
		for (const cb of [...this.#stateListeners]) try {
			cb(next);
		} catch (error) {
			console.warn(`[cherry-remote] state listener threw for ${this.record.deviceId}`, error);
		}
		for (const cb of [...this.#settleWaiters]) try {
			cb(next);
		} catch (error) {
			console.warn(`[cherry-remote] settle waiter threw for ${this.record.deviceId}`, error);
		}
	}
};
//#endregion
//#region src/pairing.ts
/** The structured §6 pairing failure currency. */
var PairingError = class extends Error {
	kind;
	constructor(kind, message) {
		super(message);
		this.name = "PairingError";
		this.kind = kind;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
/** Overall payload ceiling: a QR code never approaches this. */
const MAX_PAYLOAD_BYTES = 10240;
/**
* Bounds the unknown-key WARNING (issue #155). The keys in that warning are
* payload-CONTROLLED NAMES, and `MAX_PAYLOAD_BYTES` is no bound at all on the
* line: a 10 KiB payload carrying 32 unknown keys of ~256 characters used to
* join into ~8.2 KB of attacker-chosen text (the measured fixture is 8,192
* characters of keys and an 8,312-character line) on the operator's log.
*
* `UNKNOWN_FIELDS_MAX` is the joined list's budget — the same 240-character
* working budget as `LOG_TEXT_MAX`, so "one bounded peer detail" means one
* number for one detail-sized face (pairing's `FAILURE_SEGMENT_MAX` is the
* same NUMBER bounding a different quantity: a whole `<label>: <detail>`).
* `UNKNOWN_FIELD_MAX` clips ONE
* key: 64 characters is longer than any field name the protocol defines, so a
* clipped key is always a malformed or hostile payload, never a real typo the
* operator needs whole. A list that stops early names the count (`(+K more)`);
* entries are never dropped silently.
*/
const UNKNOWN_FIELDS_MAX = 240;
const UNKNOWN_FIELD_MAX = 64;
/** The claim's deviceName cap; a hostname may reach 253, so it is truncated. */
const DEVICE_NAME_MAX = 64;
/** Bounds a single candidate host string (IPv6 literals are ~45). */
const HOST_MAX$1 = 256;
/** Matches the protocol's unicodeText: no lone UTF-16 surrogates. */
const LONE_SURROGATE_RE$1 = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/**
* The keys each QR ARM consumes (selected by `v`). A payload field outside
* the MATCHED arm's set is ignored with a warning — the desktop names hosts
* the design does not use. One union set would silently swallow a v2 payload
* carrying a spurious `endpoints` (or v3 carrying `ips`/`port`); the arm
* split keeps the pre-schema warning behavior.
*/
const V2_KEYS = /* @__PURE__ */ new Set([
	"v",
	"t",
	"name",
	"ips",
	"port",
	"invitationId",
	"invitationSecret",
	"desktopIdentity",
	"protocolVersions"
]);
const V3_KEYS = /* @__PURE__ */ new Set([
	"v",
	"t",
	"name",
	"endpoints",
	"invitationId",
	"invitationSecret",
	"desktopIdentity",
	"protocolVersions"
]);
const V4_KEYS = /* @__PURE__ */ new Set([...V3_KEYS, "relay"]);
/**
* A payload-validation failure. It IS a {@link PairingError} so callers see one
* error currency, and it is raised before any socket is opened.
*/
var PayloadError = class extends PairingError {
	constructor(message) {
		super("invalid-payload", `invalid pairing payload: ${message}`);
	}
};
function invalid(message) {
	throw new PayloadError(message);
}
/** Protocol `unicodeText`: a string carrying no lone UTF-16 surrogate. */
function isUnicodeText(value) {
	return !LONE_SURROGATE_RE$1.test(value);
}
/** Rejections quote issue PATHS (deduplicated, sorted). The "never inputs"
* promise is the CALL SITE's property — only `issue.path` is read here; an
* editor reaching for `issue.message` or `String(error)` must re-check what
* zod embeds there before keeping that promise. */
function schemaIssuePaths(error) {
	return [...new Set(error.issues.map((issue) => issue.path.join(".") || "payload"))].sort().join(", ");
}
/**
* Normalizes one candidate host (ruling 2). The QR may carry IPv6 literals in
* bracketed form; the archive stores bare hosts and the connection layer adds
* brackets back when it builds the URL.
*
* WHATWG URL bracketing strips exactly the surrounding pair, so it is used
* only when the entry really is a bracketed literal — it would MISREAD a
* domain such as `[login.example.com]` as an IPv6 literal. A bracketed
* non-literal is therefore rejected rather than silently rewritten.
*/
function normalizeHost$1(raw) {
	if (raw.length > HOST_MAX$1) invalid(`payload host entry exceeds ${HOST_MAX$1} characters`);
	if (!(raw.startsWith("[") && raw.endsWith("]"))) return raw;
	const inner = raw.slice(1, -1);
	try {
		new URL(`http://${raw}/`);
	} catch {
		invalid(`payload host entry "${raw}" is not a valid IPv6 literal`);
	}
	return inner;
}
/**
* Parses and validates the pairing payload against the published
* `pairingQrSchema` (v2, v3 or v4). Unknown fields are ignored (with a warning);
* every field judgement is the schema's, capped by the local size rule.
*/
function parsePayload(payload) {
	if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) invalid(`payload exceeds the ${MAX_PAYLOAD_BYTES}-byte limit`);
	let parsed;
	try {
		parsed = JSON.parse(payload);
	} catch {
		invalid("payload is not valid JSON");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) invalid("payload must be a JSON object");
	const raw = parsed;
	const ips = raw["ips"];
	const input = Array.isArray(ips) ? {
		...raw,
		ips: ips.map((entry) => typeof entry === "string" ? normalizeHost$1(entry) : entry)
	} : raw;
	const result = pairingQrSchema.safeParse(input);
	if (!result.success) invalid(`payload rejected by the pairing QR schema (v2, v3 or v4): ${schemaIssuePaths(result.error)}`);
	const qr = result.data;
	const armKeys = qr.v === 2 ? V2_KEYS : qr.v === 3 ? V3_KEYS : V4_KEYS;
	const ignored = Object.keys(raw).filter((key) => !armKeys.has(key));
	if (ignored.length > 0) console.warn(`[cherry-remote] pairing payload ignored unknown field(s): ${boundedJoin(ignored, {
		max: UNKNOWN_FIELDS_MAX,
		itemMax: UNKNOWN_FIELD_MAX
	})}`);
	const candidates = qr.v === 2 ? qr.ips.map((host) => ({
		host,
		port: qr.port,
		security: "ws"
	})) : qr.endpoints.map((endpoint) => ({
		host: endpoint.host,
		port: endpoint.port,
		security: endpoint.security
	}));
	const seenHosts = /* @__PURE__ */ new Set();
	for (const candidate of candidates) {
		if (!Number.isInteger(candidate.port) || candidate.port < 1 || candidate.port > 65535) invalid(`payload endpoint "${candidate.host}": port must be an integer in 1..65535`);
		if (seenHosts.has(candidate.host)) invalid(`payload endpoints must not repeat host "${candidate.host}"`);
		seenHosts.add(candidate.host);
	}
	for (const field of [
		"invitationId",
		"invitationSecret",
		"desktopIdentity"
	]) if (!isUnicodeText(qr[field])) invalid(`payload field "${field}" is not valid unicode text`);
	try {
		peerIdFromString(qr.desktopIdentity);
	} catch {
		invalid("payload field \"desktopIdentity\" is not a peer id");
	}
	return {
		candidates,
		relay: qr.v === 4 ? qr.relay ?? void 0 : void 0,
		invitationId: qr.invitationId,
		invitationSecret: qr.invitationSecret,
		desktopIdentity: qr.desktopIdentity,
		protocolVersions: qr.protocolVersions
	};
}
const DEFAULT_SUPPORTED_PROTOCOL_VERSIONS = [1];
const DEFAULT_CONNECT_TIMEOUT_MS = 1e4;
/**
* ONE aggregate budget for the candidate DIAL walk (issue #141). A v3 QR admits
* up to 32 endpoints, so 32 serial `connectTimeoutMs` dials could spend 320 s
* on an invitation that lives 120 s. It bounds the SUM, never one attempt.
*/
const DEFAULT_DIAL_BUDGET_MS = 3e4;
const DEFAULT_POLL_INTERVAL_MS = 1e3;
/** The protocol invitationMs: 120s of invitation, and our poll race guard. */
const DEFAULT_POLL_TIMEOUT_MS = 12e4;
const VERIFICATION_CODE_RE = /^[0-9]{6}$/;
/** Bounds the close frame's reason text quoted into a candidate failure. */
const CLOSE_REASON_MAX = 200;
/**
* Bounds ONE candidate failure segment of the joined `unreachable` verdict
* (issue #148). Unbounded, a v3 QR's 32 endpoints × a 253-char host — repeated
* again inside the dial error — reached ~17-18 KB in one tool result that
* `cherry_pair` passes through whole. The bound is per SEGMENT, never a
* "first N + and M more" cut: issue #141's contract is that every candidate,
* attempted or not, is NAMED.
*
* `FAILURE_LABEL_MAX` clips an over-long `host:port` in the HOST and keeps the
* PORT (`<host prefix>…:<port>`) — a prefix without its port names no address.
* `FAILURE_SEGMENT_MAX` bounds the whole `<label>: <detail>`: the detail is
* clipped to the room the label leaves, and the `… (+N chars)` marker's own
* length is charged to the bound. 32 candidates then join to at most
* 32 × 240 + 31 × 2 = 7,742 characters.
*/
const FAILURE_LABEL_MAX = 128;
const FAILURE_SEGMENT_MAX = 240;
/**
* Bounds the progress line's HOST TEXT (issue #152). `report()` runs once per
* stage transition and used to join every candidate host: a v3 QR admits 32
* endpoints and a host name may be 253 characters, so one stage wrote ~8 KB.
*
* The FIRST host is always shown — a line with no host at all would lose the
* run's identity — then further hosts are appended while the host NAMES fit
* this budget; a truncated list carries an explicit `(+K more)` marker that
* rides ON TOP of the budget (the marker is a COUNT, not a host name).
*
* Invariant: the host names consume ≤ `STAGE_HOSTS_CHARS`, with ONE exception
* — a FIRST host that alone exceeds it, still shown because the identity rule
* outranks the bound. A LATER over-long host can never enter the bounded
* section (`used` already holds the first host, so it fails the fit test) and
* is omitted into the marker.
*/
const STAGE_HOSTS_CHARS = 160;
const noop = () => {};
/** A callable silent libp2p logger (same shape as the connection layer's). */
function makeSilentLogger() {
	const log = (() => {});
	log.error = noop;
	log.trace = noop;
	log.enabled = false;
	log.newScope = () => log;
	return log;
}
const silentComponentLogger = { forComponent: () => makeSilentLogger() };
function sleep$1(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
* Tags a PRE-OPEN `ws` error as a candidate-dial failure (issue #142). The
* `websocket:` prefix is the KIND: the operator's fix is this address or its
* TLS, not the network — the contrast with `timeout:` is the whole point of the
* prefix, and it is what the joined `unreachable` verdict shows. The `ws` error
* carries the discriminator a bare message drops — an OS `code`
* (`ECONNREFUSED`, `ENOTFOUND`, a TLS code) or a numeric ws code — so it is
* appended, and only when it is actually a string or a number (never
* `undefined`/`null`).
*/
function webSocketFailure(error) {
	const code = error.code;
	const suffix = typeof code === "string" || typeof code === "number" ? ` (code ${code})` : "";
	return /* @__PURE__ */ new Error(`websocket: ${error.message}${suffix}`);
}
/**
* Tags a POST-OPEN channel failure as a candidate-dial failure (issue #147).
* `channel:` is the THIRD kind, deliberately not `websocket:`: the upgrade
* completed, so the address works and only the channel's establishment failed
* (Noise handshake, remote identity proof, protocol offer). Blaming the
* address would send the operator to inspect something that demonstrably
* answered. No code suffix is appended: a Noise-stage error can carry its own
* string code (`ERR_INVALID_CRYPTO_EXCHANGE`), but that is an internal label
* rather than the ws/OS discriminator the other kinds keep, so it is
* deliberately dropped.
*/
function channelFailure(error) {
	return /* @__PURE__ */ new Error(`channel: ${error.message}`);
}
/**
* The ONE text form of a candidate failure (issue #148). All three
* `failures.push` sites render through it, so the segment bound cannot hold on
* one arm (budget-exhausted, dial failure, claim fall-through) and fail on
* another. A short label and a short detail are returned BYTE FOR BYTE; the
* enforcement is never a rewrite of ordinary text.
*
* The detail goes through the SHARED {@link clipText} (issue #155), the same
* `… (+N chars)` form every other peer-controlled log detail uses; the clip
* point is no longer private to pairing.
*/
function failureSegment(label, detail) {
	const boundedLabel = clipFailureLabel(label);
	const room = FAILURE_SEGMENT_MAX - boundedLabel.length - 2;
	if (room <= 0) return boundedLabel.slice(0, FAILURE_SEGMENT_MAX);
	return `${boundedLabel}: ${clipText(detail, room)}`;
}
/**
* Clips a `host:port` label in the HOST, keeping the port (see
* {@link FAILURE_LABEL_MAX}).
*
* Identification here is PREFIX + PORT, not uniqueness: two schema-distinct
* 253-char hosts that agree on their first ~121 characters AND on the port clip
* to identical labels (ports may repeat — only hosts are deduped). Each still
* contributes its own segment, so #141's per-candidate count is intact.
*/
function clipFailureLabel(label) {
	if (label.length <= FAILURE_LABEL_MAX) return label;
	const colon = label.lastIndexOf(":");
	if (colon < 0) return `${label.slice(0, 127)}…`;
	const suffix = `…${label.slice(colon)}`;
	const hostRoom = FAILURE_LABEL_MAX - suffix.length;
	return hostRoom > 0 ? `${label.slice(0, hostRoom)}${suffix}` : suffix.slice(0, FAILURE_LABEL_MAX);
}
/** Dials one candidate address and completes the Noise handshake.
*
* The URL is the published `directEndpointUrl` — it brackets IPv6 literals,
* appends the fixed `/v1/remote/connect` path, and selects `ws:` or `wss:`
* from the candidate's own `security` (v3 TLS-proxy endpoints dial TLS).
*
* Both halves start concurrently (`Promise.all`): the peer's accept half is
* already running on its side, so a sequential dial would deadlock the
* prelude.
*
* `remoteIdentity` is REQUIRED by `connectSecureChannel` — it is what selects
* the outbound dialer half (without it the handshake waits for an inbound peer
* that will never come). It also makes the pairing's trust decision real
* rather than assumed: the payload's `desktopIdentity` is the peer the Noise
* XX handshake must prove, so a swapped-in impostor fails the handshake
* instead of being pinned as the desktop.
*
* A failure carries one of THREE kinds into the joined `unreachable` verdict,
* because each names the operator's next check: `timeout:` (the per-attempt
* timer won its race — check the network), `websocket:` (the socket failed
* BEFORE the upgrade — check this address or its TLS), and `channel:` (the
* socket came up and the channel failed AFTER it — check the peer's identity
* or the protocol offer). A stalled handshake stays `timeout:`: the dial
* promise's own timer settles first, so the abort it triggers cannot win.
*/
async function dial(candidate, identity, desktopIdentity, protocolVersions, timeoutMs, wsOptions) {
	const { host, port } = candidate;
	const ws = new WebSocket(directEndpointUrl(candidate), wsOptions);
	const controller = new AbortController();
	let timer;
	const timedOut = new Promise((_, reject) => {
		timer = setTimeout(() => reject(/* @__PURE__ */ new Error(`timeout: connect to ${host}:${port} timed out`)), timeoutMs);
	});
	try {
		const connecting = (async () => {
			await new Promise((resolve, reject) => {
				const settle = (outcome) => {
					ws.off("open", onOpen);
					ws.off("error", onError);
					ws.off("close", onClose);
					outcome();
				};
				const onOpen = () => settle(resolve);
				const onError = (error) => settle(() => reject(webSocketFailure(error)));
				const onClose = (code, reason) => {
					const text = reason.toString("utf8").slice(0, CLOSE_REASON_MAX);
					settle(() => reject(/* @__PURE__ */ new Error(`websocket: closed before open (code ${code})${text === "" ? "" : ` ${text}`}`)));
				};
				ws.once("open", onOpen);
				ws.once("error", onError);
				ws.on("close", onClose);
			});
			try {
				const stream = new RemoteSocketStream(toRemoteSocket(ws), silentComponentLogger.forComponent("pairing"), "outbound");
				return await connectSecureChannel(stream, {
					identity,
					logger: silentComponentLogger,
					protocolVersions: [...protocolVersions],
					signal: controller.signal,
					remoteIdentity: desktopIdentity
				});
			} catch (error) {
				throw channelFailure(error instanceof Error ? error : new Error(String(error)));
			}
		})();
		const channel = await Promise.race([connecting, timedOut.finally(() => controller.abort(/* @__PURE__ */ new Error("pairing connect timed out")))]);
		return {
			client: new JsonRpcClient(channel),
			channel,
			controller,
			close: () => {
				ws.close();
			}
		};
	} catch (error) {
		controller.abort(error instanceof Error ? error : new Error(String(error)));
		ws.terminate();
		throw error instanceof Error ? error : new Error(String(error));
	} finally {
		clearTimeout(timer);
	}
}
/**
* One RELAY dial (issue #438): rendezvous through the desktop's relay endpoint,
* then run the SAME Noise channel the direct path runs, so everything above
* (claim, poll, persist) is transport-blind.
*
* The failure vocabulary is this side's, not the relay client's:
* - the upgrade was REFUSED (401/403, or the client's own grant error) ⇒
*   `relay-grant-required`. A grant-protected entry is exactly the official
*   relay, and we have no Cherry Cloud credential to send it, so retrying is
*   pointless and the remedy is "self-host a relay, or pair from the official
*   app".
* - anything else (DNS, TLS, a dead listener, a rendezvous timeout) ⇒
*   `relay-unreachable`, naming the origin so the operator can check it.
*
* The 401 is read off the SOCKET the factory built, because the relay client
* only maps a refused upgrade to its grant error when it had a grant to send —
* and we never send one.
*/
async function dialRelay(relay, identity, desktopIdentity, protocolVersions, timeoutMs, wsOptions) {
	const createSocket = relaySocketFactory(wsOptions ?? {});
	const controller = new AbortController();
	let timer;
	const timedOut = new Promise((_, reject) => {
		timer = setTimeout(() => reject(/* @__PURE__ */ new Error(`timeout: relay ${clipText(relay.origin, 240)} timed out`)), timeoutMs);
	});
	try {
		const connecting = (async () => {
			const stream = await connectRelayStream(relay.targetId, {
				origin: relay.origin,
				createSocket,
				log: silentComponentLogger.forComponent("relay"),
				signal: controller.signal,
				timeoutMs
			});
			try {
				return await connectSecureChannel(stream, {
					identity,
					logger: silentComponentLogger,
					protocolVersions: [...protocolVersions],
					signal: controller.signal,
					remoteIdentity: desktopIdentity
				});
			} catch (error) {
				stream.close().catch(noop);
				throw channelFailure(error instanceof Error ? error : new Error(String(error)));
			}
		})();
		const channel = await Promise.race([connecting, timedOut.finally(() => controller.abort(/* @__PURE__ */ new Error("pairing relay connect timed out")))]);
		return {
			client: new JsonRpcClient(channel),
			channel,
			controller,
			close: () => {
				channel.close().catch(noop);
			}
		};
	} catch (error) {
		controller.abort(error instanceof Error ? error : new Error(String(error)));
		throw relayFailure(error, relay, createSocket.lastFailure());
	} finally {
		clearTimeout(timer);
	}
}
/**
* The relay dial's verdict. A refused UPGRADE is the grant arm: the relay
* answered, and its answer was "not without a credential". Everything else is
* reachability. A channel failure AFTER `ready` keeps its `channel:` label —
* the relay worked and the peer's identity/offer is what failed, which the
* claim walk reports like any other candidate.
*
* The 401/403 is read off the SOCKET's own last error, never off the client's
* message: `connectRelayStream` answers a refused upgrade with its generic
* "Relay connection ended before ready", and its `RelayAccessGrantError` is
* raised only when it was GIVEN a grant — which this plugin never is. The
* adapter records the transport's wording (`relaySocketFactory.lastFailure`)
* precisely because it is the one place the status line survives.
*/
function relayFailure(error, relay, socketFailure) {
	const message = error instanceof Error ? error.message : String(error);
	if (message.startsWith("channel:")) return error instanceof Error ? error : new Error(message);
	const verdict = relayVerdict(error, relay, socketFailure);
	return new PairingError(verdict.kind === "grant-required" ? "relay-grant-required" : "relay-unreachable", verdict.message);
}
/** Destroys a temporary channel: client, Noise channel, socket, abort signal. */
function destroy(temp) {
	temp.client.dispose();
	temp.channel.close().catch(noop);
	try {
		temp.close();
	} catch {}
	temp.controller.abort();
}
/**
* Renders the progress line's host list under {@link STAGE_HOSTS_CHARS} (the
* invariant lives on that constant). A truncated list names the first host,
* then says how many candidates it is NOT naming — the count is explicit so a
* reader can tell a short host list from a bounded one.
*/
function stageHosts(hosts) {
	const [first, ...rest] = hosts;
	if (first === void 0) return "";
	let text = first;
	let used = first.length;
	let shown = 1;
	for (const host of rest) {
		if (used + host.length + 2 > STAGE_HOSTS_CHARS) break;
		text += `, ${host}`;
		used += host.length + 2;
		shown += 1;
	}
	const omitted = hosts.length - shown;
	return omitted > 0 ? `${text} (+${omitted} more)` : text;
}
/**
* Pairs this DSH profile with a Cherry Studio desktop from its pairing payload,
* returning the PERSISTED record (ruling 6).
*
* Flow (spec §3.3): validate → try each candidate address on a fresh temporary
* channel → `pairing.claim` → surface the 6-digit code → poll `pairing.get`
* until the peer's terminal state → persist → destroy the channel.
*
* Claims are scoped to the claiming peer, so the whole lifecycle stays on ONE
* channel: a retry against a second candidate would be rejected as an
* already-claimed invitation, and it must not discard the code the user is
* already comparing on the desktop.
*
* Every failure throws {@link PairingError}: `invalid-payload` (payload),
* `rejected` / `expired` (the peer's terminal state), or `unreachable` (no
* candidate address produced a usable channel).
*/
async function pairWithPayload(opts) {
	const payload = parsePayload(opts.payload);
	const onStatus = opts.onStatus ?? noop;
	const report = (stage) => {
		const where = payload.candidates.length > 0 ? stageHosts(payload.candidates.map((candidate) => candidate.host)) : `relay ${clipText(payload.relay?.origin ?? "", STAGE_HOSTS_CHARS)}`;
		console.info(`[cherry-remote] pairing stage ${stage} (hosts: ${where})`);
		onStatus(stage);
	};
	report("validate");
	const supported = opts.supportedProtocolVersions ?? DEFAULT_SUPPORTED_PROTOCOL_VERSIONS;
	const offered = payload.protocolVersions.filter((version) => supported.includes(version));
	const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	const dialBudgetMs = typeof opts.dialBudgetMs === "number" && Number.isFinite(opts.dialBudgetMs) ? opts.dialBudgetMs : DEFAULT_DIAL_BUDGET_MS;
	const dialDeadline = performance.now() + dialBudgetMs;
	const directDeadline = dialDeadline - relayReserveMs(payload.relay !== void 0, dialBudgetMs, connectTimeoutMs);
	report("connect");
	const failures = [];
	const targets = [...payload.candidates.map((candidate) => ({
		kind: "direct",
		port: candidate.port,
		label: `${candidate.host}:${candidate.port}`,
		dial: (timeoutMs) => dial(candidate, opts.identity, payload.desktopIdentity, offered, timeoutMs, opts.wsOptions)
	})), ...payload.relay ? [{
		kind: "relay",
		label: `relay:${payload.relay.origin}`,
		dial: (timeoutMs) => dialRelay(payload.relay, opts.identity, payload.desktopIdentity, offered, timeoutMs, opts.wsOptions)
	}] : []];
	let approved;
	for (const target of targets) {
		const { label } = target;
		const remaining = (target.kind === "relay" ? dialDeadline : directDeadline) - performance.now();
		if (remaining <= 0) {
			failures.push(failureSegment(label, `not attempted (the ${dialBudgetMs} ms dial budget was exhausted before this candidate)`));
			continue;
		}
		let temp;
		try {
			temp = await target.dial(Math.max(1, Math.floor(Math.min(connectTimeoutMs, remaining))));
		} catch (error) {
			if (target.kind === "relay" && error instanceof PairingError) throw error;
			failures.push(failureSegment(label, error instanceof Error ? error.message : String(error)));
			continue;
		}
		try {
			approved = await claimAndAwait(temp.client, payload, offered, opts, report, target);
			destroy(temp);
			break;
		} catch (error) {
			destroy(temp);
			if (error instanceof PairingError) throw error;
			failures.push(failureSegment(label, error instanceof Error ? error.message : String(error)));
		}
	}
	if (approved === void 0) throw new PairingError("unreachable", `no connection path could complete pairing (${failures.join("; ")})`);
	opts.store.upsert(approved);
	return approved;
}
/**
* The RPC half of one candidate: confirm the protocol, claim, present the code,
* poll to the terminal state. The approved branch is the ONLY source of
* deviceId, grants and token (ruling 3) — the claim receipt carries the code
* and nothing else.
*/
async function claimAndAwait(client, payload, protocolVersions, opts, onStatus, target) {
	const deviceName = (opts.name ?? hostname()).slice(0, DEVICE_NAME_MAX);
	try {
		await client.request("connection.hello", { protocolVersions: [...protocolVersions] });
	} catch (error) {
		throw asPairingError(error, "hello");
	}
	let claim;
	try {
		claim = await client.request("pairing.claim", {
			invitationId: payload.invitationId,
			invitationSecret: payload.invitationSecret,
			deviceName,
			platform: "desktop",
			capabilities: ["agent"]
		});
	} catch (error) {
		throw asPairingError(error, "claim");
	}
	if (typeof claim?.claimId !== "string" || !VERIFICATION_CODE_RE.test(claim.verificationCode ?? "")) throw new PairingError("unreachable", "peer returned a malformed pairing claim receipt");
	onStatus("claim");
	opts.onVerificationCode(claim.verificationCode);
	onStatus("waiting");
	const deadline = Date.now() + (opts.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS);
	const interval = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	for (;;) {
		let result;
		try {
			result = await client.request("pairing.get", { claimId: claim.claimId });
		} catch (error) {
			throw asPairingError(error, "poll");
		}
		if (result.status === "rejected") throw new PairingError("rejected", "the desktop rejected this pairing request — verify that the 6-digit code shown on the desktop side matches the code this harness displayed, then generate a fresh pairing payload and try again");
		if (result.status === "expired") throw new PairingError("expired", "the pairing invitation has expired — regenerate the pairing code in Cherry Studio (the remote-access QR/payload) and retry");
		if (result.status === "approved") return recordFrom(payload, result, deviceName, target);
		if (Date.now() >= deadline) throw new PairingError("expired", "the pairing invitation expired while waiting for approval — regenerate the pairing code in Cherry Studio and retry");
		await sleep$1(interval);
	}
}
/**
* Builds the archived record from the approved branch (spec §3.2 field set).
*
* `displayName` is the name the claim actually carried — the record must not
* disagree with what the desktop shows for this device, and re-deriving it
* here would lose the 64-char truncation.
*
* The address projection: every candidate host is kept (the v2 record always
* did, and reconnect re-walks them), and `port` is the one the pairing actually
* completed on — the WINNER's port, and the record-level fallback. A mixed-port
* v3 payload is now persisted FAITHFULLY, per host, through `ports` (issue
* #135): the 2.1.8 generation side emits one endpoint per custom-address
* invitation (`ApiGatewayService.getRemoteEndpoint`:
* `advertisedEndpoint ? [advertisedEndpoint] : …`), but a QR that does carry a
* mixed list must still reconnect each host on its own port. `security` IS
* persisted (issue #126), one entry per host, taken from the very candidates the
* walk dialed — so a schemaVersion-4 record remembers the scheme the pairing
* actually used, and the steady-state dial (src/connection.ts) rebuilds the
* same URL instead of a plain `ws://`. Before that, #124 paired a TLS endpoint
* and made it unreachable on every reconnect.
*/
function recordFrom(payload, approved, deviceName, winner) {
	const grants = (approved.authorization?.grants ?? []).map((grant) => grant.domain).filter((domain) => domain === "agent");
	if (grants.length === 0) throw new PairingError("rejected", "the desktop approved no agent capability for this device");
	const tokenExpiresAt = Date.parse(approved.expiresAt);
	if (!Number.isFinite(tokenExpiresAt)) throw new PairingError("rejected", `the desktop approved the pairing with an unreadable token expiry (${JSON.stringify(approved.expiresAt)}); re-pair the device`);
	const port = winner?.port ?? payload.candidates[0]?.port ?? 0;
	return {
		schemaVersion: 4,
		...payload.relay ? { relay: payload.relay } : {},
		deviceId: approved.deviceId,
		displayName: deviceName,
		hosts: payload.candidates.map((candidate) => candidate.host),
		port,
		security: Object.fromEntries(payload.candidates.map((candidate) => [candidate.host, candidate.security])),
		ports: Object.fromEntries(payload.candidates.map((candidate) => [candidate.host, candidate.port])),
		desktopIdentity: payload.desktopIdentity,
		grants,
		accessToken: approved.accessToken,
		tokenExpiresAt,
		enabled: true
	};
}
/**
* Maps a transport-level failure to the pairing error currency. A peer that
* answers a structured failure is reachable but unwilling: anything the claim
* or the poll can legitimately report (a stale invitation, a revoked claim)
* reads as `rejected`, while a dead channel means this address is unusable.
*/
function asPairingError(error, stage) {
	if (error instanceof PairingError) return error;
	const reason = failureReason(error);
	if (reason !== void 0) return new PairingError("rejected", `the desktop refused the pairing ${stage} (${reason})`);
	return new PairingError("unreachable", failureSegment(`pairing ${stage} failed`, error instanceof Error ? error.message : String(error)));
}
//#endregion
//#region src/subscriptions.ts
/**
* Per-session event subscriptions over one connected device.
*
* Responsibilities (spec §3.5):
*   - lazily `agent.sessions.subscribe` a session on first use, with the last
*     known cursor so the peer can replay;
*   - buffer `agent.events` notifications per session and wake waiters
*     (Tasks 8/9 hang their `cherry_send(wait)` / `cherry_wait` resolvers here);
*   - advance the peer's view with `agent.subscriptions.ack`;
*   - keep the number of live subscriptions inside BOTH the peer-negotiated cap
*     and the local per-session byte budget, evicting LRU / dropping oldest;
*   - drive the checkpoint recovery chain when the peer cannot replay.
*
* The layer never reads the channel itself: `JsonRpcClient` owns the single
* read loop, and the assembly (Task 10) routes `rpc.onNotification` into
* {@link SessionSubscriptions.handleNotification}.
*/
/** The default peer subscription cap when the caller does not supply one. */
const DEFAULT_SUBSCRIPTIONS_LIMIT = 8;
/** The peer's prepared-lease window, used to bound recovery-chain retries. */
const DEFAULT_CHECKPOINT_MS = 3e5;
/**
* LOCAL POLICY CONSTANT (the protocol specifies no such bound; accepted by the
* controller as a defensive limit). The SHARED retry budget for one `ensure`:
* it covers BOTH recoverable paths — the `RESOURCE_EXHAUSTED` evict-and-retry
* and the checkpoint-lease-expiry chain restart — and is threaded down through
* the recovery recursion rather than counted per call, so a nested restart
* cannot reset it. Each retry is a FRESH subscribe + pagination + activate (a
* stale lease or stale pages are never reused), so this only bounds
* pathological peer churn: a peer that expires every lease surfaces its last
* error rather than looping forever. Not injectable — it is a safety bound,
* not a tuning knob.
*/
const MAX_RECOVERY_ATTEMPTS = 4;
/**
* ACK WATERMARK (issue #212). The peer delivers `agent.events` only while the
* bytes it has sent since our last `agent.subscriptions.ack` stay inside
* `remoteLimits.unackedBytes`; past that it HOLDS the stream — silently, with
* the subscription still live — and a held batch can be a run's terminal.
*
* This layer used to ack ONLY from `cherry_events`, so a waiter (which by
* design consumes without acking) parked on a buffer that stopped advancing
* just under one window: a real 240 s wait answered `timeout` with the finished
* text, its cursor frozen at 666 events ≈ 262144 bytes.
*
* The layer therefore acks what it has ALREADY BUFFERED (the bytes are in
* memory; acking does not lose them) once a quarter of the peer's window has
* accumulated. A retry cooldown keeps a refusing peer from turning every batch
* into a round trip.
*/
/** First retry delay after a refused auto-ack; doubles per attempt. */
const AUTO_ACK_RETRY_MS = 3e3;
/** Ceiling for the doubling retry, so a permanently refusing peer is quiet. */
const AUTO_ACK_RETRY_MAX_MS = 3e4;
function positive$1(value, fallback) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
/** UTF-8 byte length of one buffered event, as JSON (what the peer actually sends). */
function eventBytes(event) {
	try {
		return Buffer.byteLength(JSON.stringify(event), "utf8");
	} catch {
		return 64;
	}
}
function isRecord$2(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Validates the three cursor fields the protocol declares (all strings). */
function readCursor$1(value) {
	if (!isRecord$2(value)) return void 0;
	const { sessionId, streamEpoch, seq } = value;
	if (typeof sessionId !== "string" || typeof streamEpoch !== "string" || typeof seq !== "string") return void 0;
	return {
		sessionId,
		streamEpoch,
		seq
	};
}
/**
* The descriptor field that disagrees with what was asked or with itself, or
* undefined when it is consistent (spec §6.3, the App's SessionSync check).
* A replay descriptor is a promise about WHICH cursor the subscription starts
* at (`fromCursor`) and HOW FAR the peer has pumped (`highWatermark`); a
* descriptor that breaks either promise must be refused before `activate`,
* never installed — activating a cursor the caller did not request silently
* skips or duplicates history.
*/
function replayMismatch(fromCursor, highWatermark, requested, sessionId) {
	if (fromCursor.sessionId !== sessionId) return "fromCursor.sessionId";
	if (highWatermark.sessionId !== sessionId) return "highWatermark.sessionId";
	if (highWatermark.streamEpoch !== fromCursor.streamEpoch) return "highWatermark.streamEpoch";
	const fromSeq = decimalSeq(fromCursor.seq);
	const watermarkSeq = decimalSeq(highWatermark.seq);
	if (fromSeq === void 0) return "fromCursor.seq";
	if (watermarkSeq === void 0) return "highWatermark.seq";
	if (watermarkSeq < fromSeq) return "highWatermark.seq";
	if (requested !== void 0) {
		if (fromCursor.streamEpoch !== requested.streamEpoch) return "fromCursor.streamEpoch";
		if (fromCursor.seq !== requested.seq) return "fromCursor.seq";
	}
}
/** A cursor `seq` is a canonical decimal (no leading zeros, no sign). */
function decimalSeq(seq) {
	return /^(0|[1-9][0-9]*)$/.test(seq) ? BigInt(seq) : void 0;
}
var SessionSubscriptions = class {
	#rpc;
	/** Clamped to the peer-negotiated cap (see the class doc). */
	#limit;
	#perSessionCacheBytes;
	#checkpointMs;
	/** Where the peer's window comes from; see {@link SessionSubscriptionsOptions.unackedBytes}. */
	#unackedSource;
	#sessions = /* @__PURE__ */ new Map();
	/**
	* Subscribes IN FLIGHT, one per session (#365).
	*
	* The peer refuses a second subscription for one session on one connection
	* (CONFLICT), so two callers that reach `ensure` in the same step — two tool
	* calls, or a first-use ensure racing a re-ensure — used to make the second
	* one fail for a reason the caller never caused. A caller that arrives while
	* a subscribe is running now waits for THAT one: one peer subscription, and
	* every caller sees the same verdict, including a rejection.
	*
	* Joining is by sessionId AND by cursor COMPATIBILITY, because the cursor is
	* not free: it asks the peer to REPLAY from that position, and a subscribe
	* opened without one answers a checkpoint. A caller that needs a replay —
	* `#awaitRun`'s recovery, which re-ensures from the cursor it already holds —
	* therefore cannot ride a subscribe another caller started cursorless: it
	* would open a checkpoint, the replay would never arrive, and the wait would
	* end in `timeout` for a run that had already settled. So a joiner rides the
	* attempt in flight only when it wants no replay, or the same one.
	*
	* The entry is dropped the moment the subscribe settles, so a LATER `ensure`
	* still takes the re-subscribe path (close the live subscription, then
	* subscribe) exactly as before.
	*/
	#ensuring = /* @__PURE__ */ new Map();
	/**
	* Insertion order IS the eviction order, and it is SUBSCRIPTION recency, not
	* USE recency. Read that literally: only `ensure` (a re-subscribe re-inserts
	* the session at the MRU end) moves an entry. `read`, `ack`, `waitFor` and
	* every notification leave the order untouched — a session that is read
	* constantly but never re-subscribed is still the first eviction victim.
	*
	* That is a deliberate fit, not an oversight: the cap this LRU enforces is
	* the PEER's subscription cap, and the resource being rationed is the live
	* peer-side subscription. Sessions are long-lived and few (the cap defaults
	* to 8), so "least recently established" tracks the least valuable slot
	* closely enough; a true use-recency LRU would need a touch on every event
	* and would evict a session the caller is actively reading from.
	*/
	#closed = false;
	constructor(rpc, opts = {}) {
		this.#rpc = rpc;
		this.#limit = Math.max(1, Math.floor(positive$1(opts.subscriptionsLimit, DEFAULT_SUBSCRIPTIONS_LIMIT)));
		this.#perSessionCacheBytes = positive$1(opts.perSessionCacheBytes, DEFAULT_PER_SESSION_CACHE_BYTES);
		this.#checkpointMs = positive$1(opts.checkpointMs, DEFAULT_CHECKPOINT_MS);
		this.#unackedSource = opts.unackedBytes;
	}
	/**
	* Session ids with a live subscription, LRU-first. Task 10's reconnect
	* re-ensure iterates exactly this list.
	*/
	activeSessions() {
		return [...this.#sessions.keys()];
	}
	/**
	* How many resolvers are currently parked on `sessionId`.
	*
	* A read-only view of state this layer owns, exposed because ABANDONED PARKS
	* are invisible otherwise: a caller that re-parks without disposing (the
	* `cherry_wait` poll loop) leaves one resolver per pass in the queue, and the
	* only symptom is a queue that grows silently. Zero for an untracked session.
	*/
	waiterCount(sessionId) {
		return this.#sessions.get(sessionId)?.waiters.length ?? 0;
	}
	/**
	* The session's CURRENT stream cursor — the newest position this layer knows
	* is durable for it — or undefined when the session is untracked.
	*
	* A READ-ONLY VIEW OF STATE THE LAYER ALREADY OWNS, and the reason it is a
	* public accessor rather than something each caller re-derives: two consumers
	* were reconstructing it from the outside, and both got it subtly wrong.
	*
	*  - `GET /diagnostics` used to report sessions with NO cursor at all, so the
	*    report claimed a subscription was live while omitting where it stood.
	*  - `cherry_events`' out-of-window verdict used to PROBE for the boundary by
	*    re-running `read` with candidate seqs. That probe could not even reach
	*    the answer in general (it scanned upward one seq at a time) and it made
	*    a read-only tool look like it was walking state.
	*
	* The window start is a DIFFERENT value and is exposed separately by
	* {@link windowStart} — this one is where the session's cursor stands, which
	* is what "resume from here" means.
	*/
	cursorOf(sessionId) {
		return this.#sessions.get(sessionId)?.cursor;
	}
	/**
	* The DELIVERY LEDGER of one subscription (issue #217): the payload bytes it
	* has received since it was installed, how much of that the peer may still
	* count as un-acknowledged, and how many acks it has taken. Undefined for a
	* session this layer does not hold — never a fabricated zero.
	*
	* Diagnostics is the caller: these three numbers are what turns 「the stream
	* exceeded the peer's window」 from an extrapolation into a measurement.
	*
	* A CLIENT-SIDE ledger, never the peer's: `unackedBytes` is this layer's
	* model of what the peer may still count (bytes since its last accepted
	* ack), not a reading of the peer's own window or ack position.
	*/
	deliveryOf(sessionId) {
		const state = this.#sessions.get(sessionId);
		if (state === void 0) return void 0;
		return {
			deliveredBytes: state.deliveredBytes,
			unackedBytes: state.bytesSinceAck,
			acks: state.acks
		};
	}
	/**
	* The session's cache WINDOW START — the retention BOUNDARY of this layer's
	* cache: the oldest position it still tracks — or undefined when the session
	* is untracked.
	*
	* The boundary means two DIFFERENT things depending on whether the window has
	* dropped events (issue #2; see {@link SessionState.evicted}), which is why it
	* must not be described as "the earliest position you could resume from" in
	* one breath:
	*
	*  - NOTHING DROPPED — the boundary is the subscription's baseline, a position
	*    this layer itself issues as a resume point, and it IS the earliest
	*    resumable position: {@link read} serves it (the replay is the boundary
	*    INCLUSIVE here).
	*  - EVENTS DROPPED — the boundary is where the discarded run ended, and the
	*    event that occupied it is gone. The earliest resumable position is then
	*    the first retained event STRICTLY after it; the boundary itself is
	*    refused, and its value is what the refusal is judged against and what
	*    points a caller at the rebuild (`cherry_read`).
	*
	* So the reported value is exact as a rejection threshold and as a rebuild
	* anchor, and it must NOT be fed back to `read` in the dropped state — there
	* the verdict refuses it.
	*
	* Exposed because the layer is the only thing that knows it. Callers were
	* previously expected to rediscover it by binary-searching `read`'s verdict
	* from the outside, which is both wasteful and fragile: `read` also refuses
	* for a mismatched session/epoch, so a probe cannot distinguish "below the
	* window" from "wrong epoch" without more outside knowledge than a caller
	* should need.
	*/
	windowStart(sessionId) {
		const state = this.#sessions.get(sessionId);
		if (state === void 0) return void 0;
		return {
			sessionId,
			streamEpoch: state.cursor.streamEpoch,
			seq: String(state.windowStart)
		};
	}
	/**
	* Guarantees a live subscription for `sessionId`.
	*
	* The resume cursor comes from the CALLER or not at all — there is no
	* implicit reuse. Task 10's reconnect re-ensure passes the last cursor
	* explicitly; Tasks 8/9's first-use ensure is cursorless by design and may
	* therefore land in checkpoint mode.
	*
	* A same-session re-ensure is a SINGLE path: close the old peer subscription
	* FIRST (the peer flips it to `phase: 'reset'`, which is what makes the
	* re-subscribe legal rather than CONFLICT), then subscribe exactly once.
	*/
	async ensure(sessionId, cursor) {
		if (this.#closed) throw new Error("SessionSubscriptions disposed");
		const inFlight = this.#ensuring.get(sessionId);
		if (inFlight !== void 0) {
			if (this.#joinable(inFlight.cursor, cursor)) return inFlight.promise;
			await inFlight.promise.catch(() => void 0);
			return this.ensure(sessionId, cursor);
		}
		const run = this.#ensureOnce(sessionId, cursor);
		const entry = {
			cursor,
			promise: run
		};
		this.#ensuring.set(sessionId, entry);
		const forget = () => {
			if (this.#ensuring.get(sessionId) === entry) this.#ensuring.delete(sessionId);
		};
		run.then(forget, forget);
		return run;
	}
	/**
	* Can a caller asking for `wanted` ride a subscribe started from `started`?
	*
	* Only when it needs no replay (a checkpoint answers it), or when it needs
	* exactly the one already on the wire. Anything else has to wait and ask
	* again — see {@link SessionSubscriptions.#ensuring}.
	*/
	#joinable(started, wanted) {
		if (wanted === void 0) return true;
		if (started === void 0) return false;
		return started.sessionId === wanted.sessionId && started.streamEpoch === wanted.streamEpoch && started.seq === wanted.seq;
	}
	/** {@link SessionSubscriptions.ensure} without the in-flight bookkeeping. */
	async #ensureOnce(sessionId, cursor) {
		const existing = this.#sessions.get(sessionId);
		if (existing !== void 0) {
			console.info(`[cherry-remote] re-subscribing session ${sessionId} (replacing its live subscription)`);
			await this.#closeSubscription(existing.subscriptionId);
			this.#cancelAckRetry(existing);
			this.#rejectWaiters(existing, /* @__PURE__ */ new Error(`session ${sessionId} re-subscribed`));
			this.#sessions.delete(sessionId);
		}
		await this.#subscribeChain(sessionId, cursor);
	}
	/**
	* Reads buffered events newer than `fromCursor`.
	*
	* Returns `{ error: 'cursor-out-of-window' }` when the requested cursor is
	* strictly before the session's retention window start, or exactly AT it once
	* that boundary was advanced by dropping events (see {@link SessionState.evicted}).
	* Two positions reach the boundary, and they are NOT interchangeable:
	*
	*  - the subscription's BASELINE — where the window starts before anything was
	*    dropped. It is not an unretained event: it is the position this very
	*    layer hands out as the resume point (`#nextCursor` returns `state.cursor`
	*    when the buffer is empty, which on a fresh window IS the baseline), so
	*    serving it re-delivers exactly what the caller has not seen. Refusing it
	*    made the layer contradict itself: the cursor `cherry_send`/`cherry_wait`
	*    report and `cherry_events` must accept would have been rejected by this
	*    very method, and on a fresh session the two tools deadlocked (issue #2).
	*  - a boundary ADVANCED BY A DROP ({@link #trimToBudget}): the events that
	*    occupied that position are gone, so continuity cannot be proven. Serving
	*    it would return a correct-looking but possibly EMPTY replay whose
	*    `nextCursor` is that same unservable boundary, handing the caller a
	*    stale, empty read forever. Refusing routes them to `cherry_read`'s
	*    baseline rebuild instead, which is the only honest recovery.
	*
	* Anything strictly BEFORE the boundary is refused in both states (spec §3.6):
	* the layer never issued that position on this window, so it cannot vouch for
	* what happened at it.
	*/
	read(sessionId, fromCursor) {
		const state = this.#sessions.get(sessionId);
		if (state === void 0) return { error: "cursor-out-of-window" };
		if (fromCursor !== void 0) {
			if (fromCursor.sessionId !== sessionId || fromCursor.streamEpoch !== state.cursor.streamEpoch) return { error: "cursor-out-of-window" };
			const requested = Number(fromCursor.seq);
			const belowWindow = !Number.isFinite(requested) || requested < state.windowStart;
			const atDroppedBoundary = requested === state.windowStart && state.evicted;
			if (belowWindow || atDroppedBoundary) return { error: "cursor-out-of-window" };
			const threshold = requested;
			const events = state.buffer.filter((entry) => Number(entry.cursor.seq) > threshold).map((entry) => entry.event);
			return {
				events,
				nextCursor: this.#nextCursor(state, events.length)
			};
		}
		const events = state.buffer.map((entry) => entry.event);
		return {
			events,
			nextCursor: this.#nextCursor(state, events.length)
		};
	}
	/**
	* Routes one peer notification. `agent.events` fills the session buffer and
	* wakes waiters; `agent.subscriptions.resetRequired` marks the session for
	* re-subscription. Any other method is ignored with a warning — the client
	* layer deliberately delivers EVERY valid notification, so the consumer side
	* must tolerate methods it does not know.
	*/
	handleNotification(method, params) {
		if (method === "agent.events") {
			this.#onEvents(params);
			return;
		}
		if (method === "agent.subscriptions.resetRequired") {
			this.#onResetRequired(params);
			return;
		}
		console.warn(`[cherry-remote] ignoring unregistered notification "${method}"`);
	}
	/**
	* Advances the peer's view of this session: `agent.subscriptions.ack` with
	* the delivered cursor. The peer only accepts a cursor inside the window it
	* actually delivered (an out-of-window ack is its CONFLICT).
	*
	* Two callers, one contract — "this position is accounted for, keep sending":
	* `cherry_events` passes the cursor a CONSUMER has processed, and
	* {@link #maybeAutoAck} passes the BUFFER frontier because the events are
	* retained here (see that method for why an ack cannot lose replay).
	*/
	async ack(sessionId, cursor) {
		const state = this.#sessions.get(sessionId);
		if (state === void 0) return;
		const requested = cursor === void 0 ? state.cursor : cursor;
		const applied = Number(requested.seq) > Number(state.cursor.seq) ? requested : state.cursor;
		const covered = state.bytesSinceAck;
		await this.#rpc.request("agent.subscriptions.ack", {
			subscriptionId: state.subscriptionId,
			cursor: applied
		});
		state.bytesSinceAck = Math.max(0, state.bytesSinceAck - covered);
		state.acks += 1;
	}
	/**
	* Parks a resolver that settles when the session buffer advances past
	* `cursor`. Tasks 8/9's waiters ride this; the wake is coalesced so a batch
	* of notifications wakes each waiter exactly once.
	*
	* Returns a DISPOSER alongside the promise. Without one, a caller that parks
	* repeatedly (the `cherry_wait` poll loop re-parks after every judgement pass)
	* leaves the previous park's resolver in the session's waiter queue forever:
	* the queue grows once per poll interval for the life of the wait, and every
	* buffer advance settles all of them. The disposer removes the park if it is
	* still queued; calling it after the park settled is a harmless no-op, so a
	* caller may use it unconditionally.
	*/
	waitFor(sessionId, cursor) {
		let dispose = () => {};
		return {
			promise: new Promise((resolve, reject) => {
				const state = this.#sessions.get(sessionId);
				if (state === void 0) {
					reject(/* @__PURE__ */ new Error(`no subscription for session ${sessionId}`));
					return;
				}
				const threshold = cursor === void 0 ? -Infinity : Number(cursor.seq);
				if ((state.buffer.length === 0 ? -Infinity : Number(state.buffer[state.buffer.length - 1].cursor.seq)) > threshold) {
					resolve();
					return;
				}
				const waiter = {
					resolve,
					reject
				};
				state.waiters.push(waiter);
				dispose = () => {
					const index = state.waiters.indexOf(waiter);
					if (index >= 0) state.waiters.splice(index, 1);
				};
			}),
			dispose
		};
	}
	/** Releases every live peer subscription (assembly teardown). */
	async dispose() {
		if (this.#closed) return;
		this.#closed = true;
		const ids = [...this.#sessions.values()].map((state) => state.subscriptionId);
		for (const state of this.#sessions.values()) {
			this.#cancelAckRetry(state);
			const error = /* @__PURE__ */ new Error("SessionSubscriptions disposed");
			for (const waiter of state.waiters.splice(0)) waiter.reject(error);
		}
		this.#sessions.clear();
		await Promise.all(ids.map((subscriptionId) => this.#closeSubscription(subscriptionId)));
	}
	/**
	* The ONE entry point that reaches the peer for a subscription, including
	* the full checkpoint recovery chain.
	*
	* A SINGLE shared budget governs every recoverable retry here — the
	* `RESOURCE_EXHAUSTED` evict-and-retry AND the checkpoint-lease-expiry chain
	* restart. `attemptsLeft` is threaded through the recursion (rather than
	* counted per call) precisely so a nested restart cannot reset the counter
	* and loop forever: a peer that expires every lease is eventually given up
	* on and its last `CHECKPOINT_EXPIRED` is surfaced.
	*/
	async #subscribeChain(sessionId, fromCursor, attemptsLeft = MAX_RECOVERY_ATTEMPTS) {
		for (;;) try {
			await this.#enforceLimitFor(sessionId);
			const descriptor = await this.#subscribe(sessionId, fromCursor);
			if (descriptor.mode === "replay") {
				await this.#activateReplay(sessionId, descriptor, attemptsLeft);
				return;
			}
			await this.#runCheckpointChain(sessionId, descriptor, attemptsLeft);
			return;
		} catch (error) {
			if (failureReason(error) === "RESOURCE_EXHAUSTED" && attemptsLeft > 1) {
				if (!await this.#evictLru(sessionId)) throw error;
				attemptsLeft -= 1;
				continue;
			}
			throw error;
		}
	}
	/** One `agent.sessions.subscribe`, classified into replay vs checkpoint. */
	async #subscribe(sessionId, fromCursor) {
		const params = fromCursor === void 0 ? { sessionId } : {
			sessionId,
			cursor: fromCursor
		};
		const result = await this.#rpc.request("agent.sessions.subscribe", params);
		const subscriptionId = result["subscriptionId"];
		if (typeof subscriptionId !== "string") throw new Error(`agent.sessions.subscribe returned no subscriptionId for ${sessionId}`);
		if (result["mode"] === "checkpoint") {
			const checkpoint = result["checkpoint"];
			const cursor = isRecord$2(checkpoint) ? readCursor$1(checkpoint["cursor"]) : void 0;
			if (!isRecord$2(checkpoint) || typeof checkpoint["checkpointId"] !== "string" || cursor === void 0) throw new Error(`agent.sessions.subscribe returned a malformed checkpoint descriptor for ${sessionId}`);
			return {
				mode: "checkpoint",
				subscriptionId,
				reason: typeof result["reason"] === "string" ? result["reason"] : "unspecified",
				checkpoint: {
					checkpointId: checkpoint["checkpointId"],
					cursor,
					historyRevision: String(checkpoint["historyRevision"] ?? ""),
					pageCount: typeof checkpoint["pageCount"] === "number" ? checkpoint["pageCount"] : 0,
					byteLength: String(checkpoint["byteLength"] ?? "0"),
					sha256: String(checkpoint["sha256"] ?? ""),
					expiresAt: String(checkpoint["expiresAt"] ?? "")
				}
			};
		}
		const cursor = readCursor$1(result["fromCursor"]);
		const highWatermark = readCursor$1(result["highWatermark"]);
		if (cursor === void 0 || highWatermark === void 0 || decimalSeq(cursor.seq) === void 0 || decimalSeq(highWatermark.seq) === void 0) throw new Error(`agent.sessions.subscribe returned a malformed replay descriptor for ${sessionId}`);
		const mismatch = replayMismatch(cursor, highWatermark, fromCursor, sessionId);
		if (mismatch !== void 0) throw new Error(`agent.sessions.subscribe returned a replay descriptor that does not match ${mismatch} for ${sessionId}`);
		return {
			mode: "replay",
			subscriptionId,
			fromCursor: cursor,
			highWatermark,
			leaseExpiresAt: String(result["leaseExpiresAt"] ?? "")
		};
	}
	/**
	* Commits a replay subscription, then installs it (#369).
	*
	* `agent.sessions.subscribe` answers `prepared` in BOTH modes: until
	* `agent.subscriptions.activate` commits a cursor, the peer's pump sends
	* nothing at all. And `activate` accepts only the cursor that was REQUESTED
	* (`appliedCursor.seq === subscription.cursorSeq`), which is where the caller
	* is — not the descriptor's `highWatermark`, which is where the PEER is.
	*
	* So the subscription resumes at `fromCursor`, and the suffix the peer then
	* pumps (`eventsAfter(fromCursor)`) passes the seq gate. Installing the high
	* watermark instead — which this did until #369 — both left the subscription
	* unactivated and put the gate above the whole suffix, so a replay delivered
	* nothing and a wait's recovery timed out for a run that had settled.
	*
	* A suffix the peer no longer retains (`RESET_REQUIRED`) or a lapsed lease
	* (`CHECKPOINT_EXPIRED`) means no replay is possible: the prepared
	* subscription is closed and the chain re-runs CURSORLESS, which is the
	* checkpoint path that rebuilds the view from a projection. Every other
	* refusal is surfaced.
	*/
	async #activateReplay(sessionId, descriptor, attemptsLeft) {
		try {
			await this.#rpc.request("agent.subscriptions.activate", {
				subscriptionId: descriptor.subscriptionId,
				appliedCursor: descriptor.fromCursor
			});
		} catch (error) {
			await this.#closeSubscription(descriptor.subscriptionId);
			const reason = failureReason(error);
			if (!(reason === "RESET_REQUIRED" || reason === "CHECKPOINT_EXPIRED") || attemptsLeft <= 1) throw error;
			await this.#subscribeChain(sessionId, void 0, attemptsLeft - 1);
			return;
		}
		this.#installReplay(sessionId, descriptor);
	}
	/**
	* Installs an ACTIVATED replay subscription: the peer pumps events after the
	* cursor the caller applied, so the buffer starts empty and the session's
	* cursor is that applied position.
	*/
	#installReplay(sessionId, descriptor) {
		const previous = this.#sessions.get(sessionId);
		if (previous !== void 0) {
			this.#cancelAckRetry(previous);
			this.#rejectWaiters(previous, /* @__PURE__ */ new Error(`session ${sessionId} re-subscribed`));
		}
		this.#sessions.delete(sessionId);
		this.#sessions.set(sessionId, {
			subscriptionId: descriptor.subscriptionId,
			cursor: descriptor.fromCursor,
			buffer: [],
			bytes: 0,
			bytesSinceAck: 0,
			deliveredBytes: 0,
			acks: 0,
			ackInFlight: false,
			ackRetryAt: 0,
			ackRetryDelay: AUTO_ACK_RETRY_MS,
			ackRetryTimer: void 0,
			windowStart: Number(descriptor.fromCursor.seq),
			evicted: false,
			waiters: [],
			projection: []
		});
		console.info(`[cherry-remote] subscription established for session ${sessionId} (replay from seq ${descriptor.fromCursor.seq}, applied and active)`);
	}
	/**
	* The complete checkpoint recovery chain, run INSIDE the prepared lease the
	* subscribe descriptor opened:
	*
	*   1. `agent.checkpoints.read` paginates the projection rebuild — its
	*      `nextCursor` is a PAGINATION cursor and is used for nothing else;
	*   2. `agent.subscriptions.activate` commits `appliedCursor` taken from the
	*      subscribe DESCRIPTOR's cursor (all three fields).
	*
	* An expired lease (`CHECKPOINT_EXPIRED`) means the WHOLE chain is re-run:
	* a fresh subscribe, fresh pagination, fresh activate. A stale lease or
	* stale pages are never reused. A cursor mismatch is the peer's CONFLICT and
	* is surfaced, never swallowed.
	*
	* `attemptsLeft` is the SHARED budget handed down from {@link #subscribeChain}
	* and decremented on each lease-expiry restart, so a peer that expires every
	* lease terminates with its last error instead of restarting forever.
	*/
	async #runCheckpointChain(sessionId, descriptor, attemptsLeft) {
		const leaseDeadline = Date.now() + this.#checkpointMs;
		try {
			const items = await this.#readCheckpointPages(sessionId, descriptor);
			await this.#rpc.request("agent.subscriptions.activate", {
				subscriptionId: descriptor.subscriptionId,
				appliedCursor: descriptor.checkpoint.cursor
			});
			this.#installCheckpoint(sessionId, descriptor, items);
			return;
		} catch (error) {
			if (!(failureReason(error) === "CHECKPOINT_EXPIRED" || Date.now() > leaseDeadline) || attemptsLeft <= 1) throw error;
			await this.#closeSubscription(descriptor.subscriptionId);
			await this.#subscribeChain(sessionId, void 0, attemptsLeft - 1);
			return;
		}
	}
	/**
	* Paginates `agent.checkpoints.read` to completion, returning every item.
	* Only the pagination cursor advances here.
	*/
	async #readCheckpointPages(sessionId, descriptor) {
		const items = [];
		let pageCursor;
		for (let page = 0;; page += 1) {
			const params = {
				subscriptionId: descriptor.subscriptionId,
				checkpointId: descriptor.checkpoint.checkpointId
			};
			if (pageCursor !== void 0) params["pageCursor"] = pageCursor;
			const result = await this.#rpc.request("agent.checkpoints.read", params);
			const pageItems = result["items"];
			if (Array.isArray(pageItems)) {
				for (const item of pageItems) if (isRecord$2(item) && typeof item["kind"] === "string") items.push({
					kind: item["kind"],
					value: item["value"]
				});
			}
			const next = result["nextCursor"];
			if (next === null || next === void 0) return items;
			pageCursor = String(next);
			if (page >= 1e4) throw new Error(`checkpoint pagination for ${sessionId} did not terminate`);
		}
	}
	/**
	* Installs the recovered subscription. The checkpoint's cursor becomes the
	* session baseline and the recovered projection items are retained as
	* {@link SessionState.projection} — they are STATE, not stream events, so
	* they never enter the event buffer and never carry a stream cursor. The
	* buffer starts empty because activation releases the replay suffix; only
	* events arriving after this baseline are streamed.
	*/
	#installCheckpoint(sessionId, descriptor, items) {
		const previous = this.#sessions.get(sessionId);
		if (previous !== void 0) {
			this.#cancelAckRetry(previous);
			this.#rejectWaiters(previous, /* @__PURE__ */ new Error(`session ${sessionId} recovered`));
		}
		this.#sessions.delete(sessionId);
		this.#sessions.set(sessionId, {
			subscriptionId: descriptor.subscriptionId,
			cursor: descriptor.checkpoint.cursor,
			buffer: [],
			bytes: 0,
			bytesSinceAck: 0,
			deliveredBytes: 0,
			acks: 0,
			ackInFlight: false,
			ackRetryAt: 0,
			ackRetryDelay: AUTO_ACK_RETRY_MS,
			ackRetryTimer: void 0,
			windowStart: Number(descriptor.checkpoint.cursor.seq),
			evicted: false,
			waiters: [],
			projection: [...items]
		});
		console.info(`[cherry-remote] subscription recovered for session ${sessionId} from checkpoint ${descriptor.checkpoint.checkpointId} (baseline seq ${descriptor.checkpoint.cursor.seq}, ${items.length} projection item(s))`);
	}
	/**
	* The projection state rebuilt from a checkpoint for `sessionId`, in the
	* order the pages delivered it, or an empty array when the session holds no
	* recovered baseline. Consumers (Task 9's `cherry_read`, Task 8's baseline)
	* read the rebuilt state through this rather than through the event buffer.
	*/
	projection(sessionId) {
		return this.#sessions.get(sessionId)?.projection ?? [];
	}
	async #closeSubscription(subscriptionId) {
		try {
			await this.#rpc.request("agent.subscriptions.close", { subscriptionId });
		} catch (error) {
			console.warn(`[cherry-remote] closing subscription ${subscriptionId} failed: ${failureText(error)}`);
		}
	}
	/**
	* Makes room for one more peer subscription when the live count has reached
	* the CLAMPED cap, by evicting the least-recently-used session other than
	* `protectedSessionId`. The close is AWAITED (controller ruling 1): the peer
	* frees its slot only once it has processed `agent.subscriptions.close`, so a
	* fire-and-forget eviction would race the next subscribe straight into
	* RESOURCE_EXHAUSTED. Returns false when there was nothing to evict.
	*/
	async #enforceLimitFor(protectedSessionId) {
		if (this.#liveCount() < this.#limit) return;
		await this.#evictLru(protectedSessionId);
	}
	/**
	* Evicts the least-recently-used live session other than `protectedSessionId`,
	* unconditionally (no local-cap precondition). This is the RESOURCE_EXHAUSTED
	* reaction: the peer's REAL cap turned out to be below the advertised one, so
	* a slot must be freed regardless of what the local cap believed.
	*/
	async #evictLru(protectedSessionId) {
		for (const [sessionId, state] of this.#sessions) {
			if (sessionId === protectedSessionId) continue;
			console.warn(`[cherry-remote] subscription limit (${this.#limit}) reached; evicting least-recently-used session ${sessionId}`);
			this.#cancelAckRetry(state);
			this.#rejectWaiters(state, /* @__PURE__ */ new Error(`session ${sessionId} evicted by LRU`));
			this.#sessions.delete(sessionId);
			await this.#closeSubscription(state.subscriptionId);
			return true;
		}
		return false;
	}
	/** Live (peer-backed) subscription count — every entry is live. */
	#liveCount() {
		return this.#sessions.size;
	}
	/**
	* `agent.events`: append to the session buffer, enforce the byte budget by
	* dropping the OLDEST events (logged, and never the last remaining one — see
	* `#trimToBudget`'s floor, issue #221), advance the cursor, then wake
	* waiters.
	*
	* SEQ MONOTONICITY IS ENFORCED HERE, per (sessionId, streamEpoch). The peer is
	* supposed to deliver each stream position exactly once and in order, and the
	* layer's whole contract — `nextCursor`, `windowStart`, the waiter predicate —
	* is expressed in terms of a cursor that only ever moves FORWARD. A duplicate
	* or out-of-order batch (a replay race across a reconnect, a peer retry)
	* would otherwise:
	*
	*  - move `state.cursor` BACKWARDS, so `read()`'s `nextCursor` regresses and a
	*    caller resuming from it re-consumes events it already acked;
	*  - append an event the caller has already seen, duplicating history;
	*  - `#wakeWaiters` for a "new" event that is not new, so a parked waiter
	*    re-judges state the caller has already processed.
	*
	* A NON-INCREASING seq is therefore refused with a warning (never silently),
	* and — importantly — a batch that is wholly stale does not wake anyone. A
	* batch that arrives with a mix is filtered event by event, so genuine
	* progress inside the same notification is never lost. `windowStart` is not
	* touched either: the position an event occupied is not being un-retained.
	*/
	#onEvents(params) {
		if (!isRecord$2(params)) {
			console.warn("[cherry-remote] ignoring malformed agent.events notification");
			return;
		}
		const subscriptionId = params["subscriptionId"];
		const sessionId = params["sessionId"];
		const streamEpoch = params["streamEpoch"];
		const events = params["events"];
		if (typeof subscriptionId !== "string" || typeof sessionId !== "string" || !Array.isArray(events)) {
			console.warn("[cherry-remote] ignoring malformed agent.events notification");
			return;
		}
		const state = this.#sessions.get(sessionId);
		if (state === void 0 || state.subscriptionId !== subscriptionId) return;
		if (streamEpoch !== void 0 && typeof streamEpoch !== "string") {
			console.warn(`[cherry-remote] ignoring agent.events for session ${sessionId}: stream epoch is ${JSON.stringify(streamEpoch)} (${typeof streamEpoch}), not a string; refusing to treat a malformed epoch as the current one`);
			return;
		}
		if (typeof streamEpoch === "string" && streamEpoch !== state.cursor.streamEpoch) {
			console.warn(`[cherry-remote] ignoring agent.events for session ${sessionId}: stream epoch ${streamEpoch} does not match ${state.cursor.streamEpoch}`);
			return;
		}
		let appended = 0;
		for (const raw of events) {
			if (!isRecord$2(raw)) continue;
			const seq = String(raw["seq"] ?? "");
			if (seq === "") continue;
			const arrived = Number(seq);
			const current = Number(state.cursor.seq);
			if (!Number.isFinite(arrived) || Number.isFinite(current) && arrived <= current) {
				console.warn(`[cherry-remote] ignoring out-of-order agent.events for session ${sessionId}: seq ${seq} is not newer than the stream cursor ${state.cursor.seq}; the session cursor never regresses`);
				continue;
			}
			const cursor = {
				sessionId,
				streamEpoch: state.cursor.streamEpoch,
				seq
			};
			const event = raw;
			const bytes = eventBytes(event);
			state.buffer.push({
				cursor,
				event,
				bytes
			});
			state.bytes += bytes;
			state.bytesSinceAck += bytes;
			state.deliveredBytes += bytes;
			state.cursor = cursor;
			appended += 1;
		}
		this.#trimToBudget(sessionId, state);
		if (appended > 0) this.#wakeWaiters(state);
		if (appended > 0) this.#maybeAutoAck(sessionId, state);
	}
	/**
	* Sends `agent.subscriptions.ack` once the un-acked bytes approach the peer's
	* window, so the peer keeps delivering (issue #212).
	*
	* WHAT IS BEING ACKED is "everything in this layer's buffer", not "everything
	* a caller has consumed". That is safe against the pinned peer because an ack
	* does exactly one thing: it frees FLOW CONTROL — the desktop decrements its
	* un-acked budget and advances `lastAck` (`agentSubscriptions.ts`). Replay
	* retention lives on the journal (`replayBytes`/`replayMs`) and is not
	* touched by an ack, so a `read`/`cherry_events`/re-subscribe from a cursor
	* below the acked position is still served — by the local buffer here and by
	* the journal there. The ack's own doc comment states the same contract.
	*
	* The ack is fire-and-forget with its failure SURFACED (a refused ack must be
	* visible, not swallowed). A refusal also ARMS A TIMER: once the peer is
	* holding at its window no further event arrives, so a retry that waited for
	* traffic would never fire and the wait would time out exactly as in issue
	* #212.
	*/
	#maybeAutoAck(sessionId, state) {
		if (state.bytesSinceAck < this.#ackWatermark()) return;
		if (state.ackInFlight) return;
		if (Date.now() < state.ackRetryAt) return;
		state.ackInFlight = true;
		this.ack(sessionId).then(() => {
			state.ackRetryDelay = AUTO_ACK_RETRY_MS;
		}).catch((error) => {
			const delay = state.ackRetryDelay;
			state.ackRetryAt = Date.now() + delay;
			state.ackRetryDelay = Math.min(delay * 2, AUTO_ACK_RETRY_MAX_MS);
			console.warn(`[cherry-remote] auto-ack for session ${sessionId} failed: ${failureText(error)}`);
			this.#armAckRetry(sessionId, state, delay);
		}).finally(() => {
			state.ackInFlight = false;
			if (this.#closed || this.#sessions.get(sessionId) !== state) return;
			this.#maybeAutoAck(sessionId, state);
		});
	}
	/**
	* Quarter of the peer's window, read from the CURRENT source so a layer that
	* outlives a reconnect follows the new hello instead of its first answer.
	* Falls back to the pinned protocol constant when nothing is advertised.
	*/
	#ackWatermark() {
		const source = this.#unackedSource;
		const advertised = typeof source === "function" ? source() : source;
		return Math.max(1, Math.floor(positive$1(advertised, remoteLimits.unackedBytes) / 4));
	}
	/** Disarms the retry, if any (idempotent; safe on a state being replaced). */
	#cancelAckRetry(state) {
		if (state.ackRetryTimer === void 0) return;
		clearTimeout(state.ackRetryTimer);
		state.ackRetryTimer = void 0;
	}
	/**
	* One timer-driven retry after a refused ack. At most one is armed per
	* session; it no-ops when the state it was armed for is no longer current
	* (a re-subscribe, a checkpoint recovery or `dispose`).
	*/
	#armAckRetry(sessionId, state, delayMs) {
		if (this.#closed) return;
		if (state.ackRetryTimer !== void 0) return;
		const timer = setTimeout(() => {
			state.ackRetryTimer = void 0;
			if (this.#closed || this.#sessions.get(sessionId) !== state) return;
			state.ackRetryAt = 0;
			this.#maybeAutoAck(sessionId, state);
		}, delayMs);
		timer.unref?.();
		state.ackRetryTimer = timer;
	}
	/**
	* `agent.subscriptions.resetRequired`: the peer tore the subscription down
	* (replay suffix lost, checkpoint lease lapsed, ...). The session is dropped
	* entirely — there is nothing to reuse, so the caller's next `ensure` must
	* rebuild it from a FRESH subscribe (and, cursorless, will land in checkpoint
	* mode). ⑤ pins this behaviour as intended.
	*/
	#onResetRequired(params) {
		if (!isRecord$2(params)) {
			console.warn("[cherry-remote] ignoring malformed agent.subscriptions.resetRequired notification");
			return;
		}
		const subscriptionId = params["subscriptionId"];
		if (typeof subscriptionId !== "string") return;
		for (const [sessionId, state] of this.#sessions) {
			if (state.subscriptionId !== subscriptionId) continue;
			console.warn(`[cherry-remote] subscription for session ${sessionId} reset by the peer (${String(params["reason"] ?? "unspecified")}); re-subscribe required`);
			this.#cancelAckRetry(state);
			this.#rejectWaiters(state, /* @__PURE__ */ new Error(`session ${sessionId} reset by the peer`));
			this.#sessions.delete(sessionId);
			return;
		}
	}
	/**
	* Drops the OLDEST buffered events until the session fits its byte budget.
	*
	* The loop stops at ONE remaining event (issue #221): the budget governs the
	* window's TAIL, never its head. A single event above the budget — only
	* reachable when `perSessionCacheBytes` is set below one record's size, since
	* the transport caps a record at 65,536 bytes — used to be evicted too,
	* leaving an EMPTY window whose `windowStart` had advanced past it: the event
	* that just happened, the one thing a reader wants, became unreachable and
	* every read from the baseline answered `cursor-out-of-window` about content
	* this layer had held a moment earlier. Keeping it is also the honest
	* reading of `evicted`: nothing was discarded, so the baseline stays a
	* servable resume point.
	*/
	#trimToBudget(sessionId, state) {
		if (state.bytes <= this.#perSessionCacheBytes) return;
		let dropped = 0;
		while (state.bytes > this.#perSessionCacheBytes && state.buffer.length > 1) {
			const removed = state.buffer.shift();
			state.bytes -= removed.bytes;
			dropped += 1;
			state.windowStart = Math.max(state.windowStart, Number(removed.cursor.seq));
			state.evicted = true;
		}
		if (dropped === 0) return;
		console.warn(`[cherry-remote] session ${sessionId} cache exceeded ${this.#perSessionCacheBytes} bytes; dropped ${dropped} oldest event(s)`);
	}
	/** Coalesced wake: each parked waiter settles exactly once. */
	#wakeWaiters(state) {
		for (const waiter of state.waiters.splice(0)) waiter.resolve();
	}
	#rejectWaiters(state, error) {
		for (const waiter of state.waiters.splice(0)) waiter.reject(error);
	}
	/** The cursor a read advances to: the newest event returned, else the cursor. */
	#nextCursor(state, returnedCount) {
		if (returnedCount === 0) return state.cursor;
		return state.buffer[state.buffer.length - 1].cursor;
	}
};
/**
* The capability advertisement of an out-of-process backend: none.
*
* A child in another process cannot honour parent-enforced start features
* (`agentOptions` / `agentPreset` / `maxDepth`), so the runtime
* rejects a request needing any of them BEFORE `start` runs. Advertising one we
* cannot honour would accept the request and silently ignore it.
*/
const NO_START_CAPABILITIES = Object.freeze({
	agentOptions: false,
	agentPreset: false,
	depthLimit: false
});
/**
* Clip a diagnostic to the seam's byte ceiling on whole code points.
*
* Walks by code point (`for…of`) rather than slicing bytes or characters, so a
* surrogate pair or a three-byte CJK character is either carried whole or
* dropped — never split into a replacement character.
*
* @param text - the provider-authored detail.
* @returns the detail, whole, when it fits.
*/
function clipDiagnostic(text) {
	const encoder = new TextEncoder();
	if (encoder.encode(text).byteLength <= 4096) return text;
	let out = "";
	let bytes = 0;
	for (const character of text) {
		const size = encoder.encode(character).byteLength;
		if (bytes + size > 4096) break;
		out += character;
		bytes += size;
	}
	return out;
}
/**
* Settle a run result under the seam contract: the answer never rejects.
*
* The ORDER matters and is the whole point. `cancelled()` is consulted BEFORE the
* attempt's outcome on both paths, because a child that produced a late answer
* after we stopped listening did not succeed — reporting it as `completed` would
* tell the parent a cancelled run finished. Symmetrically, a child that throws
* after our own cancellation did not fail; `onError` stays silent.
*
* @param parts - the attempt, the output snapshot, cancellation state and wiring.
* @returns the terminal result, always.
*/
async function settleRunResult(parts) {
	/**
	* The two collectors are the LAST things that can break this function's
	* promise, and they are exactly the ones a provider supplies from LIVE
	* backend state (a session snapshot, a session's last error) — so a throw is a
	* real possibility, not a theoretical one. `externalRunHandle` hands the
	* result promise straight through with no `.catch` of its own, so an escaping
	* throw becomes `run.result` REJECTING, which the seam contract forbids. The
	* `onError` sink was already contained; these two were not.
	*
	* Degrading to the empty value is the honest answer, but on its own it is
	* indistinguishable from a genuinely empty one, so the throw is also REPORTED
	* through that same sink, labelled with the collector that broke. The report
	* is itself contained: a sink that throws must not become the rejection this
	* whole function exists to avoid.
	*/
	const report = (label, error, stopReason) => {
		try {
			const cause = toError(error);
			parts.onError?.(new Error(`${label}: ${cause.message}`, { cause }), stopReason);
		} catch {}
	};
	const collectOutput = (stopReason) => {
		try {
			return parts.collectOutput();
		} catch (error) {
			report("collectOutput() failed", error, stopReason);
			return [];
		}
	};
	const collectDiagnostic = (stopReason) => {
		try {
			return parts.collectDiagnostic?.();
		} catch (error) {
			report("collectDiagnostic() failed", error, stopReason);
			return;
		}
	};
	try {
		const result = await parts.attempt();
		if (parts.cancelled()) return {
			output: collectOutput("aborted"),
			stopReason: "aborted"
		};
		return result.diagnostic === void 0 ? result : {
			...result,
			diagnostic: clipDiagnostic(result.diagnostic)
		};
	} catch (error) {
		if (parts.cancelled()) return {
			output: collectOutput("aborted"),
			stopReason: "aborted"
		};
		try {
			parts.onError?.(toError(error), "error");
		} catch {}
		const collected = collectDiagnostic("error");
		const diagnostic = collected === void 0 ? void 0 : clipDiagnostic(collected);
		return {
			output: collectOutput("error"),
			...diagnostic === void 0 ? {} : { diagnostic },
			stopReason: "error"
		};
	} finally {
		parts.signal.removeEventListener("abort", parts.onAbort);
	}
}
/** Coerce a thrown value to an Error without assuming the caller threw one. */
function toError(value) {
	return value instanceof Error ? value : new Error(String(value));
}
/**
* Publish the run handle for an external child.
*
* `dispose()` memoizes ONE teardown: remove the abort listener, settle local
* cancellation, then await the backend's teardown. The order is the contract —
* `requestCancel()` runs before teardown because there is no assumption the child
* cooperates, and the first `dispose()`'s promise is returned by every later call
* so a second caller cannot double-release.
*
* @param parts - run identity, result, cancellation wiring and teardown.
* @returns the external run handle.
*/
function externalRunHandle(parts) {
	let disposal;
	return {
		id: parts.id,
		result: parts.result,
		dispose() {
			if (disposal !== void 0) return disposal;
			parts.signal.removeEventListener("abort", parts.onAbort);
			parts.requestCancel();
			disposal = Promise.resolve().then(() => parts.teardown());
			return disposal;
		}
	};
}
/**
* Normalize one path for comparison.
*
* Collapses `.` and `..`, folds repeated separators, and strips a trailing
* separator (except on a bare root). Case is NOT folded: a case-insensitive
* compare would route on a filesystem the user never declared.
*
* @param value - the path or prefix to normalize.
* @returns the normalized path.
*/
function normalizeRoutePath(value) {
	const normalized = normalize(value);
	if (normalized.length > 1 && normalized.endsWith(sep)) return normalized.slice(0, -sep.length);
	return normalized;
}
/**
* Find the route that claims a working directory.
*
* FIRST declared match wins, not the longest — a declaration order the user
* writes is a precedence they can read, while longest-prefix silently reorders
* their intent. Matching is at a PATH SEGMENT boundary: `/workspace/dsh` claims
* `/workspace/dsh/src` but not `/workspace/dsh2`.
*
* @param routes - the declared routes, in precedence order.
* @param cwd - the resolved child directory from the seam.
* @returns the matching route, or undefined so the caller falls back.
*/
function matchRoute(routes, cwd) {
	if (routes === void 0 || routes.length === 0) return void 0;
	const target = normalizeRoutePath(cwd);
	for (const route of routes) {
		const prefix = normalizeRoutePath(route.cwdPrefix);
		if (target === prefix || target.startsWith(prefix + sep)) return route;
	}
}
/**
* Flatten a task to the one string a Cherry run can carry.
*
* Runs BEFORE anything is created on the Cherry side, so a task this provider
* cannot represent is refused rather than degraded: dropping an image block would
* hand the child a different task than the parent composed, and an empty task
* would start a run with nothing to do.
*
* @param prompt - the task's content blocks.
* @returns the concatenated text, in order.
* @throws when a block is not text, when the task is empty after trimming, or
*   when it is longer than the peer's own body ceiling.
*/
function textPrompt(prompt) {
	if (prompt.length === 0) throw new Error("cherry subagent: the one-shot task must not be empty");
	const texts = [];
	for (const block of prompt) {
		if (block.type !== "text" || typeof block.text !== "string") throw new Error("cherry subagent: the one-shot task must contain only text blocks");
		texts.push(block.text);
	}
	const joined = texts.join("");
	if (joined.trim().length === 0) throw new Error("cherry subagent: the one-shot task must not be empty");
	if (joined.length > 32768) throw new Error(`cherry subagent: the one-shot task is ${joined.length} characters, over the ${MESSAGE_TEXT_MAX_CHARS} the peer accepts; shorten it or delegate it in several runs`);
	return joined;
}
/** The output blocks for one run's text; empty when there is nothing to report. */
function textBlocks(text) {
	return text.trim().length === 0 ? [] : [{
		type: "text",
		text
	}];
}
/**
* What the runner's outcome means to the seam.
*
* `aborted` is the one status the peer never reported: the runner synthesises it
* when OUR signal ended the wait, which is why it maps to the seam's own
* `aborted` rather than to an error. Everything that is not `completed` carries
* a diagnostic when the runner supplied one — and a `completed` result never
* does, because the host appends a result's diagnostic to the settlement
* notification and an unexplained warning on a success is worse than silence.
*
* @param outcome - what the run amounted to.
* @returns the seam's result.
*/
function toSubagentResult(outcome) {
	const output = textBlocks(outcome.text);
	if (outcome.status === "completed") return {
		output,
		stopReason: "completed"
	};
	if (outcome.status === "aborted") return {
		output,
		stopReason: "aborted"
	};
	return {
		output,
		stopReason: "error",
		...outcome.diagnostic === void 0 ? {} : { diagnostic: outcome.diagnostic }
	};
}
/**
* Build the one-shot Cherry provider.
*
* The shape the runtime sees is three declarations and one method:
* `capabilities` is all-false (this provider cannot honour an agent preset, an
* output schema or a depth limit, and the host refuses such a request BEFORE
* `start`), `inheritsParentContext` is false (a Cherry child starts fresh), and
* `start` returns a run handle immediately.
*
* ## What `start` refuses, and what it defers
*
* A task this provider cannot represent is refused BEFORE anything exists on the
* Cherry side, so a rejected delegation leaves no orphan session behind (SUB-20,
* SUB-21) — and so is a request whose signal has already aborted (SUB-24).
*
* Everything else DEFERS: an unreachable device, a session the peer refused, a
* run that failed. `start` returns a run handle at once and those settle through
* `run.result`, because the alternative is a parent blocked on a device handshake
* it cannot cancel. The seam's contract draws exactly this line — fail before
* returning means clean up and reject, fail after means settle through the
* result — and a run whose handle already exists is on the far side of it.
*
* ## The two signals
*
* `request.signal` is the parent's. `dispose()` has to stop the child WITHOUT
* that signal having fired (the host disposes a run for reasons of its own), so
* the provider owns a LOCAL controller: `deps.run` watches the local one, the
* parent's abort is forwarded into it, and `requestCancel` aborts it. That is
* also what makes `settleRunResult`'s `cancelled()` answer `true` on the dispose
* path — the seam requires a disposed run to settle as `aborted` rather than
* report a `completed` nobody is listening for.
*
* @param deps - the run seam: the one place a delegation touches Cherry Studio.
* @param options - the registration name; the configured one, defaulting to `cherry`.
* @returns a provider the runtime can register under the configured name.
*/
function createCherryProvider(deps, options = {}) {
	return {
		name: options.name ?? "cherry",
		capabilities: NO_START_CAPABILITIES,
		inheritsParentContext: false,
		async start(request) {
			const text = textPrompt(request.prompt);
			if (request.signal.aborted) throw new Error("cherry subagent: the request was aborted before startup");
			const local = new AbortController();
			const onHostAbort = () => {
				local.abort();
			};
			request.signal.addEventListener("abort", onHostAbort, { once: true });
			let outcome;
			let failure;
			const attempt = deps.run({
				text,
				cwd: request.cwd,
				label: request.label,
				signal: local.signal
			}).then((settled) => {
				outcome = settled;
				return settled;
			}, (error) => {
				failure = error instanceof Error ? error : new Error(String(error));
				throw failure;
			});
			const stopped = attempt.then(() => void 0, () => void 0);
			return externalRunHandle({
				id: randomUUID(),
				result: settleRunResult({
					attempt: async () => toSubagentResult(await attempt),
					collectOutput: () => outcome === void 0 ? [] : textBlocks(outcome.text),
					collectDiagnostic: () => outcome === void 0 ? failure?.message : outcome.diagnostic,
					cancelled: () => local.signal.aborted,
					signal: request.signal,
					onAbort: onHostAbort
				}),
				signal: request.signal,
				onAbort: onHostAbort,
				requestCancel: () => {
					local.abort();
				},
				teardown: () => stopped
			});
		}
	};
}
/**
* Which desktop one delegation lands on: the matching route's override, else the
* configured default.
*
* ONE function for both faces — the runner (`runSubagentDelegation`) and the
* model-facing tool, which reports the device it is about to use. Two spellings
* of "which device" would let the tool tell the model `A` while the run lands on
* `B`, and the model's follow-up (`cherry_sessions` needs a device) would then
* read the wrong desktop.
*
* @param target - the configured default target.
* @param routes - the declared routes, in precedence order.
* @param cwd - the child's resolved directory (the routing key).
* @returns the device id this delegation will address.
*/
function resolveTargetDevice(target, routes, cwd) {
	return matchRoute(routes, cwd)?.device ?? target.device;
}
/** The largest delay `setTimeout` honours; above it Node fires after ~24.8 days. */
const TIMER_CEILING_MS = 2147483647;
/**
* Read one optional non-blank string field, recording a problem when it is unusable.
*
* @param path - the config path to name in a problem. Defaults to `key`; a route
*   field passes its full path (`routes[0].device`) so the page highlights the
*   entry that is wrong rather than a name that occurs in several places.
*/
function optionalText(raw, key, problems, path = key) {
	const value = raw[key];
	if (value === void 0) return void 0;
	if (typeof value !== "string") {
		problems.push({
			code: "not-string",
			field: path,
			received: shapeName(value)
		});
		return;
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		problems.push({
			code: "empty",
			field: path
		});
		return;
	}
	return trimmed;
}
/**
* Read the optional `defaultModel` pair (#426).
*
* A PAIR or nothing: `{modelId}` alone would resolve to a config the runner
* cannot send and the page cannot show honestly, so the missing half is a
* problem by name rather than a silently dropped field.
*/
function defaultModelOf(raw, problems) {
	const value = raw["defaultModel"];
	if (value === void 0) return void 0;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		problems.push({
			code: "not-object",
			field: "defaultModel",
			received: shapeName(value)
		});
		return;
	}
	const pair = value;
	const modelId = optionalText(pair, "modelId", problems, "defaultModel.modelId");
	const providerId = optionalText(pair, "providerId", problems, "defaultModel.providerId");
	if (modelId === void 0 && providerId === void 0) {
		problems.push({
			code: "model-pair-incomplete",
			field: "defaultModel"
		});
		return;
	}
	if (modelId === void 0 || providerId === void 0) {
		if (modelId === void 0 && pair["modelId"] === void 0 && providerId !== void 0) problems.push({
			code: "model-pair-incomplete",
			field: "defaultModel"
		});
		else if (providerId === void 0 && pair["providerId"] === void 0 && modelId !== void 0) problems.push({
			code: "model-pair-incomplete",
			field: "defaultModel"
		});
		return;
	}
	return {
		modelId,
		providerId
	};
}
/** Read one optional integer in a closed range, recording a problem when it is unusable. */
function optionalInteger(raw, key, problems, range) {
	const value = raw[key];
	if (value === void 0) return void 0;
	if (typeof value !== "number" || !Number.isInteger(value) || value < range.min || value > range.max) {
		problems.push({
			code: "out-of-range",
			field: key,
			min: range.min,
			max: range.max,
			received: shapeName(value)
		});
		return;
	}
	return value;
}
/** `typeof` → the member of {@link ReceivedShape} it names. Total over the eight. */
const TYPEOF_SHAPES = {
	string: "string",
	number: "number",
	boolean: "boolean",
	object: "object",
	undefined: "undefined",
	function: "function",
	symbol: "symbol",
	bigint: "bigint"
};
/**
* The shape a config value arrived as, for a value-free problem.
*
* Never the VALUE: these problems ride the HTTP face and end up in a log line,
* and a config field can hold anything an operator pasted. `array` and `null`
* are special-cased because `typeof` answers `object` for both, and the
* distinction is the whole message ("an array where an object belongs").
*/
function shapeName(value) {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number" && !Number.isFinite(value)) return String(value);
	return TYPEOF_SHAPES[typeof value];
}
/** Validate the route table, recording a problem per unusable entry. */
function routesOf(raw, problems) {
	const value = raw["routes"];
	if (value === void 0) return [];
	if (!Array.isArray(value)) {
		problems.push({
			code: "not-array",
			field: "routes",
			received: shapeName(value)
		});
		return [];
	}
	const routes = [];
	value.forEach((entry, index) => {
		const at = `routes[${index}]`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			problems.push({
				code: "not-object",
				field: at,
				received: shapeName(entry)
			});
			return;
		}
		const record = entry;
		const prefix = typeof record["cwdPrefix"] === "string" ? record["cwdPrefix"].trim() : "";
		if (prefix.length === 0) {
			problems.push({
				code: "route-cwd-prefix",
				field: `${at}.cwdPrefix`
			});
			return;
		}
		if (normalizeRoutePath(prefix).endsWith(sep)) {
			problems.push({
				code: "route-cwd-prefix-root",
				field: `${at}.cwdPrefix`
			});
			return;
		}
		if (!isAbsolute(prefix)) {
			problems.push({
				code: "route-cwd-prefix-relative",
				field: `${at}.cwdPrefix`
			});
			return;
		}
		const device = optionalText(record, "device", problems, `${at}.device`);
		const workspaceId = optionalText(record, "workspaceId", problems, `${at}.workspaceId`);
		routes.push({
			cwdPrefix: prefix,
			...device === void 0 ? {} : { device },
			...workspaceId === void 0 ? {} : { workspaceId }
		});
	});
	return routes;
}
/**
* Resolve the operator's `subagent` config into the decision the assembly acts on.
*
* Validation is exhaustive rather than fail-fast: the answer is one `failed`
* state whose reason lists EVERY unusable field, because an operator fixing a
* config one reload per mistake is the outcome a first-error-wins validator
* produces.
*
* @param raw - the `subagent` config value, exactly as the host handed it over.
* @returns `disabled`, `invalid` with the problems, or `ready` with the defaults applied.
*/
function resolveSubagentConfig(raw) {
	if (raw === void 0 || raw === null) return { kind: "disabled" };
	if (typeof raw !== "object" || Array.isArray(raw)) return {
		kind: "invalid",
		problems: [{
			code: "not-object",
			field: "subagent",
			received: shapeName(raw)
		}]
	};
	const record = raw;
	const problems = [];
	const enabled = record["enabled"];
	if (enabled !== void 0 && typeof enabled !== "boolean") problems.push({
		code: "not-boolean",
		field: "enabled",
		received: shapeName(enabled)
	});
	if (enabled !== true) return problems.length > 0 ? {
		kind: "invalid",
		problems
	} : { kind: "disabled" };
	const providerName = optionalText(record, "providerName", problems) ?? "cherry";
	const toolName = optionalText(record, "toolName", problems) ?? "cherry_subagent";
	const device = optionalText(record, "device", problems);
	const agentId = optionalText(record, "agentId", problems);
	const workspaceId = optionalText(record, "workspaceId", problems);
	const workspaceKind = record["workspaceKind"];
	if (workspaceKind !== void 0 && workspaceKind !== "system") problems.push({
		code: "enum",
		field: "workspaceKind",
		allowed: ["system"],
		received: shapeName(workspaceKind)
	});
	const cwdModeValue = record["cwdMode"];
	if (cwdModeValue === "shared") problems.push({
		code: "cwd-mode-unimplemented",
		field: "cwdMode"
	});
	else if (cwdModeValue !== void 0 && cwdModeValue !== "isolated") problems.push({
		code: "enum",
		field: "cwdMode",
		allowed: ["isolated"],
		received: shapeName(cwdModeValue)
	});
	const timeoutMs = optionalInteger(record, "timeoutMs", problems, {
		min: 0,
		max: TIMER_CEILING_MS
	});
	const maxInteractionAbandons = optionalInteger(record, "maxInteractionAbandons", problems, {
		min: 1,
		max: Number.MAX_SAFE_INTEGER
	});
	const revision = optionalInteger(record, "revision", problems, {
		min: 0,
		max: Number.MAX_SAFE_INTEGER
	});
	const routes = routesOf(record, problems);
	const defaultModel = defaultModelOf(record, problems);
	if (device === void 0 && record["device"] === void 0) problems.push({
		code: "missing",
		field: "device"
	});
	if (agentId === void 0 && record["agentId"] === void 0) problems.push({
		code: "missing",
		field: "agentId"
	});
	if (workspaceId !== void 0 && workspaceKind === "system") problems.push({
		code: "exclusive",
		field: "workspaceId",
		other: "workspaceKind"
	});
	else if (workspaceId === void 0 && workspaceKind !== "system") problems.push({
		code: "missing",
		field: "workspaceId"
	});
	if (problems.length > 0) return {
		kind: "invalid",
		problems
	};
	return {
		kind: "ready",
		config: {
			providerName,
			toolName,
			target: {
				device,
				agentId,
				workspace: workspaceId === void 0 ? { kind: "system" } : { workspaceId }
			},
			cwdMode: cwdModeValue === "shared" ? "shared" : "isolated",
			routes,
			timeoutMs: timeoutMs ?? 18e5,
			maxInteractionAbandons: maxInteractionAbandons ?? 8,
			revision: revision ?? 0,
			...defaultModel === void 0 ? {} : { defaultModel }
		}
	};
}
/**
* Whether two resolutions are the SAME decision.
*
* Compared as JSON, which is sound here and only here: {@link resolveSubagentConfig}
* is the sole producer of these objects and builds `config` in ONE object
* literal, so equal values always serialize identically. A second producer, or a
* field whose insertion order varies, would break the comparison silently —
* which is why this note is part of the contract rather than a remark about a
* helper.
*
* Its one caller is the settings page's "restart required" flag (#233): a saved
* document whose decision differs from the one this apply resolved is a change
* that has not taken effect, while one that matches needs no restart. Saying
* "restart to apply" unconditionally would be a lie in the case that matters
* most — the operator who saved, restarted, and is now looking at the page.
*/
function sameSubagentResolution(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}
//#endregion
//#region src/contentGate.ts
/**
* One process-wide gate over externalized-content ASSEMBLY (issue #39).
*
* WHY THIS EXISTS. `MAX_EXTERNALIZED_BYTES` caps ONE `{ref}` at 32 MiB, and a
* walk holds its content at roughly 3× its size while it assembles it (decoded
* slices, their concatenation, the decoded string). That product is per ref, so
* before this gate the process peak was `3 × 32 MiB × (refs being assembled at
* once)` — and nothing in the engine bounded how many independent tool calls
* could be assembling one. Four concurrent `cherry_read`s over fat sessions
* could put ~384 MiB of transient buffers in flight with no number anywhere
* saying so.
*
* The gate makes that number explicit: at most `limit` refs are being assembled
* at any instant, so the peak is `limit × 3 × 32 MiB` worst case (4 → 384 MiB),
* and in ordinary traffic `limit × 3 × (declared size)` — usually a few MiB.
* It bounds the COUNT, not the bytes: a byte budget would be tighter, but it
* would have to reserve each ref's DECLARED size (optimistic: a peer may serve
* more) or its cap when the size is unusable (serializing everything behind one
* slot). The count is what the official client gates on
* (`REMOTE_READ_CACHE_POLICY.concurrency = 4`), and it is honest about what it
* does not bound.
*
* FIFO: a waiter is admitted in arrival order, so a long walk cannot starve the
* calls behind it beyond one slot's work. The slot is handed DIRECTLY from the
* releasing holder to the next waiter (`#active` does not move), so a fresh
* caller cannot slip in through the fast path between the two.
*
* THE DEADLINE BOUNDARY — chosen explicitly, not half-done (the #21 lesson):
*
*  - **While QUEUED the caller's budget is honoured**: a wait that has not been
*    admitted by its instant gives up (`ContentGateTimeoutError`) and is removed
*    from the queue, so it neither starts a walk it could not finish nor gets
*    admitted later by a slot nobody can use.
*  - **After admission the deadline is RE-CHECKED** before the slot is handed
*    over: a slot that arrives too late is passed on, never spent.
*  - **Once the walk is RUNNING it is never interrupted here.** Its per-slice
*    requests are clamped by the transport to the same deadline (issue #21), so
*    a running walk stops at its next request — the interruption lives where
*    the I/O is, not here. Doing both would leave "cancelled but still reading"
*    as a state nobody can reason about.
*/
var ContentGateTimeoutError = class extends Error {
	/** The gate's concurrency limit, for the caller's own report. */
	limit;
	constructor(limit) {
		super(`content-read gate (limit ${String(limit)}): the answer's time budget ran out while waiting for a slot; the externalized content was not read`);
		this.name = "ContentGateTimeoutError";
		this.limit = limit;
		Object.setPrototypeOf(this, new.target.prototype);
	}
};
var ContentReadGate = class {
	/** Maximum refs assembled at once (always ≥ 1). */
	limit;
	/** Slots currently held. Exposed for assertions and future diagnostics. */
	#active = 0;
	/** Admitted-in-arrival-order waiters; each entry keeps its slot on resolve. */
	#queue = [];
	/**
	* The clock, injectable so the admission re-check's race window — a slot that
	* frees AFTER the deadline but BEFORE the queued waiter's timer runs — can be
	* driven deterministically in a unit test. Production never passes one.
	*/
	#now;
	constructor(limit, now = () => performance.now()) {
		this.limit = Math.max(1, Math.floor(limit));
		this.#now = now;
	}
	/** Slots currently held, for tests and diagnostics. */
	get active() {
		return this.#active;
	}
	/**
	* Takes one slot and resolves with its release. The release is IDEMPOTENT: a
	* caller that releases twice (a `finally` plus a defensive path) must not free
	* two slots.
	*
	* `deadline` is an absolute instant on `performance.now()`'s clock, or
	* undefined for "wait as long as it takes" (`cherry_read` and the list tools
	* have no budget of their own; their caller's own timeout applies).
	*/
	async acquire(deadline) {
		if (deadline !== void 0 && this.#now() >= deadline) throw new ContentGateTimeoutError(this.limit);
		if (this.#active < this.limit) {
			this.#active += 1;
			return this.#releaseOnce();
		}
		return await new Promise((resolve, reject) => {
			let settled = false;
			const grant = () => {
				if (settled) return;
				settled = true;
				if (timer !== void 0) clearTimeout(timer);
				if (deadline !== void 0 && this.#now() >= deadline) {
					this.#handOff();
					reject(new ContentGateTimeoutError(this.limit));
					return;
				}
				resolve(this.#releaseOnce());
			};
			const timer = deadline === void 0 ? void 0 : setTimeout(() => {
				if (settled) return;
				settled = true;
				const index = this.#queue.indexOf(grant);
				if (index >= 0) this.#queue.splice(index, 1);
				reject(new ContentGateTimeoutError(this.limit));
			}, Math.max(1, deadline - this.#now()));
			this.#queue.push(grant);
		});
	}
	/** The idempotent release handed to one admitted caller. */
	#releaseOnce() {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#handOff();
		};
	}
	/**
	* Passes this slot to the next waiter, or frees it when the queue is empty.
	* `#active` moves ONLY in the second case: a transfer is not a release plus an
	* admission, so nothing can be admitted through the fast path in between.
	*/
	#handOff() {
		const next = this.#queue.shift();
		if (next === void 0) {
			this.#active -= 1;
			return;
		}
		next();
	}
};
//#endregion
//#region src/imageSniff.ts
/**
* Identify a raster image from its own first bytes (#396).
*
* The peer types an attachment from its NAME, so a file with no extension — or
* one whose extension the desktop does not map — arrives as
* `application/octet-stream` even when the bytes are a perfectly good PNG. The
* image face used to take that label at its word and drop the picture silently.
*
* This reads a prefix and nothing else: no decode, no pixel validation, no
* allocation beyond the slice it was handed. A format it does not know is
* `undefined`, which callers must treat as "no claim", never as "not an image".
*
* The list is deliberately short — the formats a desktop actually uploads and a
* host store accepts. Adding one is a line here plus a case in the unit test.
*/
function imageMediaTypeFromHeader(bytes) {
	if (startsWith(bytes, 0, [
		137,
		80,
		78,
		71,
		13,
		10,
		26,
		10
	])) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
	if (startsWith(bytes, 0, [
		71,
		73,
		70,
		56
	]) && bytes.length >= 6 && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97) return "image/gif";
	if (startsWith(bytes, 0, [
		82,
		73,
		70,
		70
	]) && startsWith(bytes, 8, [
		87,
		69,
		66,
		80
	])) return "image/webp";
	if (startsWith(bytes, 0, [66, 77])) return "image/bmp";
}
function startsWith(bytes, at, magic) {
	if (bytes.length < at + magic.length) return false;
	for (let index = 0; index < magic.length; index += 1) if (bytes[at + index] !== magic[index]) return false;
	return true;
}
//#endregion
//#region src/tools.ts
/** `provider_unavailable`-shaped: lowercase words separated by underscores. */
const REASON_CODE_SHAPE = /^[a-z][a-z0-9_]{1,63}$/;
/**
* Projects the wire's `failure` object (present on `status: 'error'` messages)
* into {@link CherryReadFailure}, or `undefined` when there is none.
*
* Deliberately tolerant of a malformed payload: a peer that sends
* `failure: { retryable: false }` with no nested record still yields a usable
* verdict (`reasonCode: 'unknown'`, empty message) instead of failing the whole
* read — the message's TEXT is already in hand, and losing it over a metadata
* field would trade the content for the annotation. A degenerate object
* (`{}`, `[]`) projects the same way: the peer DID attach a verdict, just an
* empty one, and saying so is more honest than reporting "no verdict". Only an
* ABSENT or non-object `failure` yields `undefined`.
*/
function projectMessageFailure(raw) {
	const failure = raw["failure"];
	if (typeof failure !== "object" || failure === null) return void 0;
	const record = failure;
	const nested = record["failure"];
	const rawReason = (typeof nested === "object" && nested !== null ? nested : {})["reasonCode"];
	const reasonCode = typeof rawReason === "string" && REASON_CODE_SHAPE.test(rawReason) ? rawReason : "unknown";
	const rawMessage = record["message"];
	return {
		reasonCode,
		retryable: record["retryable"] === true,
		message: truncateErrorMessage(typeof rawMessage === "string" ? rawMessage : "")
	};
}
/** The four terminal execution statuses the waiter predicate covers. */
const TERMINAL_EXECUTION_STATUSES = [
	"completed",
	"failed",
	"cancelled",
	"interrupted"
];
/** The protocol's single-page hard cap, used only as the pre-hello ceiling. */
const PAGE_ITEMS_FALLBACK = 100;
/**
* The page this bridge asks for when the peer's hello advertised
* `agentMessageSummariesVersion: 1` (issue #105).
*
* WHY IT IS NOT {@link LIST_PAGE_CLAMP} (16): that clamp is metadata-BLIND. It
* exists because `AgentMessage` carries `partIds` — up to 4,096 entries of
* schema-capped ids each — so a count-only peer can answer a page the 65,536-byte
* record cannot hold and the transport kills the connection (`defaults.ts`).
* What `partsMode: 'paged'` returns is `AgentMessageSummary`: identity,
* revision, role, status and optional usage/model/failure, and NO `partIds`.
*
* WHY THE PAGE BOUND IS THE PEER'S, NOT OURS: the ONLY verified advertiser of
* the capability (desktop 2.1.8) budgets the ACCUMULATED page — `pageOf`
* prefix-truncates at `PAGE_ITEM_BYTES` = 62,279 bytes and `queryPage` re-asks
* at a halved limit, so its reply records stay under `recordBytes` = 65,536
* whatever our `limit` says, answering with a SHORT page + `nextCursor` (the
* shape our walk already tolerates) instead of a killed link. The single-item
* `RESOURCE_EXHAUSTED {ITEM_TOO_LARGE, retryable: false}` refusal is the
* exception arm, and a schema-valid summary row cannot reach it: measured
* against the 0.7.0 schema, the worst row (ids at 256 units, `model` fields at
* 2,048 chars each, 32 `costs` entries, `failure` refined to ≤4,096 bytes) is
* ≈37 KB — under the 62,279 budget, so the refusal exists for full
* `partIds`-bearing rows, not summaries.
*
* 100 is the protocol's own `pageItems` cap, i.e. the ceiling a walk can use at
* all: `#aggregate` still intersects this with the peer's NEGOTIATED
* `pageItems`, so a peer advertising less keeps its size. Residual exposure —
* a hypothetical peer advertising the capability WITHOUT a page budget —
* contains no verified desktop (≤2.1.7 never advertises and keeps the clamp),
* the same "pragmatic, not provable" class `defaults.ts` already scopes.
*
* The PARTS walk keeps {@link PARTS_LIST_PAGE_CLAMP} unconditionally: nothing
* in protocol 0.7.0 proves `agent.parts.list` is byte-aware, and a part is the
* fattest item there is.
*/
const MESSAGE_SUMMARIES_PAGE_ITEMS = PAGE_ITEMS_FALLBACK;
/** The largest MESSAGE aggregate a caller may ask for; the per-page clamp still applies. */
const MAX_AGGREGATE_LIMIT = 1e3;
/**
* How many models the settings page's picker asks for (#426).
*
* A dropdown shows a shortlist; asking for the whole catalogue would page a
* list a human cannot scan, and the page still offers manual entry for the rest.
* Deliberately NOT `MAX_AGGREGATE_LIMIT`: the picker's bound is about what fits
* on a screen, not about the protocol's ceiling.
*/
const SUBAGENT_MODEL_PICKER_PAGE = 100;
/**
* The aggregate `limit` bound as TEXT, for the five parameter descriptions.
*
* The host's enforced parameter-schema subset has no `minimum`/`maximum` (issue
* #219), so the numbers a caller needs live in the description — the part a
* model actually reads — while {@link aggregateLimit} is what enforces them: it
* CLAMPS, which is why the sentence says clamped rather than refused. ONE
* sentence for all five faces so the bounds cannot drift apart.
*/
const AGGREGATE_LIMIT_BOUNDS = `(default ${PAGE_ITEMS_FALLBACK}, min 1, max ${MAX_AGGREGATE_LIMIT}; values outside that range are clamped)`;
/**
* MESSAGE CEILING for the terminal/timeout/idle aggregate (issue #3).
*
* These three results are answers to a WAIT, not listings: the caller asked
* "what did my run produce?" and the walk exists to find the run's own
* messages. Reading the session's whole history to answer that was the field
* defect — a 459-message session meant 29+ `agent.messages.list` pages plus
* every part of every message, i.e. 118-124 s of round trips AFTER the
* deadline had already elapsed.
*
* 20 is not a guess about how much history a caller might like: one run
* persists a user message and an assistant message (a pair), and the peer's
* `listSessionMessages` walks NEWEST-FIRST, so the walk reaches the run's own
* messages FIRST. Ten runs' worth of slack is therefore already an order of
* magnitude more than the walk needs to see the current one.
*
* Truncation is SURFACED (`messagesTruncated` + reason + stop-point token),
* never silent: a caller that really wants the deeper history re-waits, or
* hands the stop-point token to `cherry_read` as `messagesResumeCursor` and
* keeps walking the older history with that tool's own `limit`.
*/
const TERMINAL_AGGREGATE_MESSAGES = 20;
/**
* BYTE BUDGET for a MESSAGE aggregate, applied to the PROJECTED messages (each
* one after `#projectMessage`, measured with `JSON.stringify`'s length as a
* cheap approximation of its wire cost). Shared by the terminal/timeout/idle
* aggregates and by `cherry_read` — one budget, one vocabulary (issue #29).
*
* The message ceiling alone does not bound the RESULT: one message can carry
* hundreds of parts, each an externalized `{ref}` resolved through a separate
* `agent.content.read`. The field report's aggregate was 13 MB across 459
* messages, and a result that size does not survive the MCP boundary at all
* ("value is not lossless JSON") — the caller loses the verdict along with the
* content. 256 KiB is a deliberate fraction of a tool result: enough for a
* long reply plus its reasoning, small enough to stay well inside the limit.
*
* WHY `cherry_read` REUSES IT RATHER THAN GETTING ITS OWN (issue #29). The
* read face is a batch history tool, so a LARGER budget would read more per
* call — but the constraint that failed in the field is the MCP output
* boundary, and it does not care which tool produced the oversized answer: a
* `cherry_read(limit: 1000)` over a fat session produced tens of megabytes
* after paying for every round trip first. A SECOND value would also mean two
* answers to "how big may one aggregate be?", drifting apart silently, on two
* faces that already share the reason vocabulary. What differs between them is
* the MESSAGE CEILING, not the byte cost of one message. The read face's own
* way to ask for more is the RESUME TOKEN: each stop is surfaced with one, and
* handing it back walks the older history from there at the same budget.
*
* THE NEWEST MESSAGE IS ALWAYS WHOLE. The budget is checked only AFTER a
* message's projection completes, and the first message is always taken before
* any check runs — it is the run's own reply, and on `cherry_read` it is the
* one message a caller asking "what is the latest?" cannot do without.
*/
const AGGREGATE_BYTES = 262144;
/**
* What a caller whose terminal aggregate could not be assembled should do.
*
* The assembly failure is a CONTENT problem (an unverifiable `{ref}`, a part
* walk the peer would not terminate, a message list that moved under us), not
* a verdict on the run: the run's status is already known and is still true.
* Saying so — and naming the route that rebuilds the content without a wait —
* is what keeps the caller from re-running a command whose outcome is settled.
*/
const AGGREGATE_FAILED_GUIDANCE = "content assembly failed; the run verdict stands — use cherry_read to fetch the messages";
/** One `agent.content.read` slice is capped at the protocol's `remoteLimits.contentBytes`. */
const CONTENT_READ_MAX_BYTES = 24576;
/**
* CIRCUIT-BREAKER for the parts walk (a local policy bound, NOT a protocol
* limit — the protocol caps nothing at 1000 parts). A message's parts are read
* to COMPLETION, so this exists only to stop a peer that never terminates its
* pagination. Tripping it is SURFACED (`partsTruncated` + `partsResumeCursor`),
* never silent, so a caller can always tell a complete part list from a
* circuit-broken one. Injectable for tests.
*/
const DEFAULT_PARTS_SAFETY_BOUND = 1e4;
/**
* PAGE-COUNT BACKSTOP for every aggregate walk, alongside the item ceiling.
*
* The item ceiling alone cannot stop a peer that answers `items: []` with a
* non-null `nextCursor`: the item count never grows, so a bound expressed only
* in items is never reached. Runs of empty pages are a peer fault handled
* directly ({@link MAX_CONSECUTIVE_EMPTY_PAGES}); this is the backstop against
* every other non-terminating shape, and a walk that hits it FAILS rather than
* returning a partial (or empty) result as though it were complete.
*/
const MAX_AGGREGATE_PAGES = 1e4;
/**
* The `agent.messages.list` request for ONE message walk, and the page size to
* ask for — the ONE place the paged-summaries dialect is decided (issue #105).
*
* THE INVARIANT: `partsMode` is sent ONLY to a peer whose own hello advertised
* `agentMessageSummariesVersion: 1`. 0.5.0's params schema — what every desktop
* through 2.1.7 ships — is a STRICT object with no such key, so sending it
* there is a protocol violation, not a wasted field. Both message-walk faces
* (`cherry_read` and the terminal/timeout/idle aggregate) come through HERE for
* the same reason the resume token has one helper: two call sites spelling the
* dialect would eventually disagree about which peer may hear it.
*
* With the capability, the page size is {@link MESSAGE_SUMMARIES_PAGE_ITEMS} —
* summary rows are metadata, so the byte-safe clamp no longer bounds anything
* they can carry. Without it, the clamp stays exactly as it was: the
* count-paged peer still returns `partIds`-bearing rows.
*/
function messageListRequest(connection) {
	if (connection.limits.messageSummaries === 1) return {
		params: { partsMode: "paged" },
		maxPerPage: MESSAGE_SUMMARIES_PAGE_ITEMS
	};
	return {
		params: {},
		maxPerPage: 16
	};
}
/** Token prefix for a peer page position; the one `#aggregate` can send back. */
const RESUME_CURSOR_PREFIX = "cursor:";
/** Token prefix for "strictly older than this message id". */
const RESUME_ANCHOR_PREFIX = "after:";
/**
* PAGE-COUNT BOUND on the scan an `after:` token performs (issue #26).
*
* Derivation. An anchor is only ever emitted for a message this bridge
* RETURNED, and the largest message walk here collects at most
* {@link MAX_AGGREGATE_LIMIT} messages, so an anchor is at most 1000 messages
* deep AT THE MOMENT IT IS EMITTED. The scan asks for a FULL page
* ({@link LIST_PAGE_CLAMP} items against any peer whose negotiated `pageItems`
* is at or above it), so reaching that depth costs at most 1000 / 16 = 63
* pages. A peer negotiating BELOW the clamp pages smaller and needs more — the
* floor is the clamp for every desktop build we support, and the clamp is also
* what our byte-safe page budget asks for.
*
* The slack between 63 and 500 covers two things that GROW the distance: every
* message appended since the token was emitted adds one item of scan distance
* (the scan starts at the newest end, so a busy session pushes the anchor
* further away, not closer), and a pinned-list walk legally serves empty pages
* that advance the cursor without advancing position. A scan that has still not
* met its anchor after 500 pages is a session this tool should not chase, and it
* fails LOUDLY rather than truncating a walk that never really started.
*/
const MAX_ANCHOR_SCAN_PAGES = 500;
/** The device id separator inside every engine cache key (neither id may hold NUL). */
const CACHE_KEY_SEPARATOR = "\0";
/**
* CAP on each engine cache, PER DEVICE (v0.1.3 UltraReview P3-1).
*
* The three session caches ({@link CherryToolEngine.#revisionCache},
* `#executionCache`, `#interactionCache`) are keyed by device + session (+
* interaction), and before this bound they were cleared ONLY on
* `cherry_unpair`: a long-lived process accumulated one entry per session and
* per interaction card it had ever seen, for every device it ever talked to,
* with nothing to release it. 256 is chosen as "far above any live working
* set, far below anything that matters in memory":
*
*  - a single device's realistic working set is a handful of sessions and a few
*    cards — the MCP caller drives one session at a time in practice;
*  - 256 entries of short strings is tens of kilobytes per cache per device, so
*    even a fleet of devices keeps the maps trivial;
*  - eviction is CHEAP because every value is DERIVED state the desktop still
*    holds authoritatively (`agent.sessions.get`, `agent.interactions.list`).
*    An evicted entry costs one round trip on next use — the same cost a cold
*    process pays — and can never cost CORRECTNESS: eviction removes the
*    snapshot, so the next use re-queries instead of trusting it.
*
* The bound is per DEVICE rather than global so one busy desktop cannot evict
* a quiet one's snapshots: the caches describe pairings, and a device's
* snapshots are useless to every other device.
*
* INJECTABLE for tests (`cacheEntriesPerDevice`), because the production value
* needs 257 live sessions before it evicts and a loopback test should not.
*/
const CACHE_ENTRIES_PER_DEVICE = 256;
/**
* CAP on ONE cached parts page, in bytes (issue #15) — measured the same cheap
* way {@link AGGREGATE_BYTES} measures a message, with
* `JSON.stringify(page.items).length`, i.e. the same wire-cost proxy.
*
* What an entry holds is a message's part RECORDS: ids, kinds, and either an
* inline text body (up to the peer's 4,096-character `INLINE_TEXT_LIMIT` per
* part) or a `{ref}` — never the resolved text, which is re-fetched and
* re-verified on every read. That is the whole point of caching the list result
* rather than the projection.
*
* Note what this does NOT bound: an entry is the AGGREGATED page, i.e. EVERY
* part record of one message, and {@link DEFAULT_PARTS_SAFETY_BOUND} lets a
* parts walk collect up to 10,000 of them. Ten thousand inline bodies at 4,096
* characters is ~40 MB, far ABOVE this cap — so the bound is not decorative.
* It bites on exactly the message a cache can least afford to hold: one whose
* records alone would evict everything else for nothing (the `{ref}` byte
* payload is not what is being cached). That it rarely bites for ordinary
* history is an expectation, not a measurement.
*
* It stays as the guard it is: the protocol bounds neither a part's inline text
* nor a message's part count, so an entry that did outgrow the device budget on
* its own would evict every other message — a cache that thrashes on the one
* entry it cannot afford to lose. An over-cap entry is simply walked FRESH on
* every read: correct, and the same cost a cold process pays.
*
* INJECTABLE for tests (`messageCacheEntryBytes`), because no loopback fixture
* should have to allocate a megabyte to prove the bound.
*/
const MESSAGE_CACHE_ENTRY_BYTES = 1048576;
/**
* BYTE BUDGET for ONE DEVICE's parts-page cache, across every session that
* device served (issue #15).
*
* Derivation: it equals {@link MAX_EXTERNALIZED_BYTES}, the 32 MiB the official
* client and this bridge already accept as the ceiling for a single `{ref}` —
* the largest piece of content the read path will ever assemble. An entry is
* the AGGREGATED part-record list (inline text included, `{ref}` payload
* excluded), so this is far more headroom than ordinary history needs; it is
* chosen to be a bound that never forces churn on ordinary traffic, not a
* memory claim of its own.
*
* PER DEVICE, not global, for the same reason the session caches are: the
* cached lists describe one peer, and a busy desktop must not evict a quiet
* one's.
*
* Eviction is FIFO (`Map` insertion order, oldest first) — the policy
* {@link CherryToolEngine.#remember} documents, and for the same reason: an
* evicted entry costs one re-walk from a peer that still holds the message
* authoritatively, never a wrong answer.
*
* INJECTABLE for tests (`messageCacheBytesPerDevice`), because a test cannot
* drive 32 MiB honestly.
*/
const MESSAGE_CACHE_BYTES_PER_DEVICE = 33554432;
/** Whether two `attachments[]` arguments name the same local files, verbatim. */
function sameSendAttachmentRequests(a, b) {
	if (a.length !== b.length) return false;
	return a.every((item, index) => item.path === b[index].path && item.filename === b[index].filename && item.mediaType === b[index].mediaType);
}
/**
* How many command bodies the engine remembers PER DEVICE, keyed by the
* CALLER-SUPPLIED `commandId` (issues #115, #118).
*
* Why a memory exists at all: a command's recovery path is RECEIPT. A reply
* lost on the wire is answered by re-sending the ORIGINAL body under the
* original id, and the desktop's ledger replays the recorded outcome. That
* promise was impossible for `cherry_send`, whose body carries a DERIVED field
* (`expectedIdleRevision`) that moves with every successful send: the retry
* quoted a fresh baseline, the body differed from the recorded one, and the peer
* answered IDEMPOTENCY_CONFLICT — on the one path where the caller cannot tell
* what already landed. So the engine remembers the EXACT body it emitted, per
* (device, caller id, method), and a same-id retry replays it verbatim. The
* same defect had a harder shape in `cherry_respond` / `cherry_cancel` (issue
* #118): their DERIVED fields were re-derived, and the retry usually met a
* pre-check (`unknown-interaction`, `no-active-execution`) before the body was
* ever compared — the memory is consulted before those, which is why it holds
* the whole issued body rather than a way to rebuild one.
*
* What an entry holds is one short body: a session id, the caller's text (at
* most the protocol's 32,768 characters, pre-validated before it is ever
* stored), one revision string — or, for respond/cancel, the interaction's
* staleness triple / the execution to abort, plus the caller-owned arguments
* the fingerprint compares. 128 is "more than any live retry window needs,
* small enough to be trivial": a caller retries a handful of command ids around
* a lost reply, and each is recoverable while it stays in this FIFO.
* Eviction costs a REQUEST, never correctness — an evicted id has NO entry, so
* a same-id retry re-derives a fresh baseline. For a SEND the re-derived body
* reaches the peer, which refuses the differing body exactly as it would
* without this memory; for a RESPOND or CANCEL the retry usually dies earlier,
* at the LOCAL pre-checks (`unknown-interaction`, `no-active-execution`,
* `execution-mismatch`) — the pre-fix failure mode, which names real state.
*
* PER DEVICE, like every engine cache: the id is the caller's, but the peer
* that settled it is not, and a second desktop must never be sent a body minted
* against the first.
*
* INJECTABLE for tests (`commandBodyEntriesPerDevice`), because the production
* value needs 129 live command ids before it evicts.
*/
const COMMAND_BODY_ENTRIES_PER_DEVICE = 128;
/**
* The three command methods whose bodies the engine remembers (see
* {@link COMMAND_BODY_ENTRIES_PER_DEVICE}).
*
* Named once, because they are used twice each by design: as the remembered
* entry's `method`, and as the method the entry is compared against on lookup.
* Spelling them at both ends is how a lookup could start matching the wrong
* tool without any type noticing.
*/
const SEND_METHOD = "agent.messages.send";
const RESPOND_METHOD = "agent.interactions.respond";
const CANCEL_METHOD = "agent.executions.cancel";
/**
* EMPTY-PAGE RUN limit for every aggregate walk. The desktop's pinned-list walk
* legally answers ONE empty page with an advancing cursor (the pin→entity
* section transition, `{items: [], nextCursor: 'entity:'}`), so a single empty
* page is not a fault; a run of them is, and fails the walk.
*
* THREE, not one: the transition happens at most once per walk upstream, and
* the margin keeps the walk working if a future peer chains section transitions
* — while any bounded number still ends a peer that answers empty pages forever
* (the `MAX_AGGREGATE_PAGES` backstop remains the last resort).
*/
const MAX_CONSECUTIVE_EMPTY_PAGES = 3;
/**
* CIRCUIT-BREAKER for one `{ref}`'s content walk, used only when the ref
* carries no usable `byteLength`. The ref's declared length normally derives
* the bound exactly; this is the fallback for a malformed ref, and exceeding it
* FAILS the read rather than returning a partial (unverifiable) content.
*/
const DEFAULT_CONTENT_SLICE_BOUND = 4096;
/**
* ABSOLUTE ceiling on one `{ref}`'s content, in bytes — the same 32 MiB the
* official Cherry Studio client applies (`remoteContent.ts`).
*
* The walk's slice budget derives from the length the REF DECLARES, so without
* an absolute ceiling a peer declaring 4 GiB makes this client issue ~170,000
* `agent.content.read` round trips before it reaches `eof` — a read that cannot
* finish in any caller's patience, and one the caller has no way to stop. The
* cap is a refusal to attempt that walk, not a proof about the content: content
* the desktop really does externalize never approaches it, and a part above it
* degrades to `unavailable` exactly like any other part this client will not
* read.
*
* PER REF, NOT PER CALL — the memory contract (issue #7). The cap bounds ONE
* ref, and a walk holds its content at roughly THREE times its size while
* assembling it (the decoded slices, their concatenation, and the decoded
* string — see {@link CherryToolEngine.#readExternalized}). An aggregate that
* reads refs sequentially pays that peak one ref at a time; when several
* partition reads are in flight at once (independent tool calls, not this
* engine's own walk), the peak multiplies by the number of in-flight reads.
* A process-wide gate over that product is deliberately NOT here; callers
* that issued the concurrency are the ones that know its size.
*/
const MAX_EXTERNALIZED_BYTES = 33554432;
/**
* How many `{ref}` contents may be assembled AT ONCE, process-wide (issue #39).
*
* {@link MAX_EXTERNALIZED_BYTES} bounds one ref and one ref's assembly peaks at
* ~3× its size, so without this number the process peak was that product times
* however many independent tool calls happened to be reading. The gate makes it
* a product of two stated constants: 4 × 3 × 32 MiB = 384 MiB worst case, and
* in ordinary traffic 4 × 3 × (the declared size).
*
* 4 is the official client's read-concurrency policy
* (`REMOTE_READ_CACHE_POLICY.concurrency`), not a measurement of this plugin:
* it keeps a burst of independent reads flowing without letting them multiply
* the transient buffers without bound. It is injectable, but NOT a config key —
* like the content-rate tier, a second knob is deferred until a field report
* needs one.
*/
const DEFAULT_CONTENT_READ_CONCURRENCY = 4;
/**
* How many `agent.content.read` slices ONE content may have in flight (issue
* #329) — the official mobile client's `downloadWindow`
* (`remoteDownloads.ts`: `downloadChunkBytes = 24_576`, `downloadWindow = 8`).
*
* The peer's offsets are opaque, so a window can only be filled by prediction:
* the first slice is asked for alone, and a run of FULL contiguous slices then
* fixes the stride. Eight is 2× under the desktop's content allowance (512/s
* against our 256/s tier), so the window changes latency, never pacing: each
* request still takes its own admission.
*/
const CONTENT_READ_WINDOW = 8;
/** The protocol's `agent.messages.send.text` ceiling, pre-validated tool-side. */
const TEXT_MAX_LENGTH = MESSAGE_TEXT_MAX_CHARS;
/** The default wait window, in ms (spec §3.6). A default, never a cap. */
const DEFAULT_WAIT_TIMEOUT_MS = 12e4;
/** The smallest meaningful timeout: below this the wait is a snapshot read. */
const MIN_WAIT_TIMEOUT_MS = 1;
/**
* The wait window as TEXT, shared by `cherry_send` and `cherry_wait` (issue
* #219: the host's parameter subset has no `minimum`, and the floor is a CLAMP
* in {@link waitTimeout}, not a refusal).
*/
const WAIT_TIMEOUT_DESCRIPTION = `How long to wait, in ms (default ${DEFAULT_WAIT_TIMEOUT_MS}; a value below ${MIN_WAIT_TIMEOUT_MS} is raised to ${MIN_WAIT_TIMEOUT_MS}). A default, not a cap.`;
/**
* How much EXTRA time a wait ANSWER may spend assembling its content, at most
* (issue #21). The effective tail is the caller's own window, CLAMPED to
* [{@link WAIT_ANSWER_TAIL_FLOOR_MS}, this]: one more window, never less than 1 s
* and never more than 15 s.
*
* WHY THE ANSWER NEEDS A BUDGET OF ITS OWN. The wait window bounds how long the
* RUN may take, not how long reading its history may take. That read (the
* bounded message walk: `agent.messages.list`, one `agent.parts.list` per
* message, one `agent.content.read` walk per externalized part) happens AFTER
* the window elapses, and before #21 it had no time bound at all: since #12 a
* read whose link dies waits up to `transportRetryWaitMs` (5 s) for a reconnect
* before replaying, so a flapping link let each of the walk's ~30 requests
* absorb that wait — the 1 s timeout of the field report could answer ~150 s
* later, exactly the shape #3 fixed.
*
* WHY 15 s. The walk is already bounded to 20 messages and 256 KiB, so a healthy
* assembly is a handful of round trips. The worst SINGLE item inside it is one
* max-size (32 MiB) `{ref}`, which at the content tier's 24 KiB slices is ~1,365
* sequential reads — single-digit seconds on a LAN, and the only way one ref
* approaches this bound. 15 s covers that plus the rest of the walk, and stays a
* small absolute cost for the shortest useful windows (1 s → ≤2 s total).
*
* WHY THE WINDOW RATHER THAN THE CONSTANT ALONE. The tail is a fraction of the
* patience the caller stated: a caller who asked for 5 s is not served by a
* 15 s tail, and one who asked for 120 s is not served by 120 s more. One more
* window is the honest reading of "the answer costs about what the wait did".
*/
const WAIT_ANSWER_TAIL_MS = 15e3;
/**
* The LEAST extra time a wait answer may spend assembling its content (issue
* #21) — one second, whatever window the caller chose.
*
* The window alone is not enough as a budget, because the tool's window has a
* floor of 1 ms ({@link MIN_WAIT_TIMEOUT_MS}): `cherry_wait(timeoutMs: 1)` is a
* legal "give me a snapshot now", and a 1 ms answer budget would return the stub
* receipt for a run whose reply is one round trip away. One second is far more
* than a healthy assembly needs (the walk is bounded to 20 messages) and is
* small next to any window a caller actually waits on, so the floor never
* extends a real answer — it only rescues a degenerate one.
*/
const WAIT_ANSWER_TAIL_FLOOR_MS = 1e3;
/**
* The ONE instant a wait ANSWER may still be assembling content (issue #21).
*
* Built from the caller's own window, so every face of the answer — the session
* snapshot, the message walk, each message's parts walk, each `{ref}` content
* walk, and the transport layer's reconnect waits — is bounded by the same
* clock. Passing an absolute instant (rather than a duration) is what makes
* that possible: each layer derives its own remaining time when it is about to
* wait, so time already spent is charged exactly once and no layer can reset
* the budget.
*
* The clock is `performance.now()` — MONOTONIC, the same one the waiter's own
* deadline uses. A wall clock can be stepped by the system, which would either
* expire the answer instantly or extend it by the jump.
*
* WHEN IT EXPIRES, the walk STOPS and reports `'deadline'`; it does not throw.
* The content already read is exactly what the answer is for (spec §3.6:
* 超时非失败, return the partial content plus a cursor), so a spent budget
* degrades the answer to what it has — with a stop-point token — rather than
* throwing that away. The one exception is the message snapshot itself: without
* it there is no walk to stop, and the caller gets the stub receipt.
*/
var AssemblyDeadline = class {
	/** The absolute instant, on `performance.now()`'s clock. */
	instant;
	constructor(startedAt, windowMs) {
		const tail = Math.min(Math.max(windowMs, WAIT_ANSWER_TAIL_FLOOR_MS), WAIT_ANSWER_TAIL_MS);
		this.instant = Number.isFinite(startedAt + windowMs) ? startedAt + windowMs + tail : startedAt + tail;
	}
	/** Whether the budget is spent (a deadline exactly now counts as spent). */
	expired() {
		return performance.now() >= this.instant;
	}
};
/**
* The window the ANSWER gets, which is deliberately not always the window the
* WAIT gets.
*
* For every finite `timeoutMs` the two are the same — the answer may spend one
* bounded tail past the caller's patience, and that is the whole `AssemblyDeadline`
* design. `timeoutMs: 0` is the one case where they must differ: SUB-42 makes it
* "no wall-clock bound on the WAIT", a decision about how long a parent is
* willing to wait for a child, and it says nothing about how long a CONTENT
* read may take. An unbounded assembly would be a different promise — one no
* caller asked for and no link can honour.
*
* @param timeoutMs - the wait window; `Infinity` means unbounded.
* @returns the finite window the answer's assembly is budgeted with.
*/
function answerWindowFor(timeoutMs) {
	return Number.isFinite(timeoutMs) ? timeoutMs : WAIT_ANSWER_TAIL_MS;
}
/**
* POLL CADENCE for the waiter loop.
*
* The waiter rides the subscriptions layer's event buffer, which exposes a
* cursor-gated `waitFor` rather than a predicate hook, so the run is judged by
* re-reading the projection after each wake. This constant only bounds how long
* a wait may sit between two judgement passes when the peer has gone quiet, so
* a missed wake degrades into a slightly late answer instead of a hang. It is
* injectable for tests.
*/
const DEFAULT_WAIT_POLL_MS = 25;
/**
* What a caller whose wait lost its event stream should do next.
*
* Reached only when the re-ensure itself could not be completed, so the run's
* outcome genuinely cannot be observed from here. The instruction names the two
* routes that DO work — the read face does not depend on the subscription, and
* a later `cherry_wait` rebuilds one from scratch — because "subscription lost"
* without a next step is a dead end for the caller.
*/
const SUBSCRIPTION_LOST_GUIDANCE = "the session's event subscription was lost mid-wait and could not be re-established; the run's outcome is unknowable from this wait. Read the session with cherry_read (it does not need a subscription), or call cherry_wait again to rebuild the subscription from a fresh baseline";
/**
* Which dimension an answer came from, for the one status both dimensions spell.
*
* `interrupted` is an EXECUTION terminal (the run stopped) and a COMMAND
* RECEIPT (the command's outcome is undecided, so no run may exist at all). The
* status alone cannot say which, and the two need opposite sentences, so the
* SHAPE decides: `method` names the command that was interrupted, and no
* execution answer carries one — a run terminal answers with `session` / `text`
* / `cursor` instead (#250).
*/
function isCommandReceipt(answer) {
	return typeof answer["method"] === "string";
}
function isRecord$1(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
* The peer's own failure classification on an `execution.updated` payload.
*
* `error` is schema-optional and its `reason` is a closed enum, so a payload
* without a usable reason answers `undefined` rather than a placeholder: "the
* peer said why" and "the peer did not" are different facts, and a caller
* branches on exactly that difference. Only `reason` and `message` are kept —
* `details` and `failure` are opaque blobs the protocol leaves unconstrained,
* and they must never reach a model's context (issue #231, SUB-53).
*
* @param payload - one `execution.updated` payload.
* @returns the classification, when the peer sent one.
*/
function executionErrorOf(payload) {
	const error = payload["error"];
	if (!isRecord$1(error)) return void 0;
	const reason = optionalString(error["reason"]);
	if (reason === void 0) return void 0;
	const message = optionalString(error["message"]);
	return message === void 0 ? { reason } : {
		reason,
		message
	};
}
/**
* The phrase this hint leaves behind, so applying it twice reads once.
*/
const PEER_REFUSAL_FINAL_MARK = "retrying the same request cannot help";
/**
* The recovery advice a PERMANENT peer refusal grows — `RESOURCE_EXHAUSTED`
* carrying `details.retryable === false`, which is the desktop's per-item byte
* budget (`PAGE_ITEM_BYTES` = 62,279; `details.kind` is `ITEM_TOO_LARGE` with
* `itemBytes` / `budgetBytes`), issue #105.
*
* WHY THE WARNING HAS TO BE ADDED: the official client marks every
* `RESOURCE_EXHAUSTED` RETRYABLE and re-asks at the same page size on an
* exponential backoff, so a byte-budget refusal never converges — and the
* condition really is permanent: the same item over the same budget will be
* over it again. A caller (or a model reading the error) that retries learns
* nothing but spends the peer's rate window.
*
* The sentence is deliberately narrower than the reason: only the
* `retryable === false` shape grows it. Every other `RESOURCE_EXHAUSTED` —
* the upload window, the subscription cap, a legacy refusal with no `details` —
* keeps its own text, because some of those ARE worth a later retry.
*
* Like {@link withIdempotencyHint} this EXTENDS `message` only: the reason, the
* structured `data` and the {@link JsonRpcRequestError} identity stay the
* peer's, so branching callers see exactly what it sent.
*/
function withPeerRefusalHint(error) {
	if (!(error instanceof JsonRpcRequestError)) return error;
	if (failureReason(error) !== "RESOURCE_EXHAUSTED") return error;
	const data = error.data;
	if (!isRecord$1(data) || !isRecord$1(data["details"]) || data["details"]["retryable"] !== false) return error;
	if (error.message.includes(PEER_REFUSAL_FINAL_MARK)) return error;
	const kind = optionalString(data["details"]["kind"]);
	const cause = kind === "ITEM_TOO_LARGE" ? "an ITEM_TOO_LARGE page item over its byte budget" : "the same item";
	const tail = kind === "ITEM_TOO_LARGE" ? "the item ITSELF exceeds the peer’s per-item budget, so no page size or request shape can fetch it (nor the items behind it — upstream #21951)" : "ask for FEWER items per page (a smaller `limit`), which is the only change that can fit the budget";
	error.message = `${error.message} — the peer marked this refusal permanent (\`details.retryable: false\`: ${cause}); retrying the same request cannot help — ${tail}`;
	return error;
}
/**
* One `{ref}`'s content could not be TRUSTED: the bytes served do not match the
* digest the ref advertises (or there was no digest to check against).
*
* A class rather than a message, because the callers act on the difference: a
* single unreadable part degrades to `unavailable` (see
* {@link CherryToolEngine} `#projectPart`), while an integrity failure must
* fail the WHOLE read — content that cannot be verified must never be reported
* as though it were complete. Matching on message text would break silently the
* first time the wording changed.
*/
var ContentIntegrityError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "ContentIntegrityError";
	}
};
/**
* The byte ceiling of ONE read was crossed (#307).
*
* A plain `Error` for the text face — the degradable class — but its own type so
* the IMAGE face can tell "this image does not fit the per-call budget" (the
* part keeps its metadata with `imagesOmitted: 'cap'`) from a peer that would
* not serve the bytes (`unavailable`). The two look identical on the wire; only
* the caller's budget differs, and swallowing that distinction would make a cap
* stop read as a failure.
*/
var ContentByteCapError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "ContentByteCapError";
	}
};
/**
* Why one part's text is missing, as the `unavailable` field reports it.
*
* The peer's own reason is preferred (`NOT_FOUND`, `RESOURCE_EXHAUSTED`, ...)
* because it is the actionable half; an error with no protocol reason falls
* back to its message. Bounded so a peer-echoed string cannot inflate a tool
* result.
*/
function unavailableReason(error) {
	const reason = failureReason(error);
	if (reason !== void 0) return reason;
	return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}
/**
* The §6 recovery advice appended to the peer's `IDEMPOTENCY_CONFLICT`.
*
* The peer refused a `commandId` that is already in its ledger under a
* DIFFERENT body. That is not a transient failure and must never be retried
* as-is: the id is the identity of the command, so re-sending the changed body
* under it will be refused forever. The recovery is to REGENERATE the id for
* the new body (or re-send the ORIGINAL body to replay the original outcome).
*/
const IDEMPOTENCY_HINT = "the peer already recorded this commandId with a different body; regenerate the commandId for a retry whose parameters changed — never reuse an id with a different body (re-send the ORIGINAL body to replay the original receipt).";
/**
* The peer's own wording for `IDEMPOTENCY_CONFLICT` (its `agentHandlers` throws
* exactly this), used when the ENGINE is the one that knows the body differs —
* a caller-supplied `commandId` it has already emitted with other arguments
* (issue #115).
*
* The refusal is LOCAL because the outcome is already decided: the peer's ledger
* holds the recorded body, so a forwarded body would come back as this same
* conflict, one round trip later, at the cost of a wire call that can never
* succeed. Reusing the sentence keeps ONE vocabulary for one condition; callers
* (and the existing conflict tests) match on the prefix.
*/
const COMMAND_BODY_DIFFERS_MESSAGE = "Command body differs from the recorded command";
/**
* The JSON-RPC error code the transport reserves for protocol failures (the
* server answers every peer-refused request with it). Used for the LOCAL
* {@link COMMAND_BODY_DIFFERS_MESSAGE} refusal so it is the same currency a
* forwarded one would have been: a `JsonRpcRequestError` carrying
* `{reason: 'IDEMPOTENCY_CONFLICT'}`, distinguishable only by the fact that no
* request was ever sent.
*
* A LOCAL twin of the literal `src/rpc/jsonRpcClient.ts` documents in its own
* `JsonRpcRequestError` docblock: that module exports no code constant, and
* adding one only to name this number would widen the published surface for it.
*/
const JSON_RPC_PROTOCOL_ERROR_CODE = 1e3;
/**
* The LOCAL {@link COMMAND_BODY_DIFFERS_MESSAGE} refusal — the peer's own
* reason and sentence, wrapped with the same hints a forwarded conflict earns,
* and never sent anywhere.
*
* ONE constructor for every command that remembers its body (send, respond,
* cancel): the caller must not have to learn a second vocabulary for one
* condition, and a test matches the prefix `Command body differs` whichever
* tool produced it.
*/
function commandBodyDiffers() {
	const conflict = new JsonRpcRequestError(JSON_RPC_PROTOCOL_ERROR_CODE, COMMAND_BODY_DIFFERS_MESSAGE, {
		reason: "IDEMPOTENCY_CONFLICT",
		message: COMMAND_BODY_DIFFERS_MESSAGE
	});
	withRateLimitHint(withIdempotencyHint(conflict));
	return conflict;
}
/**
* DEEP structural equality, for the caller-owned half of a remembered command
* body (issue #118).
*
* `cherry_respond`'s `response.answers` is a RECORD: two callers sending the
* same answers in a different KEY ORDER are sending the SAME answer, and a
* plain `!==` (or a JSON string comparison) would refuse the retry as a
* different body — turning the receipt recovery into a local conflict on the
* exact shapes it exists for. Arrays stay ORDERED: `questions` is a list, and
* reordering it really is a different value.
*
* Deliberately small: the values compared here are tool arguments decoded from
* JSON, so only JSON's two container kinds, the primitives, and `undefined`
* (an omitted optional argument) need to be understood.
*/
function sameCommandValue(left, right) {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right)) return false;
		if (left.length !== right.length) return false;
		return left.every((value, index) => sameCommandValue(value, right[index]));
	}
	if (isRecord$1(left) && isRecord$1(right)) {
		const leftKeys = Object.keys(left);
		if (leftKeys.length !== Object.keys(right).length) return false;
		return leftKeys.every((key) => Object.hasOwn(right, key) && sameCommandValue(left[key], right[key]));
	}
	return false;
}
/**
* Passes a command failure through UNCHANGED, except that `IDEMPOTENCY_CONFLICT`
* gets {@link IDEMPOTENCY_HINT} appended to its message.
*
* The error object itself is NOT replaced: the reason, the structured `data`
* and the {@link JsonRpcRequestError} identity all survive, so a caller that
* branches on the reason (and the existing suites that assert it) see exactly
* what the peer sent. Only `message` — the human-readable half — is extended.
* Mutating in place is deliberate: a re-wrap would cost the prototype and with
* it every `instanceof` check downstream.
*/
function withIdempotencyHint(error) {
	if (!(error instanceof Error)) return error;
	if (failureReason(error) !== "IDEMPOTENCY_CONFLICT") return error;
	if (error.message.includes(IDEMPOTENCY_HINT)) return error;
	error.message = `${error.message} — ${IDEMPOTENCY_HINT}`;
	return error;
}
/**
* The phrase this hint leaves behind, so applying it twice reads once. A phrase
* from the ADVICE rather than the advice itself, because the wait clause varies
* with the peer's `retryAfterMs`; matching the peer's own text would match every
* rate-limit refusal, hinted or not.
*/
const RATE_LIMIT_HINT_MARK = "refuses BEFORE dispatch";
/**
* How long a refused COMMAND was asked to wait, or undefined when the peer sent
* nothing a caller can act on.
*
* `<= 0` counts as absent rather than "retry immediately": a zero delay is
* noise in an error message, and the desktop clamps its own value to `>= 1`
* (`RemoteAccessService.ts`). CEILED so a fractional remainder is never
* reported as a delay shorter than the one the peer asked for.
*/
function rateLimitedWaitMs(error) {
	if (!(error instanceof JsonRpcRequestError)) return void 0;
	const data = error.data;
	if (!isRecord$1(data)) return void 0;
	const raw = data["retryAfterMs"];
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return void 0;
	return Math.ceil(raw);
}
/**
* The recovery advice appended to a command's `RATE_LIMITED` refusal (desktop
* >= 2.1.7; see the transport-loss section of `connection.ts`), issue #109.
*
* Two facts decide the retry and NEITHER survives the tool boundary on its own:
*
*  - **THIS attempt was not applied.** The desktop refuses BEFORE dispatch — its
*    gateway calls `remote.rpc.refuse(input, …)` INSTEAD of `receive(input)` —
*    so, unlike a reply lost on a dead link, this is a certain non-outcome.
*    That is what makes a retry safe, and it is why the SAME `commandId` may be
*    reused: nothing reached the peer's command ledger, so no
*    `IDEMPOTENCY_CONFLICT` is waiting for the retry. The sentence says THIS
*    attempt, not "the command", because an earlier attempt under the same
*    `commandId` may itself have lost its reply after dispatch: the retry advice
*    is right in that sequence too (the ledger replays the original receipt),
*    but "never landed" would be a claim about a run this error knows nothing
*    of.
*  - **How long the peer asked us to wait** — `retryAfterMs`, derived from its
*    own 1 s window and already on the error we are holding. The wait clause
*    comes BEFORE the retry blessing, so a skimming reader cannot take "safe to
*    retry" and act on it without waiting.
*
* The cause is named because at the DEFAULT pacing this refusal is unreachable:
* the desktop's counter is per SOCKET (locals inside its `run()` loop, one per
* accepted connection) and we pace 32/s shared / 256/s content against its
* 64-or-256/s shared and 512/s content lines. Seeing one at all therefore
* normally means the configured budget is above the peer's allowance — the knob
* to look at, not a transient blip — and a caller told to "retry later" without
* that pointer would keep retrying into the same wall. Only the 256/s figure is
* quoted: this refusal exists only from 2.1.7, so the older 64/s line cannot be
* the one an operator has to compare against.
*
* Like {@link withIdempotencyHint} this only ever EXTENDS `message`: the reason,
* the `data` and the `JsonRpcRequestError` identity are the peer's, and one
* command is still never replayed (the advice is for the CALLER's retry).
*/
function withRateLimitHint(error) {
	if (!(error instanceof Error)) return error;
	if (failureReason(error) !== "RATE_LIMITED") return error;
	if (error.message.includes(RATE_LIMIT_HINT_MARK)) return error;
	const waitMs = rateLimitedWaitMs(error);
	const advice = [
		"this attempt was not applied: the desktop refuses BEFORE dispatch, so nothing reached its command ledger",
		waitMs === void 0 ? "A retry is safe, and it may reuse the SAME commandId" : `Wait about ${waitMs} ms first (the peer's retryAfterMs); a retry is then safe, and it may reuse the SAME commandId`,
		"The default budget (32/s) does not come close to the desktop's allowance, so a refusal normally means `rateBudgetPerSecond` was raised too far (2.1.7+ allows 256/s shared)"
	];
	error.message = `${error.message} — ${advice.join(". ")}.`;
	return error;
}
/**
* The `statuses` filter of `cherry_tasks`, or `'invalid'` when a value is not a
* task state.
*
* An EMPTY array is `'invalid'`, not "no filter": the protocol schema requires
* at least one entry (`Too small: expected array to have >=1 items`), so
* forwarding it would spend a round trip on a request the peer refuses — and
* collapsing it to `undefined` would answer EVERY task to a caller who named
* none, the opposite of what was asked (#381 review).
*/
function statusListArgument(value) {
	if (value === void 0) return void 0;
	if (!Array.isArray(value)) return "invalid";
	const allowed = [
		"active",
		"paused",
		"completed",
		"missed"
	];
	const statuses = [];
	for (const entry of value) {
		if (typeof entry !== "string" || !allowed.includes(entry)) return "invalid";
		if (!statuses.includes(entry)) statuses.push(entry);
	}
	return statuses.length === 0 ? "invalid" : statuses;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/**
* The `hosts` argument of `cherry_devices`' write actions (issue #185): a
* non-empty list of non-empty host names, with no case-variant duplicate.
*
* Each rule is a state the store would have to interpret: an empty name can
* never match a dialed host, and two spellings of one host would make "is this
* address forgotten?" depend on which entry a comparison hit first. Values are
* TRIMMED here (the model-facing surface is where a stray space is caught);
* the archive then stores the spelling it already had for a dialed host.
*/
function hostListArgument(value) {
	if (!Array.isArray(value) || value.length === 0) return {
		error: "invalid-hosts",
		message: "`hosts` must be a non-empty array of host names"
	};
	const hosts = [];
	const seen = /* @__PURE__ */ new Set();
	for (const entry of value) {
		if (typeof entry !== "string" || entry.trim() === "") return {
			error: "invalid-hosts",
			message: "`hosts` entries must be non-empty strings"
		};
		let host = entry.trim();
		if (host.startsWith("[") && host.endsWith("]")) {
			try {
				new URL(`http://${host}/`);
			} catch {
				return {
					error: "invalid-hosts",
					message: `\`hosts\` entry "${host}" is not a valid IPv6 literal`
				};
			}
			host = host.slice(1, -1);
		}
		if (host.length > 256) return {
			error: "invalid-hosts",
			message: "`hosts` entry exceeds 256 characters"
		};
		const key = host.toLowerCase();
		if (seen.has(key)) return {
			error: "invalid-hosts",
			message: `\`hosts\` names "${host}" more than once (host names are case-insensitive)`
		};
		seen.add(key);
		hosts.push(host);
	}
	return hosts;
}
/**
* The peer's `agent.messages.send` refusal for a STALE `expectedIdleRevision`,
* in the exact shape Cherry Studio answers it: a `rejected` receipt whose
* `error` is `{reason: 'CONFLICT', message: 'Session is not idle at the
* expected revision'}` (a throw inside the handler's `startRun` guard, folded
* into a receipt by its `command()` wrapper).
*
* Deliberately NOT "any CONFLICT": two other CONFLICT refusals share the
* reason and mean something entirely different —
*
*  - "Session is busy" says a run is in flight. The revision is moot, and a
*    retry would change nothing; retrying it would spend a command per call
*    on a session that is working normally.
*  - "Execution is not active" belongs to the cancel verb, not to this one.
*
* The message match is what separates them, so this predicate keys on the
* message the peer actually sends rather than on the reason alone.
*/
function isStaleRevisionRefusal(receipt) {
	if (receipt["status"] !== "rejected") return false;
	const error = isRecord$1(receipt["error"]) ? receipt["error"] : void 0;
	if (error === void 0 || error["reason"] !== "CONFLICT") return false;
	const message = error["message"];
	return typeof message === "string" && message.includes(SEND_STALE_REVISION_MESSAGE);
}
/** The peer's exact wire文案 for a stale admission baseline (see above). */
const SEND_STALE_REVISION_MESSAGE = "not idle at the expected revision";
function requiredString(args, key) {
	const value = args[key];
	if (typeof value !== "string" || value === "") throw new Error(`cherry tools: "${key}" is required and must be a non-empty string`);
	return value;
}
const SEND_IMAGE_MEDIA_TYPES = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif"
};
/** Default media type by extension; the peer validates the final value. */
function mediaTypeForFilename(filename) {
	return SEND_IMAGE_MEDIA_TYPES[extname(filename).toLowerCase()] ?? "application/octet-stream";
}
/** Parses `attachments[]` before any filesystem or wire work. */
function parseSendAttachments(value) {
	if (value === void 0) return {
		ok: true,
		value: []
	};
	if (!Array.isArray(value)) return {
		ok: false,
		verdict: {
			error: "attachments-invalid",
			message: "`attachments` must be an array of objects."
		}
	};
	const parsed = [];
	for (let index = 0; index < value.length; index += 1) {
		const item = value[index];
		if (!isRecord$1(item)) return {
			ok: false,
			verdict: {
				error: "attachments-invalid",
				index,
				message: `attachments[${index}] must be an object with a "path" string.`
			}
		};
		const path = optionalString(item["path"]);
		if (path === void 0 || path.trim().length === 0) return {
			ok: false,
			verdict: {
				error: "attachments-invalid",
				index,
				message: `attachments[${index}].path must be a non-empty string.`
			}
		};
		const filename = optionalString(item["filename"]);
		const mediaType = optionalString(item["mediaType"]);
		parsed.push({
			path,
			...filename === void 0 ? {} : { filename },
			...mediaType === void 0 ? {} : { mediaType }
		});
	}
	return {
		ok: true,
		value: parsed
	};
}
/** Whether a remembered body's attachment list is exactly the caller's ids. */
function sameAttachmentIds(value, ids) {
	if (value === void 0) return ids.length === 0;
	if (!Array.isArray(value) || value.length !== ids.length) return false;
	return value.every((item, index) => isRecord$1(item) && item["uploadId"] === ids[index]);
}
/**
* The `reason` an upload failure reports: a code the PEER stated, or the one
* LOCAL fact the vocabulary carries (`LINK_LOST`).
*
* The reader is deliberately by TYPE, not by shape (#339). While it duck-typed
* `error['code']`, a local I/O errno travelled to callers as if the peer had
* said it — falsifying this field's meaning and #334's "the only reason of
* ours". A refused upload is {@link UploadRefusedError}; a lost link is
* {@link UploadInterruptedError}.
*/
function uploadFailureReason(error) {
	if (error instanceof UploadRefusedError) return error.code;
	if (error instanceof UploadInterruptedError) return error.code;
}
/** The route gate's refusal when no provider/model pair can be read. */
const IMAGE_ROUTE_UNRESOLVED = "cannot read images from this session: the current model route could not be resolved";
/**
* A media type that claims nothing about the bytes (#396).
*
* `undefined` is the peer saying nothing; `application/octet-stream` is the
* desktop's answer for a filename it could not map — which is exactly the case
* a picture with no extension lands in. Every other type is a claim that the
* bytes are something else, and believing it is what keeps a `cherry_read` from
* spending a content read on every PDF and text file in the history.
*/
function isUnlabelled(mediaType) {
	return mediaType === void 0 || mediaType === "application/octet-stream";
}
/**
* A `{ref}`'s DECLARED byte length when it is a finite number, else `undefined`.
*
* The declaration is the peer's own claim and is only ever used to bound a walk
* (or to refuse one before it starts); the bytes actually read are the honest
* measure. One helper, so the text pre-flight and the verified walk cannot drift
* apart on what "usable" means.
*/
function declaredRefBytes(ref) {
	const value = Number(ref["byteLength"]);
	return Number.isFinite(value) ? value : void 0;
}
/** One text block: the tool result the model reads. */
function textBlock(text) {
	return [{
		type: "text",
		text
	}];
}
/** The read tools' canonical output contract: whatever the tool declared. */
const FREE_OUTPUT_SCHEMA = {
	type: "object",
	additionalProperties: true
};
/** A generous, honest renderer: the model gets the whole aggregated value as JSON. */
function jsonRender(_args, value) {
	return textBlock(JSON.stringify(value, null, 2));
}
/** One saved-image record as an image block, when every field is present. */
function imageBlockOf(image) {
	if (!isRecord$1(image)) return void 0;
	if (typeof image["attachmentId"] !== "string" || typeof image["mediaType"] !== "string" || typeof image["bytes"] !== "number" || typeof image["width"] !== "number" || typeof image["height"] !== "number") return;
	return {
		type: "image",
		attachment: {
			attachmentId: image["attachmentId"],
			mediaType: image["mediaType"],
			bytes: image["bytes"],
			width: image["width"],
			height: image["height"],
			...typeof image["name"] === "string" ? { name: image["name"] } : {}
		}
	};
}
/**
* `cherry_read`'s renderer: the snapshot as ONE text block (the established
* shape every caller and test already reads), then one image block per part
* that carries `image` (#307).
*
* The snapshot's JSON stays INTACT — including each part's `image` metadata —
* so a consumer that only reads text loses nothing, and the model additionally
* receives the pixels beside it. Images follow newest-message-first part order,
* the same order the walk projects them in.
*/
function readRender(_args, value) {
	const blocks = textBlock(JSON.stringify(value, null, 2));
	if (!isRecord$1(value) || !Array.isArray(value["messages"])) return blocks;
	for (const message of value["messages"]) {
		if (!isRecord$1(message) || !Array.isArray(message["parts"])) continue;
		for (const part of message["parts"]) {
			if (!isRecord$1(part)) continue;
			const block = imageBlockOf(part["image"]);
			if (block !== void 0) blocks.push(block);
		}
	}
	return blocks;
}
/**
* `cherry_agents`'s renderer: the listing as ONE text block, then an image
* block per agent whose `avatarImage` is a saved attachment.
*/
function agentsRender(_args, value) {
	const blocks = textBlock(JSON.stringify(value, null, 2));
	if (!isRecord$1(value) || !Array.isArray(value["items"])) return blocks;
	for (const item of value["items"]) {
		if (!isRecord$1(item)) continue;
		const block = imageBlockOf(item["avatarImage"]);
		if (block !== void 0) blocks.push(block);
	}
	return blocks;
}
/**
* The 14 `cherry_*` tool names, in the family's documented order.
*
* This is what {@link registerCherryTools} REGISTERS, and nothing else: the
* contract suite asserts the two sets against each other in both directions. The
* list the SCOPE subsystem governs is the wider {@link cherryScopeToolNames}
* — the sixteen here plus the experimental delegation tool, which is registered
* by the subagent subsystem instead. Keeping the two apart is what lets each
* statement stay true.
*
* `src/index.ts` hands the SCOPE list to the scope host as `names`, which is
* where the visibility `deny` sets and the dispatch guard's scope come from. The
* diagnostics face does NOT read either list — its scope segment reports the
* live scope state, not a constant.
*
* {@link CherryToolEngine.definitions()} still spells each name inside its own
* declaration — that literal is what the host registry receives — so the two
* CAN drift. The contract suite's bidirectional-difference assertion is the
* interceptor: a tool added, renamed or dropped on either side turns red
* instead of leaving the published list silently wrong.
*/
const CHERRY_TOOL_NAMES = [
	"cherry_devices",
	"cherry_agents",
	"cherry_workspaces",
	"cherry_models",
	"cherry_sessions",
	"cherry_read",
	"cherry_events",
	"cherry_create",
	"cherry_send",
	"cherry_wait",
	"cherry_interactions",
	"cherry_tasks",
	"cherry_respond",
	"cherry_cancel",
	"cherry_pair",
	"cherry_unpair"
];
/**
* Every tool name the SCOPE subsystem governs — the sixteen above plus the
* experimental delegation tool, whose name the operator can rename.
*
* Two lists rather than one, because they answer different questions:
* {@link CHERRY_TOOL_NAMES} is "what `registerCherryTools` registers", which the
* contract suite asserts in both directions, while this one is "what an operator
* can be excluded from". The subagent tool is registered by the SUBAGENT
* subsystem, not by `registerCherryTools` — it exists only while an experimental
* switch is on — so folding it into the first list would make that bidirectional
* assertion describe a registration that never happens.
*
* Scope governs **by name**, not by ownership: the family tools and the
* delegation tool are all in the same included registry, and the scope host's
* per-agent `set` uses this list for both. That is why the delegation tool
* defaults to `cherry_subagent`: an operator who excludes a workspace from the
* bridge is not offered a way around it by the experiment.
*
* A FUNCTION rather than a constant because `subagent.toolName` is configurable
* (SUB-04): the assembly builds this list from the name the config resolved, so
* the governed set and the registered tool cannot drift apart when an operator
* renames the tool.
*
* @param toolName - the delegation tool's registered name.
* @returns the names the scope subsystem hides and guards.
*/
function cherryScopeToolNames(toolName = CHERRY_SUBAGENT_TOOL_DEFAULT) {
	return [...CHERRY_TOOL_NAMES, toolName];
}
/**
* The same registration, with the ENGINE it built handed back.
*
* Exists for TESTS: the engine's memory bookkeeping (the remembered command
* bodies, the bounds they obey) is private to it on purpose, and the only
* honest way to pin "bounded" and "dropped with the device" is to observe it
* through this one seam instead of inferring it from retry outcomes that are
* identical for an evicted entry and for one that never existed.
*
* Both this function and `export class CherryToolEngine` are SHIPPED names
* (`src` is published on purpose, see AGENTS.md → Build facts), so they are a
* compatibility commitment — which is why this seam is kept minimal.
*/
function registerCherryToolsWithEngine(ctx, deps, options = {}, shared = void 0, registry) {
	const engine = shared ?? new CherryToolEngine(deps, options);
	const definitions = engine.definitions();
	const disposers = [];
	try {
		for (const definition of definitions) disposers.push(registry.register(definition));
	} catch (error) {
		for (const dispose of disposers.reverse()) try {
			dispose();
		} catch {}
		throw error;
	}
	return {
		engine,
		dispose: () => {
			for (const dispose of disposers) dispose();
		}
	};
}
/**
* One tool declaration, in the exact shape the host registry consumes.
*
* This helper adds no result WRAPPER and this ticket adds no result-side
* truncation (issue #161): a tool result is the MODEL's signal, and the peer is
* the user's own Noise-authenticated desktop, so shortening the peer's
* explanation costs the caller the text it acts on. The two result-text clamps
* that DO exist are per-field product choices, not a log rule — `aggregateError`
* (`message.slice(0, 200)` in `#assemblyFailed`) and `truncateErrorMessage`'s
* 200-character diagnostics digest used by `projectMessageFailure`. The LOG
* face is where boundedness is required (`failureText` / `clipText` in `src/text.ts`);
* this ticket's sweep does not change tool output.
*/
function defineCherryTool(definition) {
	return {
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters,
		output: {
			schema: FREE_OUTPUT_SCHEMA,
			render: definition.render ?? jsonRender
		},
		execute: definition.execute
	};
}
/**
* A wait that OUR side stopped.
*
* Deliberately not one of the peer's four terminal statuses: the run did not
* end, we stopped listening to it. Encoding our own cancellation as
* `status: 'cancelled'` would tell a delegation's parent that the CHILD
* cancelled itself, which is a different fact with a different remedy. The tool
* face never passes a signal, so it can never see this — it exists for the
* subagent delegation, whose parent owns the abort (issue #231, SUB-25).
*/
var RunAbortedError = class extends Error {
	/**
	* The run the wait had attached to, when it had one.
	*
	* Carried out of the wait because the caller cancels the child on the way out
	* and the cache may not know the execution yet — a run cancelled a moment
	* after it started has an id in the RECEIPT and nothing in the stream.
	*/
	executionId;
	constructor(executionId) {
		super("the wait was aborted by the caller");
		this.name = "RunAbortedError";
		this.executionId = executionId;
	}
};
/**
* The model a NEW session may name (#421): the 2.2.5 desktop takes an optional
* `{modelId, providerId}` on `agent.sessions.create`.
*
* Two refusals happen BEFORE the wire, because both are cheaper and clearer
* here than at the peer: half a pair names no model at all, and a peer that
* never advertised `agentSessionModelSelection` takes a STRICT params object,
* so sending the key is a protocol violation rather than an ignored extra.
*
* Returns `{}` when the caller named no model — the unchanged behaviour every
* older desktop keeps.
*/
/**
* The sentence every refusal of this kind opens with. Only the remedy after it
* is per-call: creating a session and listing models want different advice, and
* two independent leads would drift into two dialects of the same verdict.
*/
function modelSelectionUnsupportedMessage(remedy) {
	return "this desktop does not advertise session model selection (needs Cherry Studio 2.2.5+); " + remedy;
}
function sessionModelArgument(args, limits) {
	const modelId = optionalString(args["modelId"]);
	const providerId = optionalString(args["providerId"]);
	if (modelId === void 0 && providerId === void 0) return {};
	if (modelId === void 0 || providerId === void 0) return {
		error: "model-pair-incomplete",
		message: `\`modelId\` and \`providerId\` must be passed together — the protocol has no half-model, and \`${modelId === void 0 ? "providerId" : "modelId"}\` alone names nothing to run on`
	};
	if (limits.modelSelection !== true) return {
		error: "model-selection-unsupported",
		message: modelSelectionUnsupportedMessage("omit `modelId`/`providerId` to create the session on its default model.")
	};
	return { model: {
		modelId,
		providerId
	} };
}
/**
* The `MODEL_UNAVAILABLE` receipt a 2.2.5 desktop answers when the chosen model
* vanished between listing and creating (#421).
*
* Surfaced with the ids the caller sent: the code says WHAT failed, the ids say
* WHICH model, and a caller that re-lists can see the pair is gone. Falling back
* to the desktop default would create a session nobody asked for.
*/
function modelUnavailableVerdict(error, model) {
	if (failureReason(error) !== "MODEL_UNAVAILABLE") return void 0;
	return {
		error: "MODEL_UNAVAILABLE",
		modelId: model.modelId,
		providerId: model.providerId,
		message: `the desktop no longer offers ${model.providerId}/${model.modelId}; list the models again and pick another`
	};
}
/**
* The six read tools — and, below them, the WHOLE sixteen-tool `cherry_*`
* family THIS CLASS defines: seven READ-ONLY tools (Task 8's six plus
* `cherry_models`), the read-only scheduled-task face (#381), six INTERACTIVE
* ones (Task 9) and two MANAGEMENT ones (Task 10), plus the registration
* framework they all share. Kept as one
* class (rather than per-face closures) so the per-session and per-device state
* the later faces add has an obvious home.
*
* SIXTEEN is the count for THIS CLASS, not for the plugin: `cherry_subagent` is
* the seventeenth governed name and is defined in `subagentTool.ts`, outside this
* class. Keep the two numbers apart — the family list in
* {@link CHERRY_TOOL_NAMES} and the governed list in {@link cherryScopeToolNames}
* are asserted against each other, and a header that counts one as the other
* describes a list the code below does not build.
*/
var CherryToolEngine = class {
	#deps;
	/**
	* Circuit-breaker for the parts walk. A LOCAL policy value, injectable so a
	* test can drive the bound low enough to prove that tripping it SURFACES
	* rather than silently truncating.
	*/
	#partsSafetyBound;
	/** Externalized-content byte ceiling, injectable for the reason above. */
	#externalizedByteCap;
	/** Poll cadence for the interactive waiters (see `DEFAULT_WAIT_POLL_MS`). */
	#waitPollMs;
	/**
	* The subscription cache's latest IDLE revision per `<deviceId>\0<sessionId>`
	* — the source of `agent.messages.send`'s `expectedIdleRevision` (spec §4.2).
	* A cold cache is baselined from `agent.sessions.get`, so the value sent is
	* always one the peer itself reported.
	*
	* The DEVICE component is load-bearing: this engine is one instance shared by
	* every device in the pool, while a session id belongs to a peer. See
	* {@link CherryToolEngine.#cacheKey}.
	*/
	#revisionCache = /* @__PURE__ */ new Map();
	/**
	* The subscription cache's current ACTIVE execution per `<deviceId>\0
	* <sessionId>` — ONE source shared by `cherry_cancel`'s `expectedExecutionId`
	* and `cherry_respond`'s staleness triple, so the two can never disagree
	* about what is running. Device-scoped for the same reason as
	* {@link CherryToolEngine.#revisionCache}: execution ids are the peer's, and
	* a bare-sessionId key would let one desktop name another's run.
	*/
	#executionCache = /* @__PURE__ */ new Map();
	/**
	* The subscription cache's interaction snapshots, keyed `<deviceId>\0<sessionId>\0
	* <interactionId>`: the `expectedRevision`/`expectedExecutionId`/
	* `inputDigest` triple `cherry_respond` sends.
	*
	* AUTHORITY (adjudicated): `agent.interactions.list` is the AUTHORITATIVE
	* source for respond-eligibility snapshots — it is the peer's persisted,
	* four-state view, and it is the path that makes a card the peer never
	* streamed answerable at all. The real-time `interaction.updated` stream is
	* an ACCELERATOR/FRESHENER: it refreshes this cache without a round trip, so
	* the common case answers instantly, but nothing here may treat "not
	* streamed" as "not answerable". {@link CherryToolEngine.#interactionSnapshot}
	* implements exactly that order: fold the stream in first, then fall back to
	* ONE list query.
	*/
	#interactionCache = /* @__PURE__ */ new Map();
	/**
	* The per-device cap on EACH of the three caches above.
	*
	* COUNTS, not bytes, and that is deliberate: every value here is a handful of
	* short strings the peer itself reported (a revision, an execution id, an
	* interaction triple), so the memory per entry is bounded by the protocol's
	* own field sizes rather than by anything this engine decides. A count cap is
	* therefore a real bound on the maps, not a proxy for one, and it needs no
	* bookkeeping to stay true.
	*/
	#cacheEntriesPerDevice;
	/**
	* One cached parts page's size ceiling and the device's whole byte budget
	* (issue #15) — see {@link MESSAGE_CACHE_ENTRY_BYTES} and
	* {@link MESSAGE_CACHE_BYTES_PER_DEVICE}. Both injected, so the bounds are
	* policy rather than magic numbers scattered through the store below.
	*/
	#messageCacheEntryBytes;
	#messageCacheBytesPerDevice;
	/**
	* The process-wide gate over `{ref}` assembly (issue #39) — one slot per ref
	* being read, shared by every tool call and every device this engine serves.
	*/
	#contentGate;
	/**
	* Content reads IN FLIGHT, keyed by the request they answer (#365).
	*
	* Two callers can ask for the same `{ref}` in the same step — two
	* `cherry_read` calls over one session is a legal thing for a model to do —
	* and without this each of them paginated the same 24 KiB slices again. A
	* second caller now waits for the read already running instead. It is a
	* de-duplicator, NOT a cache: the entry is dropped the moment the read
	* settles, so a later read re-walks and re-certifies (see
	* {@link CherryToolEngine.#readExternalized}).
	*
	* The value is the DECODED TEXT, not the bytes, and the outer key is the
	* CONNECTION, not the device id (#367). Text because the decode belongs
	* inside the gate's slot — see {@link CherryToolEngine.#walkExternalized} —
	* and because a string is immutable, so a joiner cannot alter what another
	* caller is about to read. The connection because a PATCH that changes the
	* address or `enabled` — and a forget or a remember — EVICTS the pooled one:
	* a walk on the old socket must not answer a caller dialing the new one.
	*/
	#contentWalks = /* @__PURE__ */ new WeakMap();
	/**
	* Connections whose peer refused the `agent.tasks.*` probe (#381).
	*
	* Keyed by the CONNECTION INSTANCE and cleared when that connection goes
	* offline: the latch is per connection GENERATION (ADR-0001 rule 2), and a
	* reconnect does NOT build a new object — `connectionFor` is a pool and
	* `#tryEstablish` recurses on the same instance — so the reset has to be
	* explicit (see `#watchConnection`). A WeakSet, because a dropped connection
	* must not be kept alive by the answer it once gave.
	*/
	#tasksUnsupported = /* @__PURE__ */ new WeakSet();
	/**
	* Methods answered `-32601` (never registered) on a connection. Kept apart
	* from `#tasksUnsupported`: `-32601` is a fact about ONE method, not the
	* whole `agent.tasks.*` face, and a desktop may serve only part of it.
	*/
	#tasksMissingMethods = /* @__PURE__ */ new WeakMap();
	/**
	* Connections already told that their operator's `defaultModel` cannot be
	* honoured (#426). ONE warn per pooled connection: a delegation loop would
	* otherwise repeat the same sentence on every run. Deliberately NOT cleared on
	* reconnect (unlike `#tasksUnsupported`, whose latch withholds a FEATURE): a
	* suppressed log line costs nothing, and clearing this one would re-warn on
	* every drop of a flapping link.
	*/
	#modelSkipWarned = /* @__PURE__ */ new WeakSet();
	/**
	* The `maxBytes` one `agent.content.read` slice asks for
	* ({@link CONTENT_READ_MAX_BYTES} in production; injectable so a test can
	* reach a walk's second slice, see `CherryToolEngineOptions`).
	*/
	#contentReadSliceBytes;
	/** Per-call image count/byte budget for `cherry_read(includeImages: true)`. */
	#readImagesPerCall;
	#readImageBytesPerCall;
	/**
	* The parts pages already walked, keyed `<deviceId>\0<messageId>`.
	*
	* WHAT IS HELD is the RESULT of `agent.parts.list` — the raw part records plus
	* the walk's verdict — NOT the projection built from it. Every face projects
	* through {@link CherryToolEngine.#projectMessage}, so a hit skips that
	* message's `agent.parts.list` walk and then runs the ordinary projection loop
	* over the cached records: every `{ref}` is still fetched and sha256-verified
	* on every read.
	*
	* THAT IS THE WHOLE ARGUMENT. A message revision fences the parts RECORDS the
	* peer serves — its own `agent.parts.list` raises `REVISION_EXPIRED` for a
	* stale `messageRevision` — and says nothing about the content store behind a
	* `{ref}`. Caching the PROJECTION would therefore serve text the peer has
	* since corrupted, turning a `ContentIntegrityError` into a confident answer.
	* Caching the RECORDS re-resolves the content on every hit, so the integrity
	* guarantee is untouched and the staleness class is exactly the peer's own,
	* with no new one. The trade-off is stated rather than hidden: externalized
	* content still costs its `agent.content.read` walk on every read (the 2.1.6
	* common case); what the cache saves is the list walk.
	*
	* NEVER CACHED (each is a correctness or a permanence argument, not a memory
	* one):
	*
	*  - a row with an EMPTY revision — there is no fence to trust, so the entry
	*    could never be validated against anything;
	*  - a TRUNCATED page — the walk stopped early (the circuit breaker, or a
	*    wait answer's deadline), so the list is short. Remembering it would make
	*    a transient short walk permanent; the refusal is reason-blind;
	*  - a page above {@link MESSAGE_CACHE_ENTRY_BYTES} — walked fresh every time
	*    rather than allowed to crowd out every other message.
	*
	* EVERYTHING ELSE MAY BE HELD — including a message whose parts failed to
	* resolve. That degradation happens at PROJECTION time: the cached records
	* are still the peer's complete answer, the next read re-attempts every part,
	* and an incomplete projection is no longer a reason to forget a good list.
	*
	* BYTES, not entries: a part record carries inline text (bounded only by the
	* paste the user made) and a `{ref}` descriptor, so a count cap would bound
	* the map without bounding its memory. {@link CherryToolEngine.#deviceMessageCacheBytes}
	* carries the running total, maintained ONLY by
	* {@link CherryToolEngine.#dropCachedMessage} (every removal) and by the
	* insert/refresh arithmetic in
	* {@link CherryToolEngine.#rememberPartsPage}, so it cannot drift from the
	* map.
	*/
	#messageCache = /* @__PURE__ */ new Map();
	/**
	* The running byte total of {@link CherryToolEngine.#messageCache}, per
	* device. Kept beside the map rather than recomputed on eviction: summing a
	* device's entries on every insert would make a long session quadratic.
	* A device with no live entry has its key REMOVED (not zeroed), so the map
	* describes exactly the devices that hold cache memory.
	*/
	#deviceMessageCacheBytes = /* @__PURE__ */ new Map();
	/**
	* Connections whose state channel this engine already joined.
	*
	* `connect()` is called on EVERY tool entry point, so the watch is installed
	* from there — and this set is what makes installing it idempotent. Without
	* it every `cherry_read` would add another listener to the same connection
	* for the life of the process, and a device going offline once would fire N
	* invalidations. Keyed by the CONNECTION (not the device) so a re-built
	* connection after `evict` is watched afresh; weak so an evicted instance is
	* not pinned by bookkeeping.
	*/
	#watchedConnections = /* @__PURE__ */ new WeakSet();
	/**
	* The EXACT command body emitted for each (device, caller id, method), so a
	* lost reply can be recovered by receipt (issues #115, #118).
	*
	* Keyed `<deviceId>\0<commandId>`, exactly like every other engine cache. The
	* value is a {@link RememberedCommand}: the METHOD it was minted for, the
	* caller-owned FINGERPRINT a retry must match, and the BODY the retry
	* replays verbatim. The fingerprint is what must MATCH — a same-id call whose
	* arguments differ is not a retry of this command at all, and is refused
	* locally rather than sent. The body is what must be REPLAYED, derived
	* fields included: that is the whole point, because those fields are the ones
	* a retry cannot re-derive the same way.
	*
	* Three tools remember: `agent.messages.send` (the baseline it quoted),
	* `agent.interactions.respond` (the staleness triple) and
	* `agent.executions.cancel` (the execution it was told to abort). Two of
	* them run PRE-CHECKS before composing a body — respond's
	* `unknown-interaction`, cancel's `no-active-execution`/`execution-mismatch` —
	* and after a lost reply those pre-checks are usually the first thing the
	* retry meets, because the first attempt is what SETTLED the interaction and
	* ENDED the run. So a caller-supplied id is consulted BEFORE any derivation:
	* a remembered retry is an answer, not a fresh call.
	*
	* WHAT IS REMEMBERED: only CALLER-SUPPLIED ids. An auto-generated uuid is a
	* one-shot identity — nobody can retry it, so an entry for it is pure leak.
	* The entry is written the moment the command is ISSUED, before the reply is
	* awaited: a reply lost on the wire must not cost the only copy of the bytes
	* the peer's ledger will accept.
	*
	* Which body an id holds: the LATEST attempt issued for it — the first
	* attempt, or the self-heal's fresh-uuid retry when one ran. After a heal, a
	* same-id retry is therefore answered with the peer's conflict, deliberately:
	* replaying the ledger's rejected receipt would re-run the healed admission
	* and duplicate the run, and a conflict is the safer failure.
	*
	* Bounded FIFO, per device; dropped when the PAIRING is invalidated (unpair,
	* identity-mismatch) but KEPT across an ordinary reconnect — see
	* {@link COMMAND_BODY_ENTRIES_PER_DEVICE} and
	* {@link CherryToolEngine.#forgetDevice}.
	*/
	#commandBodies = /* @__PURE__ */ new Map();
	/** The per-device cap on {@link CherryToolEngine.#commandBodies}. */
	#commandBodyEntriesPerDevice;
	constructor(deps, options = {}) {
		this.#deps = deps;
		this.#partsSafetyBound = Math.max(1, Math.floor(options.partsSafetyBound ?? DEFAULT_PARTS_SAFETY_BOUND));
		this.#externalizedByteCap = Math.max(1, Math.floor(options.externalizedByteCap ?? MAX_EXTERNALIZED_BYTES));
		this.#waitPollMs = Math.max(1, Math.floor(options.waitPollMs ?? DEFAULT_WAIT_POLL_MS));
		this.#cacheEntriesPerDevice = Math.max(1, Math.floor(options.cacheEntriesPerDevice ?? CACHE_ENTRIES_PER_DEVICE));
		this.#messageCacheEntryBytes = Math.max(1, Math.floor(options.messageCacheEntryBytes ?? MESSAGE_CACHE_ENTRY_BYTES));
		this.#messageCacheBytesPerDevice = Math.max(1, Math.floor(options.messageCacheBytesPerDevice ?? MESSAGE_CACHE_BYTES_PER_DEVICE));
		this.#commandBodyEntriesPerDevice = Math.max(1, Math.floor(options.commandBodyEntriesPerDevice ?? COMMAND_BODY_ENTRIES_PER_DEVICE));
		this.#contentGate = new ContentReadGate(options.contentReadConcurrency ?? DEFAULT_CONTENT_READ_CONCURRENCY);
		this.#contentReadSliceBytes = Math.max(1, Math.floor(options.contentReadSliceBytes ?? CONTENT_READ_MAX_BYTES));
		this.#readImagesPerCall = Math.max(0, Math.floor(options.readImagesPerCall ?? 4));
		this.#readImageBytesPerCall = Math.max(0, Math.floor(options.readImageBytesPerCall ?? 8388608));
	}
	definitions() {
		return [
			this.#devicesTool(),
			this.#agentsTool(),
			this.#workspacesTool(),
			this.#modelsTool(),
			this.#sessionsTool(),
			this.#readTool(),
			this.#eventsTool(),
			this.#createTool(),
			this.#sendTool(),
			this.#waitTool(),
			this.#interactionsTool(),
			this.#tasksTool(),
			this.#respondTool(),
			this.#cancelTool(),
			this.#pairTool(),
			this.#unpairTool()
		];
	}
	/**
	* Resolves `device` to a live connection, or returns the structured verdict
	* the caller must report. Ambiguity is NOT an error throw (controller ruling
	* ⑤): the candidate list is the answer. A MISS is a verdict too — see
	* {@link CherryDeviceNotFound} — and it carries the ids the caller could have
	* meant so the answer stays actionable.
	*
	* ASYNC because of the `connecting` wait below: the pool dials on first touch
	* and on every reconnect, so a tool called in that window used to be refused
	* for a connection that comes up a moment later (issue #99).
	*/
	async #resolve(device) {
		const resolution = this.#deps.store.resolve(device);
		if ("ambiguous" in resolution) return {
			error: "ambiguous-device",
			device,
			candidates: resolution.ambiguous
		};
		if ("notFound" in resolution) return this.#notFoundVerdict(device);
		const connection = this.#deps.connect(resolution.deviceId);
		this.#watchConnection(resolution.deviceId, connection);
		const state = connection.state === "connecting" ? await connection.waitForSettled(this.#deps.deviceSettleWaitMs ?? 5e3) : connection.state;
		if (state !== "connected") return {
			error: "device-unavailable",
			device: resolution.deviceId,
			state
		};
		return {
			record: resolution,
			connection
		};
	}
	/**
	* The quarantined-archive verdict, or `undefined` for a healthy store.
	*
	* Consulted BEFORE any resolution, because a quarantined store's empty view
	* makes every downstream answer a lie: `resolve` cannot find a device that IS
	* paired (the archive is unreadable), so it reports a miss — and a caller
	* reasonably concludes the device is not paired, about a store that still
	* holds its access token on disk. The probe is a cheap readonly field read on
	* the store, and it is deliberately checked on every device-dependent entry
	* point rather than once at registration: the archive can go bad while the
	* process is running.
	*/
	#quarantineVerdict() {
		const info = this.#deps.store.quarantineInfo();
		if (info === void 0) return void 0;
		return {
			error: "archive-quarantined",
			guidance: QUARANTINE_RECOVERY,
			archive: info.file,
			...info.corruptPath === void 0 ? {} : { preservedAs: info.corruptPath }
		};
	}
	/** True when `#resolve` answered with a structured verdict instead of a link. */
	#isVerdict(resolved) {
		return "error" in resolved;
	}
	/**
	* Resolve-or-verdict: every non-`cherry_devices` tool needs a live link.
	*
	* `connecting` is waited out inside {@link #resolve} first, so the
	* `DeviceUnavailableError` below is only ever raised for a state the wait
	* could not improve on (bounded by `deviceSettleWaitMs`).
	*
	* The failure faces are deliberately DIFFERENT (controller ruling ⑤): an
	* ambiguous selector and a MISS are ANSWERS — the candidate list, or the
	* known ids, returned in band, because the caller can act on them — while a
	* non-connected device is the §6 `DeviceUnavailableError` the established
	* error face already defines.
	*
	* A miss cannot ride in band here: a non-`cherry_devices` tool has nothing to
	* do without a device, and returning a not-found OBJECT from a tool whose
	* result is consumed as data would be mistaken for one. It throws instead.
	* `cherry_devices` does not come through this method — it goes through
	* {@link #selectRecords}, which returns the verdict in band.
	*/
	async #requireConnection(device) {
		const resolved = await this.#resolve(device);
		if (!this.#isVerdict(resolved)) return resolved;
		if (resolved.error === "ambiguous-device") return resolved;
		if (resolved.error === "not-found") {
			const known = resolved.known.length === 0 ? "none" : resolved.known.join(", ");
			throw new Error(`no paired device matches "${device}"; known device ids: ${known}`);
		}
		throw new DeviceUnavailableError(resolved.device, resolved.state);
	}
	/**
	* The connection-plus-record pair, or the verdict to return verbatim. Lets
	* each tool's body read as `resolved.link ?? resolved.verdict` without
	* repeating the discriminant dance.
	*
	* The quarantine check comes FIRST: it is the strongest statement available
	* (the device set itself is unknowable), and letting resolution run would
	* replace it with a weaker, wrong one — a miss under a READ-ONLY archive
	* would describe a store that still holds a valid token as "no such device".
	*/
	async #linkOr(device) {
		const quarantined = this.#quarantineVerdict();
		if (quarantined !== void 0) return { verdict: quarantined };
		const resolved = await this.#requireConnection(device);
		if ("error" in resolved) return { verdict: resolved };
		return { link: resolved };
	}
	/**
	* The settings page's candidate source (#260): the agents on a device, and —
	* when `agentId` names one — that agent's workspaces.
	*
	* WHY IT IS A METHOD HERE AND NOT A TOOL OF ITS OWN. The page needs exactly the
	* two capabilities the read tools already have: the shared device resolution
	* (`#resolve`, including the `connecting` wait and the quarantine precedence)
	* and the page-aggregating walk (`#aggregate`). Both are private to this
	* engine, and the HTTP face has no RPC channel at all — so a route that built
	* its own requests would grow a SECOND pagination, timeout and error story
	* beside the one every tool uses. This is the one seam; the route only maps
	* its answer onto a body.
	*
	* THE VERDICTS RIDE IN BAND, and that is deliberate. `#requireConnection`
	* THROWS `DeviceUnavailableError` for a non-connected device, which is right
	* for a tool whose result is consumed as data and wrong here: all four device
	* verdicts mean the same thing to a dropdown ("candidates unavailable right
	* now"), so an exception would turn each of them into a 500 on the way out.
	* `#resolve` answers all four — including `not-found`, whose `known` list
	* `#requireConnection`'s plain `Error` cannot carry — so it is used directly
	* rather than through `#linkOr`.
	*
	* PEER ERRORS ARE NOT TRANSLATED. A refusal, a request timeout and a
	* transport failure propagate as themselves; the stable string codes the
	* HTTP face reports (`peer-refused` / `peer-timeout` / `transport`) belong to
	* that face, and classifying here would give the plugin two classifications
	* of one error.
	*
	* The walk has NO caller bound: the endpoint takes no `limit`, a dropdown
	* wants everything the device has, and the aggregate's own safety breaker is
	* what stops a pathological list. A stop is therefore always attributed
	* `'safety-bound'` — honest, because a caller cannot widen it.
	*/
	async listTargets(device, agentId) {
		const quarantined = this.#quarantineVerdict();
		if (quarantined !== void 0) return quarantined;
		const resolved = await this.#resolve(device);
		if (this.#isVerdict(resolved)) return resolved;
		const { connection } = resolved;
		const walk = { limit: MAX_AGGREGATE_LIMIT };
		const agentPage = await this.#walkAgents(connection, walk);
		const truncated = agentPage.truncated ? ["agents"] : [];
		const listing = { agents: projectTargetAgents(agentPage.items) };
		if (agentId !== void 0) {
			const workspaceWalk = await this.#walkWorkspaces(connection, agentId, walk);
			if (workspaceWalk.page.truncated) truncated.push("workspaces");
			listing.workspaces = projectTargetWorkspaces(workspaceWalk.page.items);
			listing.systemWorkspace = workspaceWalk.systemWorkspace;
		}
		if (truncated.length > 0) listing.truncated = {
			lists: truncated,
			reason: agentPage.truncationReason ?? "safety-bound"
		};
		return listing;
	}
	/**
	* The models a delegation may name on one device (#426) — the settings page's
	* picker source, and NOT a second `cherry_models`: its `limit` IS the picker's
	* page size, so `truncated` means "more than a dropdown shows" rather than the
	* protocol ceiling, and `unsupported` is a KIND so the page can show a note
	* instead of an error.
	*/
	async listModels(device, agentId) {
		const quarantined = this.#quarantineVerdict();
		if (quarantined !== void 0) return quarantined;
		const resolved = await this.#resolve(device);
		if (this.#isVerdict(resolved)) return resolved;
		const { connection } = resolved;
		if (connection.limits.modelSelection !== true) return { kind: "unsupported" };
		const page = await this.#walkModels(connection, { agentId }, {
			limit: SUBAGENT_MODEL_PICKER_PAGE,
			maxPerPage: SUBAGENT_MODEL_PICKER_PAGE
		});
		if (page === void 0) return { kind: "unsupported" };
		return {
			kind: "models",
			models: projectModelOptions(page.items),
			...page.truncated ? { truncated: true } : {}
		};
	}
	/**
	* The `{ notFound: true }` member of a store resolution as the tool-face
	* verdict, with the ids the caller could have meant.
	*/
	#notFoundVerdict(device) {
		return {
			error: "not-found",
			device,
			known: this.#deps.store.list().map((record) => record.deviceId)
		};
	}
	/**
	* Walks pages until `limit` items are collected or the peer runs out,
	* clamping EVERY page to the byte-safe page budget.
	*
	* TWO clamps bound every page request. `limits.pageItems` is the
	* peer-negotiated COUNT cap (the protocol's single-page hard limit, whatever
	* the caller asks for), and `maxPerPage` is the plugin's own WIRE-SAFETY
	* clamp: one JSON-RPC record may not exceed `remoteLimits.recordBytes`
	* (64 KiB), the desktop's `pageOf` budgets pages by count alone (deployed
	* 2.1.6 and earlier; byte-budgeted upstream main as of #21854, unreleased),
	* and a page of fat inline items is a record the transport answers by
	* killing the connection. The clamps live in `defaults.ts` with their
	* derivation; the effective page size is whichever of the two is smaller.
	*
	* `limit` is a CALLER contract, and reaching it is reported as
	* `truncationReason: 'limit'`. `safetyBound` is different in kind: it is an
	* internal circuit-breaker against a peer that never terminates, and tripping
	* it is ALWAYS surfaced (`truncationReason: 'safety-bound'` plus the
	* stop-point cursor) — a walk never stops early and reports success.
	*
	* A page whose `items` are not all records is PROJECTED: every list face
	* runs through `arrayOf`, which keeps the records and drops the rest (an
	* item that is not an object cannot be an entry of anything this layer
	* renders). Dropping is the only option for a mid-walk page, but it must
	* never be SILENT, because a dropped item is a short answer that otherwise
	* reads exactly like a complete one:
	*
	*  - one bounded `console.warn` per WALK, naming the method and the number of
	*    dropped items — never their contents, which are peer-supplied payload;
	*  - a TERMINAL page (`nextCursor: null`) that offered items and had ALL of
	*    them dropped is a contradiction: the peer says the walk is over and
	*    simultaneously retracts everything on its last page. It is thrown with
	*    the exact diagnosis — same family as the stuck-cursor refusal — rather
	*    than returned as `truncated: false` with a hole in it.
	*
	* A page whose `items` is not an ARRAY at all — wrong type, or absent — is a
	* PROTOCOL violation rather than an empty page (`pageOf` types the field
	* `array`, and a page with nothing to say says `items: []`), and it is
	* refused on EVERY page, terminal or not (issue #46). The terminal case is
	* the loud one (a whole last page vanishes into `truncated: false`), but the
	* mid-walk case was quieter still: `arrayOf` counted no drops — there was no
	* array to compare against — so the walk skipped a page-shaped hole with no
	* warning at all and reported a short answer as complete. Neither is
	* tolerated, because neither can be attributed to the caller's `limit` or to
	* a legitimate transition, and the diagnosis names the shape it got
	* (`missing`, `null`, `string`, …) so an operator can tell a broken peer from
	* a broken proxy. The throw is placed BEFORE the dropped bookkeeping: with no
	* array there is no drop count to report, and the one diagnostic that
	* matters must not be preceded by a misleading warning.
	*
	* An EMPTY page with a non-null `nextCursor` is legal progress while the
	* cursor advances: the desktop's pinned-list walk answers exactly
	* `{items: [], nextCursor: 'entity:'}` when a pin anchor is unpinned or
	* deleted between two requests (the pin→entity section transition). What is
	* a FAULT is a walk that makes no progress: the same cursor again (stuck),
	* three CONSECUTIVE empty pages (a peer that answers empty pages forever), or
	* {@link MAX_AGGREGATE_PAGES} (the backstop). Each is thrown, never reported
	* as a completed walk.
	*
	* `resume` (issue #26) is where the walk BEGINS, and it is the one optional
	* trailing parameter: `cursor` seeds the first request with a peer page
	* position, `anchor` makes the walk start cursorless and DISCARD items until
	* `idOf` reports the anchor id — the anchor itself is not collected, and
	* collection starts at the item after it. An `anchor` scan cannot be told to
	* the peer (no protocol cursor means "after message X"), which is why it is a
	* local scan. EVERY guard above stays in force during it: a page that does
	* not hold the anchor is discarded WHOLE and the walk goes on, `emptyPages`
	* keeps counting the RAW page (a discarded non-empty page is progress, not an
	* empty-page run), and the stuck/cycle/backstop checks are untouched. Two
	* failures are specific to a scan, and both are LOUD rather than a short
	* result that reads complete: the peer's terminal page arriving with the
	* anchor still unfound (it is gone), and {@link MAX_ANCHOR_SCAN_PAGES} pages
	* spent without finding it. The ceiling counts COLLECTED items, so a scan's
	* discarded pages do not spend the caller's `limit`.
	*
	* `deadline` (issue #21) is the ANSWER's own budget, and it is the one bound
	* that stops the walk GRACEFULLY: a spent budget returns what was collected
	* with `'deadline'` as the reason and the page position it was about to ask
	* for as the stop point. Every other bound here either throws (a peer fault)
	* or returns a caller-attributed truncation; this one returns a TIME
	* attribution, because neither the caller nor the peer did anything wrong.
	* The budget is re-judged BEFORE each request (so a spent one is not spent on
	* the wire) and is handed to the request itself, where the transport clamps
	* the request's own timeout to it and refuses to wait past it for a reconnect.
	*/
	async #aggregate(connection, method, params, extract, walk) {
		const { limit, safetyBound = MAX_AGGREGATE_LIMIT, maxPerPage = 16, resume, deadline } = walk;
		const negotiated = Math.max(1, Math.floor(connection.limits.pageItems || PAGE_ITEMS_FALLBACK));
		const pageItems = Math.min(negotiated, Math.max(1, Math.floor(maxPerPage)));
		const aggregate = Math.max(1, Math.floor(limit));
		const bound = Math.max(1, Math.floor(safetyBound));
		const ceiling = Math.min(aggregate, bound);
		const bindsCallerLimit = aggregate < bound;
		const items = [];
		let cursor = resume?.kind === "cursor" ? resume.cursor : void 0;
		let pendingAnchor = resume?.kind === "anchor" ? resume.messageId : void 0;
		let scannedPages = 0;
		let emptyPages = 0;
		let droppedTotal = 0;
		const seen = /* @__PURE__ */ new Set();
		for (let pages = 0;; pages += 1) {
			if (deadline !== void 0 && deadline.expired()) return this.#truncated(items, "deadline", cursor);
			if (items.length >= ceiling) return this.#truncated(items, bindsCallerLimit ? "limit" : "safety-bound", cursor);
			if (pages >= MAX_AGGREGATE_PAGES) throw new Error(`${method} did not terminate within ${MAX_AGGREGATE_PAGES} page(s) for ${JSON.stringify(params)}`);
			if (pendingAnchor !== void 0 && scannedPages >= MAX_ANCHOR_SCAN_PAGES) throw new Error(`${method}: could not find resume anchor message ${JSON.stringify(pendingAnchor)} within ${MAX_ANCHOR_SCAN_PAGES} page(s) for ${JSON.stringify(params)}`);
			const request = {
				...params,
				limit: pendingAnchor === void 0 ? Math.min(ceiling - items.length, pageItems) : pageItems
			};
			if (cursor !== void 0) request["cursor"] = cursor;
			let result;
			try {
				result = await connection.rpc.request(method, request, deadline === void 0 ? void 0 : { deadline: deadline.instant });
			} catch (error) {
				if (deadline !== void 0 && deadlineExhaustion(error)) return this.#truncated(items, "deadline", cursor);
				throw withPeerRefusalHint(error);
			}
			const extracted = extract(result);
			if (extracted.notAnArray !== void 0) throw new Error(`${method}: peer answered a page whose \`items\` is not an array (\`items\` is ${extracted.notAnArray}) for ${JSON.stringify(params)}; refusing a silently short result — every page of a paged list must carry an items array`);
			const dropped = extracted.dropped ?? 0;
			if (dropped > 0 && droppedTotal === 0) console.warn(`[cherry-remote] ${method} dropped ${dropped} non-record items from a page for ${JSON.stringify(params)}; they cannot be projected as entries`);
			droppedTotal += dropped;
			let start = 0;
			if (pendingAnchor !== void 0) {
				const found = extracted.items.findIndex((item) => resume?.kind === "anchor" && resume.idOf(item) === pendingAnchor);
				if (found >= 0) {
					pendingAnchor = void 0;
					start = found + 1;
				} else start = extracted.items.length;
			}
			let consumed = start;
			for (; consumed < extracted.items.length; consumed += 1) {
				if (items.length >= ceiling) break;
				items.push(extracted.items[consumed]);
			}
			if (consumed < extracted.items.length) return this.#truncated(items, bindsCallerLimit ? "limit" : "safety-bound", cursor, true);
			const next = extracted.nextCursor;
			if (next === null || next === void 0) {
				if (dropped > 0 && extracted.items.length === 0) throw new Error(`${method}: peer returned ${dropped} non-record items that were dropped from its terminal page (nextCursor null) for ${JSON.stringify(params)}; refusing a silently short result`);
				if (pendingAnchor !== void 0) throw new Error(`${method}: resume anchor message ${JSON.stringify(pendingAnchor)} was not found before the peer's last page for ${JSON.stringify(params)}; the message is probably gone — re-read from the newest message (omit \`messagesResumeCursor\`) instead of resuming from it`);
				return {
					items,
					truncated: false
				};
			}
			const advanced = String(next);
			if (advanced === cursor) throw new Error(`${method} did not advance its cursor (stuck at ${advanced}) for ${JSON.stringify(params)}`);
			if (seen.has(advanced)) throw new Error(`${method} cycled back to cursor ${advanced} it already served for ${JSON.stringify(params)}; refusing to spin on a peer whose pagination loops`);
			seen.add(advanced);
			if (pendingAnchor !== void 0) scannedPages += 1;
			emptyPages = extracted.items.length === 0 ? emptyPages + 1 : 0;
			if (emptyPages >= MAX_CONSECUTIVE_EMPTY_PAGES) throw new Error(`${method} answered ${emptyPages} consecutive empty page(s) (last nextCursor ${advanced}) for ${JSON.stringify(params)}; refusing to spin on a peer that makes no progress`);
			cursor = advanced;
		}
	}
	/** A stopped aggregate: always says why it stopped and where (stop point). */
	#truncated(items, reason, cursor, pageOverflow) {
		return {
			items,
			truncated: true,
			truncationReason: reason,
			...cursor === void 0 ? {} : { nextCursor: cursor },
			...pageOverflow === void 0 ? {} : { pageOverflow }
		};
	}
	/** Decode one list `cursor` argument, or undefined when none was given. */
	#listResume(raw, binding) {
		if (raw === void 0 || raw === null) return void 0;
		return {
			kind: "cursor",
			cursor: parseListResumeCursor(raw, binding)
		};
	}
	/**
	* The public shape of a list walk's result: items, the stop verdict, and — only
	* when the walk really stopped at a peer position — the RESUMABLE token.
	*
	* The peer's own position never leaves this method: it is opaque, unusable as
	* an input on its own, and exposing it invited callers to replay it (issue
	* #65). What a caller can act on is a token, so that is what is emitted.
	*/
	#listPage(page, binding) {
		const position = nameablePeerPosition(optionalString(page.nextCursor));
		const token = !page.truncated || position === void 0 ? void 0 : withinResumeTokenCeiling(encodeListResumeCursor(binding, position));
		return {
			items: page.items,
			truncated: page.truncated,
			...page.truncationReason === void 0 ? {} : { truncationReason: page.truncationReason },
			...token === void 0 ? {} : { resumeCursor: token }
		};
	}
	/**
	* The `agent.agents.list` walk, shared by `cherry_agents` and the settings
	* page's candidate seam ({@link CherryToolEngine.listTargets}).
	*
	* ONE extractor, because the page's own shape check is not optional: a peer
	* answering a non-array `items` is a protocol violation the walk refuses, and
	* a second copy of that reading is a second place to forget it.
	*/
	#walkAgents(connection, walk) {
		return this.#aggregate(connection, "agent.agents.list", {}, (result) => ({
			...arrayOf(result["items"]),
			nextCursor: result["nextCursor"]
		}), walk);
	}
	/**
	* Attach one avatar image per agent that advertises a descriptor
	* (`agentAvatarsVersion: 1`). Each item is REPLACED by a copy carrying
	* `avatarImage`; a failed avatar degrades that one item, never the listing,
	* and a budget-topped one says `{ omitted: 'cap' }`.
	*/
	async #attachAgentAvatars(connection, items, images) {
		for (let index = 0; index < items.length; index += 1) {
			const item = items[index];
			const avatar = item["avatar"];
			if (!isRecord$1(avatar)) continue;
			const set = (avatarImage) => {
				items[index] = {
					...item,
					avatarImage
				};
			};
			const digest = optionalString(avatar["lightDigest"]);
			const declaredType = optionalString(avatar["mediaType"]);
			if (digest === void 0 || declaredType !== "image/png" && declaredType !== "image/webp") {
				set({ unavailable: "avatar descriptor is malformed" });
				continue;
			}
			if (images.images >= images.maxImages) {
				set({ omitted: "cap" });
				continue;
			}
			try {
				const result = await connection.rpc.request("agent.avatars.read", { digest });
				if (result["digest"] !== digest) throw new Error("avatar response digest does not match the request");
				if (result["mediaType"] !== declaredType) throw new Error("avatar response media type does not match the descriptor");
				const dataBase64 = optionalString(result["dataBase64"]);
				if (dataBase64 === void 0) throw new Error("avatar response carried no data");
				const bytes = Buffer.from(dataBase64, "base64");
				if (result["byteLength"] !== bytes.length) throw new Error("avatar response byteLength does not match its bytes");
				if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("avatar bytes do not match the advertised digest");
				if (bytes.length > images.maxImageBytes || images.bytes + bytes.length > images.maxBytes) {
					set({ omitted: "cap" });
					continue;
				}
				const agentId = optionalString(item["agentId"]);
				const saved = await images.attachments.saveImage({
					data: bytes,
					mediaType: declaredType,
					...agentId === void 0 ? {} : { name: `${agentId}.${declaredType === "image/webp" ? "webp" : "png"}` }
				});
				images.images += 1;
				images.bytes += bytes.length;
				set({
					attachmentId: saved.attachmentId,
					mediaType: saved.mediaType,
					bytes: saved.bytes,
					width: saved.width,
					height: saved.height,
					...saved.name === void 0 ? {} : { name: saved.name }
				});
			} catch (error) {
				set({ unavailable: unavailableReason(error) });
			}
		}
	}
	/**
	* The `agent.models.list` walk, shared by `cherry_models` and
	* {@link CherryToolEngine.listModels} (#426).
	*
	* `undefined` means the peer does not serve the method at all (`-32601`, the
	* shape a desktop between hello-bit and handler table answers). Folding it
	* HERE is what keeps the two faces from drifting: the tool reports it as
	* `model-selection-unsupported` with a message, the picker as its `unsupported`
	* kind, and neither ever surfaces a raw JSON-RPC code.
	*/
	async #walkModels(connection, params, walk) {
		try {
			return await this.#aggregate(connection, "agent.models.list", params, (result) => ({
				...arrayOf(result["items"]),
				nextCursor: result["nextCursor"]
			}), walk);
		} catch (error) {
			if (!isMethodNotFound(error)) throw error;
			return;
		}
	}
	/**
	* The `agent.workspaces.list` walk plus the page-level `systemWorkspace` flag,
	* shared by `cherry_workspaces` and {@link CherryToolEngine.listTargets}.
	*
	* The flag is read HERE, once: it rides every page rather than any item, so a
	* caller that folded it itself would have to re-derive "the last page read
	* wins" — and the two callers would eventually disagree about which page.
	*/
	async #walkWorkspaces(connection, agentId, walk) {
		let systemWorkspace = false;
		return {
			page: await this.#aggregate(connection, "agent.workspaces.list", { agentId }, (result) => {
				if (typeof result["systemWorkspace"] === "boolean") systemWorkspace = result["systemWorkspace"];
				return {
					...arrayOf(result["items"]),
					nextCursor: result["nextCursor"]
				};
			}, walk),
			systemWorkspace
		};
	}
	#devicesTool() {
		return defineCherryTool({
			name: "cherry_devices",
			description: "List every paired Cherry Studio desktop with its connection state (connected/connecting/offline/disabled/identity-mismatch). An optional `device` narrows the list to one device (display name prefix or deviceId). `action: \"forget\"` removes the named `hosts` from that device's dial candidates AND stops the desktop's advertisements from adding them back; `action: \"remember\"` lifts that mark, so the next handshake may learn them again. Both write actions require `device` and `hosts`.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Optional device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					action: {
						type: "string",
						enum: [
							"list",
							"forget",
							"remember"
						],
						description: "What to do: `list` (the default) reads the devices; `forget`/`remember` edit ONE device's forgotten addresses and require `device` and `hosts`."
					},
					hosts: {
						type: "array",
						items: { type: "string" },
						description: "For `forget`/`remember`: the host names to act on, matched case-insensitively. `forget` refuses to remove the last remaining address."
					}
				},
				additionalProperties: false
			},
			execute: async (args) => {
				const action = optionalString(args["action"]) ?? "list";
				if (action !== "list" && action !== "forget" && action !== "remember") return {
					error: "invalid-action",
					message: "`action` accepts exactly \"list\", \"forget\" or \"remember\""
				};
				const selector = optionalString(args["device"]);
				if (action === "list") {
					const quarantined = this.#quarantineVerdict();
					if (quarantined !== void 0) return quarantined;
					if (selector === void 0) {
						const records = this.#deps.store.list();
						return { devices: await Promise.all(records.map((record) => this.#deviceView(record))) };
					}
					const selected = this.#selectRecords(selector);
					if (!Array.isArray(selected)) return selected;
					return { devices: await Promise.all(selected.map((record) => this.#deviceView(record))) };
				}
				if (selector === void 0) return {
					error: "device-required",
					message: "`action` \"forget\"/\"remember\" needs `device`: a selector that names exactly one device"
				};
				const hosts = hostListArgument(args["hosts"]);
				if (!Array.isArray(hosts)) return hosts;
				const quarantined = this.#quarantineVerdict();
				if (quarantined !== void 0) return quarantined;
				const selected = this.#selectRecords(selector);
				if (!Array.isArray(selected)) return selected;
				const record = selected[0];
				let removed = [];
				let marked = [];
				let restored = [];
				try {
					if (action === "forget") ({removed, marked} = this.#deps.store.forgetEndpoints(record.deviceId, hosts));
					else ({restored} = this.#deps.store.rememberEndpoints(record.deviceId, hosts));
				} catch (error) {
					if (error instanceof LastCandidateHostError) return {
						error: "last-address",
						device: record.deviceId,
						message: error.message
					};
					throw error;
				}
				if (removed.length > 0 || marked.length > 0 || restored.length > 0) await this.#deps.evict(record.deviceId);
				const fresh = this.#deps.store.list().find((entry) => entry.deviceId === record.deviceId);
				if (fresh === void 0) return this.#notFoundVerdict(selector);
				const device = await this.#deviceView(fresh);
				return action === "forget" ? {
					device,
					removed,
					marked
				} : {
					device,
					restored
				};
			}
		});
	}
	/**
	* The `cherry_devices` selector: candidates and a miss beat a throw (ruling
	* ⑤), and the quarantined archive outranks both.
	*
	* The QUARANTINE check comes first and is a real precedence rule, not a
	* formality: a quarantined archive serves an empty view, so every selector
	* misses, and answering "no such device" would describe a store that still
	* holds a valid token on disk as one with nothing paired.
	*
	* `cherry_unpair` shares this, so the quarantine check here is what keeps its
	* `store.remove` from ever being reached on a READ-ONLY archive — the write
	* would refuse and throw `QuarantinedArchiveError` straight out of the tool.
	*/
	#selectRecords(selector) {
		const quarantined = this.#quarantineVerdict();
		if (quarantined !== void 0) return quarantined;
		const resolution = this.#deps.store.resolve(selector);
		if ("ambiguous" in resolution) return {
			error: "ambiguous-device",
			device: selector,
			candidates: resolution.ambiguous
		};
		if ("notFound" in resolution) return this.#notFoundVerdict(selector);
		return [resolution];
	}
	/**
	* One device's view WITHOUT dialing — but after waiting out an attempt that is
	* already in flight, exactly as {@link #resolve} does, so a cold-start row
	* does not present a transient `connecting` as the device's answer.
	*
	* A disabled record is authoritative: the pooled connection is constructed
	* with its own `record.enabled` snapshot and reports `disabled` only once
	* `connect()` has run, so reading the store flag first keeps the row truthful
	* for a device whose connection was never started. Everything else falls back
	* to the connection's own CLOSED state set.
	*/
	async #deviceView(record) {
		let state = record.enabled ? "offline" : "disabled";
		let relayProblem;
		if (record.enabled) try {
			const connection = this.#deps.connect(record.deviceId);
			state = connection.state === "connecting" ? await connection.waitForSettled(this.#deps.deviceSettleWaitMs ?? 5e3) : connection.state;
			if (connection.relayGrantRequired) relayProblem = "grant-required";
		} catch (error) {
			console.warn(`[cherry-remote] cherry_devices could not read the connection for ${record.deviceId}`, error);
		}
		return {
			deviceId: record.deviceId,
			displayName: record.displayName,
			state,
			enabled: record.enabled,
			hosts: record.hosts,
			port: record.port,
			forgottenHosts: record.forgottenHosts ?? [],
			...relayProblem === void 0 ? {} : { relayProblem }
		};
	}
	#agentsTool() {
		return defineCherryTool({
			name: "cherry_agents",
			description: "List the Cherry Studio agents available on a device. Paginated: `limit` bounds the TOTAL across pages (default 100, max 1000) and is aggregated internally. A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran out (`limit` is your ceiling, `safety-bound` the 1000-item internal one). When the stop point can be named it carries `resumeCursor`: replay it as `cursor` with the same tool, device and filters to continue from that stop point (`limit` then bounds the next answer). With `includeAvatars: true`, each agent's light avatar is fetched, verified and returned as an image block beside the listing (the desktop must advertise `agentAvatarsVersion`, this deployment needs a host attachment service and an image-capable route; a failed avatar degrades to `avatarImage: { unavailable }`, a budget-topped one to `{ omitted: \"cap\" }`).",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					includeAvatars: {
						type: "boolean",
						description: "Default false. Fetch each agent's light avatar and return it as an image block. Needs the desktop's `agentAvatarsVersion` capability, a host attachment service and a route that declares image input (same gate as `cherry_read`'s `includeImages`). At most 4 images / 8 MiB per call."
					},
					limit: {
						type: "integer",
						description: `Maximum number of agents to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device"],
				additionalProperties: false
			},
			execute: async (args, exec) => {
				const includeAvatars = args["includeAvatars"] === true;
				let images;
				if (includeAvatars) {
					const attachments = this.#deps.attachments?.();
					if (attachments === void 0) return {
						error: "unsupported",
						message: "this deployment has no host attachment service, so cherry_agents cannot turn agent avatars into image blocks; call cherry_agents without includeAvatars to list the agents"
					};
					images = this.#imageBudget(attachments);
					await this.#assertImageCapableRoute(exec);
				}
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				if (images !== void 0 && connection.limits.avatars !== 1) return {
					error: "unsupported",
					message: "this desktop does not advertise agent avatars (agentAvatarsVersion); call cherry_agents without includeAvatars to list the agents"
				};
				const binding = {
					method: "agent.agents.list",
					deviceId: record.deviceId,
					params: {}
				};
				const resume = this.#listResume(args["cursor"], binding);
				const page = await this.#walkAgents(connection, {
					limit: aggregateLimit(args["limit"]),
					...resume === void 0 ? {} : { resume }
				});
				if (images !== void 0) await this.#attachAgentAvatars(connection, page.items, images);
				return this.#listPage(page, binding);
			},
			render: agentsRender
		});
	}
	#workspacesTool() {
		return defineCherryTool({
			name: "cherry_workspaces",
			description: "List an agent's REGISTERED workspaces, plus whether a system workspace exists. The system workspace has no enumerable id: it is not in `items`, and its identity is only observable by creating a session in it and reading it back. A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran out; when the stop point can be named it carries `resumeCursor` — replay it as `cursor` with the same filters to continue.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					agentId: {
						type: "string",
						description: "The agent whose workspaces to list."
					},
					limit: {
						type: "integer",
						description: `Maximum number of workspaces to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device", "agentId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const agentId = requiredString(args, "agentId");
				const params = { agentId };
				const binding = {
					method: "agent.workspaces.list",
					deviceId: record.deviceId,
					params
				};
				const resume = this.#listResume(args["cursor"], binding);
				const { page, systemWorkspace } = await this.#walkWorkspaces(connection, agentId, {
					limit: aggregateLimit(args["limit"]),
					...resume === void 0 ? {} : { resume }
				});
				return {
					...this.#listPage(page, binding),
					systemWorkspace
				};
			}
		});
	}
	/**
	* The model catalogue a NEW session may name (#421).
	*
	* Registered unconditionally (ADR-0001): the capability is DISCOVERED, not
	* pre-registered, so a peer without the hello bit still gets this tool and
	* answers in band instead of leaving the caller to guess whether the plugin
	* has the feature at all.
	*/
	#modelsTool() {
		return defineCherryTool({
			name: "cherry_models",
			description: "List the models a NEW session may be created with on this desktop (requires desktop 2.2.5+, whose hello advertises `agentSessionModelSelection`). `search` is passed through verbatim: the peer treats it as SPACE-SPLIT terms combined with AND. Paginated: `limit` bounds the TOTAL across pages and is aggregated internally. When the stop point can be named, a truncated answer carries `resumeCursor`, which must be replayed with the same device, agent and search terms.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					agentId: {
						type: "string",
						description: "The agent whose models to list."
					},
					search: {
						type: "string",
						description: "Space-split terms the peer ANDs together over the model name, id and provider. Omit for the whole catalogue."
					},
					limit: {
						type: "integer",
						description: `Maximum number of models to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device", "agentId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				if (connection.limits.modelSelection !== true) return {
					error: "model-selection-unsupported",
					message: modelSelectionUnsupportedMessage("the model listing is unavailable; create the session without `modelId`/`providerId` to use its default model.")
				};
				const agentId = requiredString(args, "agentId");
				const search = optionalString(args["search"]);
				const params = {
					agentId,
					...search === void 0 ? {} : { search }
				};
				const binding = {
					method: "agent.models.list",
					deviceId: record.deviceId,
					params
				};
				const resume = this.#listResume(args["cursor"], binding);
				const page = await this.#walkModels(connection, params, {
					limit: aggregateLimit(args["limit"]),
					...resume === void 0 ? {} : { resume }
				});
				if (page === void 0) return {
					error: "model-selection-unsupported",
					message: modelSelectionUnsupportedMessage("the peer advertises the bit but does not serve `agent.models.list`; upgrade the desktop.")
				};
				return this.#listPage(page, binding);
			}
		});
	}
	#sessionsTool() {
		return defineCherryTool({
			name: "cherry_sessions",
			description: "List an agent's sessions, optionally filtered by workspace or task. The `agentId`, `workspaceId` and `taskId` filters pass straight through to the peer. Paginated: `limit` bounds the TOTAL across pages (default 100, max 1000) and is aggregated internally. A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran out (`limit` is your ceiling, `safety-bound` the 1000-item internal one). When the stop point can be named it carries `resumeCursor`: replay it as `cursor` with the same tool, device and filters to continue from that stop point (`limit` then bounds the next answer).",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					agentId: {
						type: "string",
						description: "Only sessions of this agent."
					},
					workspaceId: {
						type: "string",
						description: "Only sessions in this registered workspace."
					},
					taskId: {
						type: "string",
						description: "Only sessions linked to this scheduled task."
					},
					limit: {
						type: "integer",
						description: `Maximum number of sessions to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const agentId = optionalString(args["agentId"]);
				const workspaceId = optionalString(args["workspaceId"]);
				const taskId = optionalString(args["taskId"]);
				const params = {
					...agentId === void 0 ? {} : { agentId },
					...workspaceId === void 0 ? {} : { workspaceId },
					...taskId === void 0 ? {} : { taskId }
				};
				const binding = {
					method: "agent.sessions.list",
					deviceId: record.deviceId,
					params
				};
				const resume = this.#listResume(args["cursor"], binding);
				const page = await this.#aggregate(connection, "agent.sessions.list", params, (result) => ({
					...arrayOf(result["items"]),
					nextCursor: result["nextCursor"]
				}), {
					limit: aggregateLimit(args["limit"]),
					...resume === void 0 ? {} : { resume }
				});
				return this.#listPage(page, binding);
			}
		});
	}
	/**
	* The scheduled-task face: `list` / `get` / `runs` / `run`.
	*
	* The protocol declared `agent.tasks.*` in 0.8.0 and the desktop REGISTERS the
	* five handlers from 2.2.1 onward, but there is no hello capability bit for
	* them — so support cannot be negotiated, only discovered (ADR-0001). Two
	* shapes are that verdict: a cursorless, first-page `agent.tasks.list`
	* answering `NOT_FOUND` / `UPGRADE_REQUIRED` latches the WHOLE face, and
	* `-32601` from any of the four actions latches ONLY that method (a peer that
	* never registered it has no `data` to classify, see `isMethodNotFound`; a
	* partially registered face keeps the rest, #469). Both answer `unsupported`
	* until this connection reports `offline` / `identity-mismatch` — the pool
	* REUSES the instance across a reconnect, so the reset is explicit in
	* `#watchConnection`, not a side effect of a new object (#383). A `NOT_FOUND`
	* carrying a cursor is NOT a probe verdict — a stale position on a peer that
	* does serve tasks answers the same code — so it stays an ordinary failure;
	* `-32601` latches on ANY page, because a method that was never registered is
	* absent at every offset.
	*
	* The prompt of a task is returned as the peer stored it: `{text}` inline, or
	* a `{ref}` this face does NOT resolve — the protocol serves its bytes through
	* `agent.tasks.content.read`, which no tool exposes, and putting a second
	* content walk behind a read-only listing is exactly what this face avoids.
	* The ref is still the honest answer: it names what the peer holds.
	*/
	#tasksTool() {
		return defineCherryTool({
			name: "cherry_tasks",
			description: "Read a desktop's SCHEDULED TASKS (the agent task scheduler). `action` picks the face: `list` (the default) pages the tasks, `get` returns one task with its prompt, timeout, workspace and reuse rule, `runs` pages one task's run history, and `run` returns a single run. `list` accepts `agentId` and `statuses` filters, which pass straight through to the peer; both paged faces accept `limit` (the TOTAL across pages) and `cursor` (a `resumeCursor` a previous truncated answer returned, when the stop point can be named — replay it with the same tool, device and filters). The task face is OPTIONAL: it needs a desktop that serves `agent.tasks.*` (Cherry Studio 2.2.1 or newer), and an older one answers `{\"error\": \"unsupported\"}` without touching any other face. A task's prompt comes back as the peer stored it — `{text}` inline, or a `{ref}` whose bytes this tool does NOT fetch.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					action: {
						type: "string",
						enum: [
							"list",
							"get",
							"runs",
							"run"
						],
						description: "`list` (the default) pages the tasks; `get` needs `taskId`; `runs` needs `taskId`; `run` needs `taskId` and `runId`."
					},
					agentId: {
						type: "string",
						description: "For `action: \"list\"`: only tasks of this agent."
					},
					statuses: {
						type: "array",
						items: {
							type: "string",
							enum: [
								"active",
								"paused",
								"completed",
								"missed"
							]
						},
						description: "For `action: \"list\"`: only tasks in one of these states."
					},
					taskId: {
						type: "string",
						description: "The task, for `get` / `runs` / `run`."
					},
					runId: {
						type: "string",
						description: "The run, for `action: \"run\"`."
					},
					limit: {
						type: "integer",
						description: `For the paged actions: maximum number of rows to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device"],
				additionalProperties: false
			},
			execute: async (args) => {
				const action = optionalString(args["action"]) ?? "list";
				if (action !== "list" && action !== "get" && action !== "runs" && action !== "run") return {
					error: "invalid-action",
					message: "`action` accepts exactly \"list\", \"get\", \"runs\" or \"run\""
				};
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				if (this.#tasksUnsupported.has(connection)) return this.#tasksUnsupportedVerdict();
				const method = this.#taskActionMethod(action);
				if (this.#tasksMissingMethods.get(connection)?.has(method) === true) return this.#taskMethodUnsupportedVerdict(method);
				try {
					return await this.#tasksAction(connection, record.deviceId, action, args);
				} catch (error) {
					if (!isMethodNotFound(error)) throw error;
					let missing = this.#tasksMissingMethods.get(connection);
					if (missing === void 0) {
						missing = /* @__PURE__ */ new Set();
						this.#tasksMissingMethods.set(connection, missing);
					}
					missing.add(method);
					return this.#taskMethodUnsupportedVerdict(method);
				}
			}
		});
	}
	/** The wire method behind each `cherry_tasks` action. */
	#taskActionMethod(action) {
		if (action === "get") return "agent.tasks.get";
		if (action === "runs") return "agent.tasks.runs.list";
		if (action === "run") return "agent.tasks.runs.get";
		return "agent.tasks.list";
	}
	/** The verdict for ONE unregistered method (the face may still serve others). */
	#taskMethodUnsupportedVerdict(method) {
		return {
			error: "unsupported",
			message: `this desktop does not serve ${method} (agent.tasks.*); it needs Cherry Studio 2.2.1 or newer`
		};
	}
	/** The four actions, with the capability verdict already ruled out. */
	async #tasksAction(connection, deviceId, action, args) {
		if (action === "list") return await this.#tasksList(connection, deviceId, args);
		const taskId = optionalString(args["taskId"]);
		if (taskId === void 0) return {
			error: "task-required",
			message: `\`action\` "${action}" needs \`taskId\`: the task to read`
		};
		if (action === "get") return {
			action: "get",
			task: (await connection.rpc.request("agent.tasks.get", { taskId }))["task"]
		};
		if (action === "runs") return await this.#tasksRuns(connection, deviceId, taskId, args);
		const runId = optionalString(args["runId"]);
		if (runId === void 0) return {
			error: "run-required",
			message: "`action` \"run\" needs `runId`: the run to read"
		};
		return {
			action: "run",
			run: (await connection.rpc.request("agent.tasks.runs.get", {
				taskId,
				runId
			}))["run"]
		};
	}
	/** `action: "list"` — the probe, its latch, and the paged walk. */
	async #tasksList(connection, deviceId, args) {
		const agentId = optionalString(args["agentId"]);
		const statuses = statusListArgument(args["statuses"]);
		if (statuses === "invalid") return {
			error: "invalid-statuses",
			message: "`statuses` must be a NON-EMPTY list of \"active\", \"paused\", \"completed\" or \"missed\" (the protocol forbids an empty one, so it is refused here rather than spent on a round trip)"
		};
		const params = {
			...agentId === void 0 ? {} : { agentId },
			...statuses === void 0 ? {} : { statuses }
		};
		const binding = {
			method: "agent.tasks.list",
			deviceId,
			params
		};
		const resume = this.#listResume(args["cursor"], binding);
		let pages = 0;
		try {
			const page = await this.#aggregate(connection, "agent.tasks.list", params, (result) => {
				pages += 1;
				return {
					...arrayOf(result["items"]),
					nextCursor: result["nextCursor"]
				};
			}, {
				limit: aggregateLimit(args["limit"]),
				...resume === void 0 ? {} : { resume }
			});
			return {
				action: "list",
				...this.#listPage(page, binding)
			};
		} catch (error) {
			const verdict = this.#tasksProbeVerdict(connection, error, resume === void 0 && pages === 0);
			if (verdict !== void 0) return verdict;
			throw error;
		}
	}
	/** `action: "runs"` — the same walk, bound to one task. */
	async #tasksRuns(connection, deviceId, taskId, args) {
		const params = { taskId };
		const binding = {
			method: "agent.tasks.runs.list",
			deviceId,
			params
		};
		const resume = this.#listResume(args["cursor"], binding);
		const page = await this.#aggregate(connection, "agent.tasks.runs.list", params, (result) => ({
			...arrayOf(result["items"]),
			nextCursor: result["nextCursor"]
		}), {
			limit: aggregateLimit(args["limit"]),
			...resume === void 0 ? {} : { resume }
		});
		return {
			action: "runs",
			taskId,
			...this.#listPage(page, binding)
		};
	}
	/**
	* The probe's verdict: latch `unsupported` when a CURSORLESS, FIRST-page
	* `agent.tasks.list` is refused as missing, else `undefined` so the caller
	* rethrows.
	*
	* The `-32601` arm is handled one level up, in the action wrapper, and latches
	* ONLY that method: a peer may register part of the face (#469).
	*
	* `UPGRADE_REQUIRED` is read HERE and nowhere else. On `get` / `runs` / `run` it
	* is a refusal of that call — the App's own `RemoteAgentScope.ts:530` (v0.5.5)
	* shows a task method can answer it while the face works — so turning it into
	* `unsupported` there would hide a serving peer. The five handlers are
	* registered in ONE block on the desktop (`agentHandlers.ts:71-79`, v2.2.2),
	* so a cursorless list answering `NOT_FOUND` / `UPGRADE_REQUIRED` still means
	* the whole face is absent. The citation names its tag because the clone does
	* not sit on it.
	*/
	#tasksProbeVerdict(connection, error, probeable) {
		if (!probeable) return void 0;
		const reason = failureReason(error);
		if (reason !== "NOT_FOUND" && reason !== "UPGRADE_REQUIRED") return void 0;
		this.#tasksUnsupported.add(connection);
		return this.#tasksUnsupportedVerdict();
	}
	#tasksUnsupportedVerdict() {
		return {
			error: "unsupported",
			message: "this desktop does not serve the scheduled-task methods (agent.tasks.*); they need Cherry Studio 2.2.1 or newer"
		};
	}
	#readTool() {
		return defineCherryTool({
			name: "cherry_read",
			description: "Read a session's message history snapshot. Two-level baseline: `agent.sessions.get` supplies the history revision, `agent.messages.list` the messages, and each message's own revision the parts. Large part text is externalized by the peer and fetched and sha256-verified through `agent.content.read`. An unchanged message (same message revision) reuses its cached part LIST, fenced by that revision, so a repeated read of a quiet session costs no `agent.parts.list` RPC; externalized content is still fetched and sha256-verified on every read, so unverified bytes are never served from memory. An attachment is reported as METADATA by default, never as its bytes: a `kind: \"file\"` part, or a legacy `data` part named `file` (the metadata as JSON in `content.text`), comes back as `name`/`mediaType` (plus `byteLength` for the `file` kind) — with that metadata text emptied, or kept verbatim when the record carries a key this projection does not report. With `includeImages: true`, an uploaded `file` image is ALSO fetched through `agent.content.read`, sha256-verified, saved to the host attachment store and rendered as an image block beside this snapshot; that path requires the calling model route to declare image input and is refused before any content is read when it does not. A legacy `data` attachment (a desktop-local paste) carries no contentId, so its bytes are unreachable and it stays metadata-only. Non-image file parts likewise keep their metadata. A part left unread by that budget — cap reached, or an unlabelled part out of probe reads — keeps its metadata plus `imagesOmitted: \"cap\"`. Messages come NEWEST-first, so the first entry is the latest and `limit` drops the OLDEST messages — truncation never cuts inside a retained message's parts; a message whose own parts could not be fully read carries `incomplete`, and may carry `unavailableParts` when parts were unreadable. A failed message (`status: \"error\"`) may carry `failure: {reasonCode, retryable, message}` when the peer sent one — its classification, whether it judged a retry worthwhile, and a bounded summary; the peer's `source` and `context.responseBody` are never projected. The answer is ALSO bounded by an output budget: `truncated` with `truncationReason: \"aggregate-bytes\"` means the walk stopped because the result reached its size limit, not because `limit` was reached — raising `limit` does NOT reach the messages left out (it only costs more round trips and stops at the same budget). THE OLDER MESSAGES ARE REACHED BY THE RESUME TOKEN: a truncated answer carries `messagesResumeCursor` when the stop point can be named — absent when it cannot, e.g. an empty or malformed position, a token past the length ceiling, or no anchor id — and passing it back as `messagesResumeCursor` continues the walk from there (`limit` then bounds how many messages are returned FROM that point). The two token forms are `\"cursor:<peer position>\"` (the walk consumed its whole page window) and `\"after:<messageId>\"` (it stopped inside the window; the read restarts at the newest end and resumes strictly after that message). A token this tool did not emit is refused locally rather than forwarded, and an `after:` anchor that no longer exists in the history is an error, not an empty page. A `truncationReason` of \"limit\" is the caller's own ceiling and is reached by raising `limit`. Either way the newest message is always returned whole.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session to read."
					},
					limit: {
						type: "integer",
						description: `Maximum number of messages to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}. Distinct from the output budget: the answer may stop earlier with \`truncationReason: "aggregate-bytes"\`, which a larger \`limit\` does not extend — the resume token, when one is returned, is how older messages are reached.`
					},
					messagesResumeCursor: {
						type: "string",
						description: `A \`messagesResumeCursor\` a previous truncated read (this tool, or cherry_send/cherry_wait) returned: \`"cursor:<peer position>"\` or \`"after:<messageId>"\`. Continues the walk at that stop point instead of at the newest message; \`limit\` bounds what comes back from there. Omit it to read from the newest message. A token this tool did not emit is refused locally, and ${MAX_RESUME_TOKEN_CHARS} characters is the ceiling.`
					},
					includeImages: {
						type: "boolean",
						description: "When true, fetch uploaded `file` images of a type this deployment accepts and return them as image blocks beside the snapshot (the part keeps the peer's media-type spelling; `image.mediaType` is normalised). Requires the calling model route to declare image input; a route without it is refused before any content is read. Desktop-local pasted images (legacy `data` parts) carry no bytes and stay metadata-only. At most a per-call image count/byte budget is read, with a probe budget for unlabelled files; a part over either keeps its metadata with `imagesOmitted: \"cap\"`. Defaults to false."
					}
				},
				required: ["device", "sessionId"],
				additionalProperties: false
			},
			execute: async (args, exec) => {
				const resume = parseMessageResume(args["messagesResumeCursor"]);
				const includeImages = args["includeImages"] === true;
				let images;
				if (includeImages) {
					const attachments = this.#deps.attachments?.();
					if (attachments === void 0) return {
						error: "unsupported",
						message: "this deployment has no host attachment service, so cherry_read cannot turn uploaded images into image blocks; call cherry_read without includeImages to read the text snapshot, whose attachment parts stay metadata-only"
					};
					images = this.#imageBudget(attachments);
					await this.#assertImageCapableRoute(exec);
				}
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const limit = aggregateLimit(args["limit"]);
				await this.#ensureSubscription(record.deviceId, sessionId);
				return this.#readRound(connection, sessionId, limit, true, resume, images);
			},
			render: readRender
		});
	}
	/**
	* ONE read round: re-pull the baseline, then list and project everything.
	*
	* `retryOnExpiry` implements the §6 REVISION_EXPIRED rule — a stale revision
	* re-pulls the baseline (`sessions.get` → `messages.list`) and retries the
	* WHOLE round ONCE. A second expiry is surfaced unchanged, so a peer whose
	* revisions never settle cannot loop the caller. `resume` travels with the
	* retry: the retry re-pulls the baseline because the history MOVED under the
	* walk, and the caller asked for the history after a position, not for one
	* particular attempt at it.
	*/
	async #readRound(connection, sessionId, limit, retryOnExpiry, resume, images) {
		try {
			return await this.#readOnce(connection, sessionId, limit, resume, images);
		} catch (error) {
			if (retryOnExpiry && failureReason(error) === "REVISION_EXPIRED") {
				console.warn(`[cherry-remote] session ${sessionId} history revision expired; re-pulling the baseline and retrying once`);
				return this.#readRound(connection, sessionId, limit, false, resume, images);
			}
			throw error;
		}
	}
	/**
	* One read round, bounded on TWO arms: the caller's `limit` (a message
	* count) and {@link AGGREGATE_BYTES} (the projected messages' size).
	*
	* The byte arm is the terminal faces' budget applied to this walk (issue
	* #29). Without it the COUNT was the only bound, so `cherry_read(limit:
	* 1000)` over a fat session paid for every message, every part and every
	* externalized content read before producing an answer of tens of megabytes
	* that the MCP boundary rejects — the caller lost the verdict along with the
	* content. The guarantees are the terminal walk's, restated:
	*
	*  - the budget is checked only AFTER a message is fully projected, so what a
	*    stop leaves out is the OLDER end and {@link CherryReadSnapshot.messages}
	*    are all returned WHOLE — the newest first, already taken before any
	*    check runs;
	*  - a stop is SURFACED (`truncated` + `truncationReason`), never silent;
	*  - the reason is `'aggregate-bytes'`, the terminal face's own member. It is
	*    NOT `'limit'`: the caller set no such limit, and telling them to raise
	*    one they already set above the budget would teach a remedy that cannot
	*    work (see {@link CherryReadSnapshot.messagesResumeCursor}).
	*
	* The verdict describes the walk that ACTUALLY happened, so the page
	* aggregate's own verdict is only inherited when the byte arm did not fire —
	* a walk the budget cut is not the page aggregate's `'limit'`/`'safety-bound'`
	* stop, even when the page aggregate also ran out.
	*
	* `resume` is where this walk starts (issue #26; absent = the newest
	* message). It is handed to `#aggregate` as the walk's own starting point, so
	* `limit` bounds what comes back FROM there, and the stop point is derived
	* from where THIS walk ended — never from the caller's token. That is what
	* makes repeated resumes a chain rather than a loop.
	*/
	async #readOnce(connection, sessionId, limit, resume, images) {
		if (images !== void 0) {
			images.images = 0;
			images.bytes = 0;
			images.sniffAttempts = 0;
		}
		const sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId });
		const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
		const historyRevision = session["historyRevision"];
		if (typeof historyRevision !== "string") throw new Error(`agent.sessions.get returned no historyRevision for session ${sessionId}`);
		const messageList = messageListRequest(connection);
		let userTurnCount;
		let firstPage = true;
		const page = await this.#aggregate(connection, "agent.messages.list", {
			sessionId,
			historyRevision,
			...messageList.params
		}, (result) => {
			if (firstPage) {
				firstPage = false;
				const count = result["userTurnCount"];
				if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) userTurnCount = count;
			}
			return {
				...arrayOf(result["items"]),
				nextCursor: result["nextCursor"]
			};
		}, {
			limit,
			safetyBound: MAX_AGGREGATE_LIMIT,
			maxPerPage: messageList.maxPerPage,
			resume: resume === void 0 ? void 0 : resume.kind === "cursor" ? {
				kind: "cursor",
				cursor: resume.cursor
			} : {
				kind: "anchor",
				messageId: resume.messageId,
				idOf: (raw) => {
					const id = messageIdOf(raw);
					return id === "" ? void 0 : id;
				}
			}
		});
		const messages = [];
		let projectedBytes = 0;
		let outOfBudget = false;
		for (const raw of page.items) {
			const message = await this.#projectMessage(connection, sessionId, raw, images === void 0 ? {} : { images });
			messages.push(message);
			projectedBytes += JSON.stringify(message).length;
			if (projectedBytes >= AGGREGATE_BYTES) {
				outOfBudget = true;
				break;
			}
		}
		const exhausted = outOfBudget && (messages.length < page.items.length || page.truncated);
		const truncated = exhausted || page.truncated;
		const truncationReason = exhausted ? "aggregate-bytes" : page.truncationReason;
		const resumeToken = messageResumeToken(page, messages.length, messages[messages.length - 1]?.messageId);
		return {
			session,
			messages,
			truncated,
			...truncationReason === void 0 ? {} : { truncationReason },
			...truncated && resumeToken !== void 0 ? { messagesResumeCursor: resumeToken } : {},
			...userTurnCount === void 0 ? {} : { userTurnCount }
		};
	}
	/**
	* One message: obtain its parts under the message's OWN revision, then resolve
	* each part's content.
	*
	* THE ONE PROJECTION every face uses (`cherry_read` and the terminal/timeout/
	* idle aggregates), which is why the read cache lives HERE and nowhere else:
	* the parts lookup is at the top, the store right after a miss, and no caller
	* keeps a second path.
	*
	* TWO STEPS, and the cache sits between them on purpose:
	*
	*  1. THE LIST — the parts RECORDS, from `agent.parts.list` or, on a hit, from
	*     the cached page ({@link CherryToolEngine.#cachedPartsPage}). Fenced by
	*     the row's message revision, which is the peer's own rule (it refuses
	*     `agent.parts.list` with `REVISION_EXPIRED` for a stale
	*     `messageRevision`). A hit is therefore the list a fresh walk would have
	*     returned UNDER THAT RULE — no stronger: the revision is
	*     `String(Date.parse(updatedAt))`, a millisecond clock, so two writes
	*     inside one millisecond keep the revision equal while the parts differ.
	*     That is the protocol's own assumption about the fence, shared by every
	*     revision-checked operation, not something the cache introduces.
	*  2. THE PROJECTION — {@link CherryToolEngine.#projectPart} over those
	*     records, which fetches and sha256-verifies every `{ref}`. This step runs
	*     on EVERY read, hit or miss: the revision fence says nothing about the
	*     content store behind a ref, so the cache must never be able to serve
	*     unverified bytes. A missed re-walk therefore costs one
	*     `agent.parts.list`; a hit costs zero of those and still pays every
	*     content read it owes.
	*/
	async #projectMessage(connection, sessionId, raw, options = {}) {
		const messageId = messageIdOf(raw);
		const revision = String(raw["revision"] ?? "");
		let page = this.#cachedPartsPage(connection.record.deviceId, messageId, revision);
		if (page === void 0) {
			page = await this.#aggregate(connection, "agent.parts.list", {
				sessionId,
				messageId,
				messageRevision: revision
			}, (result) => ({
				...arrayOf(result["items"]),
				nextCursor: result["nextCursor"]
			}), {
				limit: Number.POSITIVE_INFINITY,
				safetyBound: this.#partsSafetyBound,
				maxPerPage: PARTS_LIST_PAGE_CLAMP,
				deadline: options.deadline
			});
			this.#rememberPartsPage(connection.record.deviceId, messageId, revision, page);
		}
		const parts = [];
		for (const part of page.items) parts.push(await this.#projectPart(connection, sessionId, part, options));
		const partsTruncated = page.truncated ? page.truncationReason ?? "safety-bound" : void 0;
		const unavailableParts = parts.filter((part) => part.unavailable !== void 0).length;
		const incomplete = unavailableParts > 0 || partsTruncated !== void 0;
		const failure = projectMessageFailure(raw);
		return {
			messageId,
			revision,
			role: String(raw["role"] ?? ""),
			status: String(raw["status"] ?? ""),
			...failure === void 0 ? {} : { failure },
			parts,
			...partsTruncated === void 0 ? {} : {
				partsTruncated,
				...page.nextCursor === void 0 ? {} : { partsResumeCursor: page.nextCursor }
			},
			...incomplete ? { incomplete: true } : {},
			...unavailableParts > 0 ? { unavailableParts } : {}
		};
	}
	/**
	* One part, with `{ref}` content resolved through `agent.content.read`.
	*
	* The slices are reassembled in ≤24 KiB steps and the WHOLE content's sha256
	* (what the ref advertises, and what the peer returns on every slice) is
	* verified against the reassembled bytes before any text is handed back.
	*/
	async #projectPart(connection, sessionId, raw, options = {}) {
		const partId = String(raw["partId"] ?? "");
		const revision = String(raw["revision"] ?? "");
		const kind = String(raw["kind"] ?? "");
		const content = isRecord$1(raw["content"]) ? raw["content"] : {};
		if (kind === "file") {
			const face = this.#attachmentFace(kind, raw, content);
			const projected = options.images === void 0 ? void 0 : await this.#projectImagePart(connection, sessionId, raw, content, face, options.images, options.deadline);
			return {
				partId,
				kind,
				revision,
				content: "",
				...face,
				...projected?.image === void 0 ? {} : { image: projected.image },
				...projected?.omitted === true ? { imagesOmitted: "cap" } : {},
				...projected?.unavailable === void 0 ? {} : { unavailable: projected.unavailable },
				...typeof raw["state"] === "string" ? { state: raw["state"] } : {},
				...typeof raw["toolName"] === "string" ? { toolName: raw["toolName"] } : {},
				...typeof raw["toolCallId"] === "string" ? { toolCallId: raw["toolCallId"] } : {}
			};
		}
		let text;
		if (typeof content["text"] === "string") text = content["text"];
		else if (isRecord$1(content["ref"])) try {
			const refusal = this.#externalizedRefusal(content["ref"]);
			if (refusal !== void 0) throw refusal;
			text = await this.#readExternalized(connection, sessionId, content["ref"], options.deadline);
		} catch (error) {
			if (!this.#degradableReadFailure(error)) throw error;
			return {
				partId,
				kind,
				revision,
				content: "",
				unavailable: unavailableReason(error),
				...typeof raw["state"] === "string" ? { state: raw["state"] } : {},
				...typeof raw["toolName"] === "string" ? { toolName: raw["toolName"] } : {},
				...typeof raw["toolCallId"] === "string" ? { toolCallId: raw["toolCallId"] } : {}
			};
		}
		else text = "";
		const legacy = this.#legacyAttachment(kind, raw, text);
		return {
			partId,
			kind,
			revision,
			content: legacy === void 0 ? text : legacy.remainder,
			...legacy === void 0 ? this.#attachmentFace(kind, raw, content) : this.#attachmentFace(kind, raw, content, legacy.record),
			...typeof raw["state"] === "string" ? { state: raw["state"] } : {},
			...typeof raw["toolName"] === "string" ? { toolName: raw["toolName"] } : {},
			...typeof raw["toolCallId"] === "string" ? { toolCallId: raw["toolCallId"] } : {}
		};
	}
	/**
	* The per-CALL image budget for one `cherry_read(includeImages: true)`
	* (#307).
	*
	* The deployment's own `imageLimits` can only TIGHTEN the engine defaults: a
	* host that accepts two images per message must not be asked for four, and a
	* host with a 1 MiB message budget must not be handed 8. `maxImageBytes` is
	* kept separately because it is a PER-IMAGE refusal (a single picture the
	* store would reject), while `maxBytes` is the call-wide sum.
	*/
	#imageBudget(attachments) {
		const limits = attachments.imageLimits;
		const floor = (value) => Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
		const maxImages = Math.min(this.#readImagesPerCall, floor(limits.maxImagesPerMessage));
		return {
			attachments,
			maxImages,
			maxBytes: Math.min(this.#readImageBytesPerCall, floor(limits.maxMessageImageBytes)),
			maxImageBytes: floor(limits.maxImageBytes),
			images: 0,
			bytes: 0,
			sniffAttempts: 0,
			maxSniffs: maxImages * 4
		};
	}
	/**
	* Prove the CALLING ROUTE accepts image input before a single image byte is
	* fetched (#307).
	*
	* Deliberately the same gate `read_image` applies: the session's latest routed
	* provider/model is read from the request header first and the agent options
	* second, then the host's `llm.resolveModelInfo` must declare `image` among
	* the input modalities. A text-only route is refused HERE, before any
	* `agent.content.read`, so the caller is never charged for bytes it could not
	* display — and never handed a silent "no image" answer for a route that
	* would have refused it.
	*
	* `exec` is optional on the host contract (a nested/PTC dispatch may arrive
	* without an agent); that case cannot resolve a route and is refused with the
	* same guidance as a missing provider/model.
	*/
	async #assertImageCapableRoute(exec) {
		const agent = exec?.agent;
		if (!isRecord$1(agent)) throw new Error(IMAGE_ROUTE_UNRESOLVED);
		const options = isRecord$1(agent["options"]) ? agent["options"] : {};
		const session = isRecord$1(agent["session"]) ? agent["session"] : {};
		let header;
		if (typeof session["requestHeader"] === "function") header = session["requestHeader"]();
		const config = isRecord$1(header) && isRecord$1(header["config"]) ? header["config"] : {};
		const provider = optionalString(config["provider"]) ?? optionalString(options["provider"]);
		const model = optionalString(config["model"]) ?? optionalString(options["model"]);
		const llm = this.#deps.llm?.();
		if (provider === void 0 || model === void 0 || llm === void 0) throw new Error(IMAGE_ROUTE_UNRESOLVED);
		const active = await llm.resolveModelInfo(provider, model, exec?.signal);
		if (active.inputModalities === void 0 || !active.inputModalities.includes("image")) throw new Error(`cannot read images from this session: model "${model}" does not declare image input; switch to an image-capable model to read images`);
	}
	/**
	* The first bytes of a ref, read ONLY to identify its format (#396).
	*
	* Unverified on purpose, and it must stay that way: a sniff decides whether a
	* part is worth a full walk, so spending the walk's sha256 budget on it would
	* defeat the point. The bytes it returns never leave this method — no caller
	* stores them, returns them, or counts them as content — and the walk that
	* follows re-reads the same prefix and certifies the whole.
	*
	* Every failure is `undefined`: a guess that cannot be made is not an error,
	* and a part this face does not own must not turn into a failed read. It still
	* takes a content-gate slot, because the request it makes is real.
	*/
	async #sniffImageMediaType(connection, sessionId, ref, deadline) {
		const contentId = String(ref["contentId"] ?? "");
		const revision = String(ref["revision"] ?? "");
		let releaseSlot;
		try {
			releaseSlot = await this.#contentGate.acquire(deadline?.instant);
			const slice = await connection.rpc.request("agent.content.read", {
				sessionId,
				contentId,
				revision,
				offset: "0",
				maxBytes: 512
			}, deadline === void 0 ? void 0 : { deadline: deadline.instant });
			if (String(slice["offset"] ?? "") !== "0" || String(slice["contentId"] ?? "") !== contentId || String(slice["revision"] ?? "") !== revision) return;
			const data = typeof slice["dataBase64"] === "string" ? slice["dataBase64"] : "";
			if (data.length > Math.ceil(512 / 3) * 4) return void 0;
			return imageMediaTypeFromHeader(Buffer.from(data, "base64"));
		} catch {
			return;
		} finally {
			releaseSlot?.();
		}
	}
	/**
	* One `kind: 'file'` part's IMAGE, under the call's budget (#307).
	*
	* Three outcomes, none of which fails the read by itself:
	*
	*  - `image` — the peer's bytes were fetched through the verified walk, their
	*    sha256 matched, and the host attachment store committed them.
	*  - `omitted: true` — the call's image count/byte budget (or the deployment's
	*    own per-image/message limits) had no room, or the probe budget could not
	*    tell whether the part held a picture at all. The part keeps its metadata
	*    and says `imagesOmitted: 'cap'`.
	*  - `unavailable` — the store refused the image (`AttachmentError`), or the
	*    peer could not serve the bytes (the degradable class). Same treatment as
	*    a failed text ref: the part stays, the loss is named.
	*
	* An INTEGRITY failure still throws: unverified bytes are never handed to the
	* attachment store, let alone to the model.
	*
	* Returns `{}` for a part this face does not own — a non-image, a media type
	* the deployment does not accept, or a `file` record with no ref.
	*/
	async #projectImagePart(connection, sessionId, raw, content, face, images, deadline) {
		const ref = isRecord$1(raw["ref"]) ? raw["ref"] : isRecord$1(content["ref"]) ? content["ref"] : void 0;
		const declaredType = face.mediaType?.toLowerCase();
		if (ref === void 0) return {};
		const accepted = images.attachments.imageLimits.mediaTypes;
		let mediaType = declaredType !== void 0 && declaredType.startsWith("image/") && accepted.includes(declaredType) ? declaredType : void 0;
		if (mediaType === void 0) {
			if (!isUnlabelled(declaredType)) return {};
			if (images.sniffAttempts >= images.maxSniffs) return { omitted: true };
			images.sniffAttempts += 1;
			const sniffed = await this.#sniffImageMediaType(connection, sessionId, ref, deadline);
			if (sniffed === void 0 || !accepted.includes(sniffed)) return {};
			mediaType = sniffed;
		}
		const declared = declaredRefBytes(ref);
		if (images.images >= images.maxImages) return { omitted: true };
		if (declared !== void 0) {
			if (declared > images.maxImageBytes) return { omitted: true };
			if (images.bytes + declared > images.maxBytes) return { omitted: true };
		}
		const remaining = images.maxBytes - images.bytes;
		if (remaining <= 0) return { omitted: true };
		let releaseSlot;
		try {
			releaseSlot = await this.#contentGate.acquire(deadline?.instant);
			const bytes = await this.#readVerifiedBytes(connection, sessionId, ref, remaining, deadline);
			const sniffedType = imageMediaTypeFromHeader(bytes);
			const effective = sniffedType !== void 0 && accepted.includes(sniffedType) ? sniffedType : mediaType;
			const saved = await images.attachments.saveImage({
				data: bytes,
				mediaType: effective,
				...face.name === void 0 ? {} : { name: face.name }
			});
			images.images += 1;
			images.bytes += bytes.length;
			return { image: {
				attachmentId: saved.attachmentId,
				mediaType: saved.mediaType,
				bytes: saved.bytes,
				width: saved.width,
				height: saved.height,
				...saved.name === void 0 ? {} : { name: saved.name }
			} };
		} catch (error) {
			if (error instanceof ContentByteCapError) return { omitted: true };
			if (!this.#degradableReadFailure(error)) throw error;
			return { unavailable: unavailableReason(error) };
		} finally {
			releaseSlot?.();
		}
	}
	/**
	* The ONE place a legacy `data` part is recognised as an attachment: the
	* structural discriminator, the JSON parse, and the lossless CONTENT rule.
	*
	* The legal legacy face is `{kind: 'data', name: 'file', content: {text:
	* '{\"mediaType\":…,\"filename\":…}'}}` — the metadata SERIALIZED AS JSON in
	* `content.text`, observed on the wire (2.1.7 desktop, image upload,
	* 2026-10-22). An OBJECT inside `content` is not producible by a conforming
	* peer at all: the pinned protocol 0.7.0 types `content` as a strict
	* `{text}` | `{ref}` union, so the old documentation described a shape no
	* peer can emit — and the real one was never lifted, which is how an image
	* upload reached a model as a JSON blob.
	*
	* WHY THE NAME IS THE DISCRIMINATOR, and why it is not a heuristic: the
	* desktop labels every `data` part with its data KIND in `name` — an
	* attachment is `'file'`, a task event is `'data-compaction-anchor'`, an
	* error is `'data-error'` — and the protocol types that field as an
	* `opaqueId`. This lift therefore REQUIRES the label to be the literal
	* `'file'` rather than ASSUMING every peer sets one: a `data` part that
	* carries no name reads as no name, is not lifted, and passes through
	* untouched. Several of those payloads are JSON too, so "the text parses"
	* proves nothing; `'file'` is the one label that means "this is an
	* attachment".
	*
	* NOTHING IS EVER DEGRADED: a text that does not parse, parses to a
	* non-record, or carries neither `mediaType` nor `filename` as a string is
	* not an attachment, and the part passes through COMPLETELY unchanged
	* (`remainder` is the raw text, no field is lifted) — this runs on every
	* `data` part of every read, so a throw here would take down the whole
	* snapshot.
	*
	* THE CONTENT RULE: `remainder` is EMPTY when every key of the record is one
	* this face projects (`mediaType`, `filename`) — the metadata is fully
	* represented, and a model sees structure rather than a blob. A record
	* carrying ANY other key keeps its raw text, so a field we do not project is
	* never silently dropped (lossless by default). That promise is about KEYS: a
	* key we DO project whose value is not a string (say `mediaType: 123`) is
	* counted as represented — the key survives — and reports no field, because
	* this face lifts strings only. Emptied text therefore means "every key was
	* one of ours", not "every value produced a field".
	*/
	#legacyAttachment(kind, raw, text) {
		if (kind !== "data" || optionalString(raw["name"]) !== "file") return void 0;
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			return;
		}
		if (!isRecord$1(parsed)) return void 0;
		if (optionalString(parsed["filename"]) === void 0 && optionalString(parsed["mediaType"]) === void 0) return;
		const everythingLifted = Object.keys(parsed).every((key) => key === "mediaType" || key === "filename");
		return {
			record: parsed,
			remainder: everythingLifted ? "" : text
		};
	}
	/**
	* The descriptive metadata of an attachment part — and deliberately NOT a
	* way to reach its bytes.
	*
	* Two legal faces are covered, because both are inside the verified range and
	* they disagree about where the metadata lives:
	*
	*  - **Cherry ≥ 2.1.5** — `{kind: 'file', name, ref}`, ref at the TOP level.
	*  - **legacy** — `{kind: 'data', name: 'file', content: {text: '<JSON>'}}`,
	*    the metadata as JSON TEXT. {@link CherryToolEngine.#legacyAttachment}
	*    parses it and passes the record in here.
	*
	* A THIRD arm — a `data` part carrying `{mediaType, filename}` as an OBJECT
	* inside `content` — is schema-ILLEGAL under the pinned protocol (see the
	* docblock above) and stays as a DEFENSIVE lift for a peer that violates it.
	* It is not the 2.1.4 projection: that story was wrong, and a misbehaving
	* peer's parts are not re-validated client-side, so the guarded arm costs
	* nothing and covers exactly the peer it was written for.
	*
	* Only string fields are lifted: a null `filename` (the peer's explicit "no
	* name") stays absent rather than becoming the string "null". Anything a
	* caller needs beyond this — the bytes — stays behind `agent.content.read`,
	* which this plugin does not call for a file part.
	*
	* WHEN A PARSED `metadata` RECORD IS PRESENT IT IS AUTHORITATIVE. A legacy
	* attachment's record can arrive externalized as `{ref}`, and that ref is the
	* peer's serialization ENVELOPE, not the attachment's description: its
	* `mediaType` is the literal `'text/plain'` the envelope is labelled with and
	* its `byteLength` is the JSON metadata's own byte count. Letting either
	* outrank the record would report `text/plain` as an image's media type and a
	* size that is not the file's — so the record wins the media type, and this
	* face reports NO `byteLength` at all (a legacy `data` part carries none). The
	* `file` arm is untouched: there the ref IS the file's own description.
	*/
	#attachmentFace(kind, raw, content, metadata) {
		if (kind !== "file" && kind !== "data") return {};
		const ref = isRecord$1(raw["ref"]) ? raw["ref"] : isRecord$1(content["ref"]) ? content["ref"] : {};
		const name = kind === "file" ? optionalString(raw["name"]) : optionalString(metadata?.["filename"]) ?? optionalString(content["filename"]);
		const mediaType = kind === "data" && metadata !== void 0 ? optionalString(metadata["mediaType"]) ?? optionalString(content["mediaType"]) : optionalString(ref["mediaType"]) ?? optionalString(metadata?.["mediaType"]) ?? optionalString(content["mediaType"]);
		const byteLength = kind === "file" ? optionalString(ref["byteLength"]) : void 0;
		return {
			...name === void 0 ? {} : { name },
			...mediaType === void 0 ? {} : { mediaType },
			...byteLength === void 0 ? {} : { byteLength }
		};
	}
	/**
	* Whether one `{ref}` read failure may DEGRADE (the part is marked
	* unavailable) rather than fail the whole `cherry_read`.
	*
	* The line is drawn at WHO COULD BE TRUSTED, not at how inconvenient the
	* failure is:
	*
	*  - **Degradable** — the peer refused or could not complete the read: a
	*    `NOT_FOUND` pin, a transient RPC failure, a non-advancing cursor. Nothing
	*    was returned, so there is nothing to misreport; the honest report is
	*    "this part's text could not be read", and the rest of the snapshot is
	*    still exactly what the peer said it was.
	*  - **NOT degradable — an INTEGRITY failure.** The peer DID answer and the
	*    reassembled bytes do NOT match the digest the ref advertises. Those bytes
	*    are provably not the content the ref describes, so degrading would hand
	*    back a snapshot that looks complete while containing content the peer
	*    never certified. That is worse than an error: the caller cannot tell it
	*    apart from a good read. It keeps failing loudly.
	*  - **NOT degradable — a RATE LIMIT.** A `RATE_LIMITED` refusal is
	*    SESSION-wide, not part-specific: the peer refused the arrival, it did not
	*    fail to serve THIS part. Degrading would hand back a "complete" message
	*    whose text is empty for a reason the caller could act on (wait and ask
	*    again) — and if one slice is refused the others will be too, so the
	*    snapshot would be missing precisely what was requested. The connection
	*    already waited out `retryAfterMs` and replayed the slice ONCE, so a
	*    second refusal is a real failure and the whole read fails with it.
	*
	* The discriminator is the DIGEST CHECK specifically, which is why
	* {@link CherryToolEngine.#readExternalized} marks it: matching on message
	* text would break the moment the wording changed. The rate-limit arm keys on
	* the peer's REASON, never on wording.
	*/
	#degradableReadFailure(error) {
		if (error instanceof ContentIntegrityError) return false;
		return failureReason(error) !== "RATE_LIMITED";
	}
	/**
	* The pre-flight refusal of a `{ref}` whose DECLARED size is above the cap —
	* one implementation, two callers.
	*
	* The projection calls it BEFORE queueing for a content-read slot (issue #39
	* review, finding 2), so an unreadable ref never waits for capacity it cannot
	* use and never reports the gate's deadline as its reason. The walk itself
	* re-checks the same bound against the budget it was handed
	* ({@link CherryToolEngine.#readVerifiedBytes}), which is the arm the image
	* face relies on for its per-call byte budget.
	*
	* A plain Error on purpose: this is the DEGRADABLE class (see
	* {@link CherryToolEngine.#degradableReadFailure}), so one oversized ref
	* costs that part's text, not the whole snapshot.
	*/
	#externalizedRefusal(ref) {
		const contentId = String(ref["contentId"] ?? "");
		const declaredBytes = declaredRefBytes(ref);
		if (declaredBytes === void 0 || declaredBytes <= this.#externalizedByteCap) return void 0;
		return /* @__PURE__ */ new Error(`{ref} ${contentId} declares ${declaredBytes} bytes, above the ${this.#externalizedByteCap}-byte limit for externalized content; not read`);
	}
	/**
	* Paginate `agent.content.read` over one `{ref}`, verify its sha256, and
	* decode the certified bytes as legal UTF-8.
	*
	* The decode is the TEXT face's rule, and it runs INSIDE the gated walk
	* (#367): a digest certifies bytes, not text, and a lenient decode would
	* rewrite every illegal sequence to U+FFFD and hand the model substitution
	* characters as though they were the part's content. So it is FATAL — content
	* that is not legal UTF-8 fails like any other unreadable content
	* (degradable, per part) rather than being silently mangled. The decoder also
	* applies the standard encoding rule of DROPPING a leading U+FEFF — what the
	* official reducer's decode does too, and what keeps an invisible zero-width
	* character out of the model's context. The image face (#307) deliberately
	* stops at the bytes and never reaches this decode.
	*/
	async #readExternalized(connection, sessionId, ref, deadline) {
		if (deadline !== void 0) return this.#walkExternalized(connection, sessionId, ref, deadline);
		const key = [
			sessionId,
			String(ref["contentId"] ?? ""),
			String(ref["revision"] ?? ""),
			String(declaredRefBytes(ref) ?? ""),
			String(ref["sha256"] ?? ""),
			String(this.#externalizedByteCap)
		].join("\0");
		let walks = this.#contentWalks.get(connection);
		if (walks === void 0) {
			walks = /* @__PURE__ */ new Map();
			this.#contentWalks.set(connection, walks);
		}
		const inFlight = walks.get(key);
		if (inFlight !== void 0) return inFlight;
		const walk = this.#walkExternalized(connection, sessionId, ref, deadline);
		walks.set(key, walk);
		const forget = () => {
			if (walks.get(key) === walk) walks.delete(key);
		};
		walk.then(forget, forget);
		return walk;
	}
	/**
	* ONE content walk AND its decode, holding the process-wide gate slot for
	* both (issue #39) — slices, digest, and the decoded string.
	*
	* The slot lives HERE rather than at the call site so that a caller joining a
	* walk already in flight takes no slot at all (#365). The DECODE lives here
	* for the same reason the slot does: `ContentReadGate` exists to bound the
	* assembly peak, and `src/AGENTS.md` counts the decoded string as the third
	* copy (3 × the ref's size), so decoding after the slot was released would
	* leave that third copy unbounded (#367). The coalesced value is therefore
	* text: immutable, and already past the decode the joiner would repeat.
	*/
	async #walkExternalized(connection, sessionId, ref, deadline) {
		const releaseSlot = await this.#contentGate.acquire(deadline?.instant);
		try {
			const bytes = await this.#readVerifiedBytes(connection, sessionId, ref, this.#externalizedByteCap, deadline);
			try {
				return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
			} catch {
				throw new Error(`agent.content.read for ${String(ref["contentId"] ?? "")} returned bytes that are not valid UTF-8; not decoded`);
			}
		} finally {
			releaseSlot();
		}
	}
	/**
	* Paginate `agent.content.read` over one `{ref}` and verify its sha256,
	* returning the CERTIFIED BYTES — no decode (#307 factors this out of the
	* text walk so the image face can reuse it).
	*
	* `byteCap` is the budget THIS read may spend. The text face passes
	* {@link MAX_EXTERNALIZED_BYTES}; the image face passes what remains of the
	* per-call image byte budget, and maps a {@link ContentByteCapError} to
	* `imagesOmitted: 'cap'` rather than to a failed part.
	*
	* THE MEMORY CONTRACT (issue #7). {@link MAX_EXTERNALIZED_BYTES} caps ONE
	* ref, and this walk holds its content at roughly 3x that cap at its peak:
	* the decoded slice buffers and the single concatenation the digest needs.
	* Three copies is the price of never hashing a buffer that the caller could
	* mutate, and it is paid ONE REF AT A TIME by this engine's walks — messages
	* and parts are projected sequentially, so an aggregate's own peak is one
	* ref's. The slice window (#329) adds at most eight undecoded `dataBase64`
	* strings — one 24 KiB slice each, so ~192 KiB, NOT eight record caps. It is
	* NOT a process-wide bound: independent reads (separate tool calls) in flight
	* together multiply the peak by their count. What bounds that count is the
	* {@link ContentReadGate} a caller holds for this REF — across the whole
	* projection, `saveImage` included, never per slice — so this method acquires
	* nothing itself.
	*/
	async #readVerifiedBytes(connection, sessionId, ref, byteCap, deadline) {
		const contentId = String(ref["contentId"] ?? "");
		const revision = String(ref["revision"] ?? "");
		const declaredSha = typeof ref["sha256"] === "string" ? ref["sha256"] : void 0;
		const declaredBytes = declaredRefBytes(ref);
		if (declaredBytes !== void 0 && declaredBytes > byteCap) throw new ContentByteCapError(`{ref} ${contentId} declares ${declaredBytes} bytes, above the ${byteCap}-byte limit for this read; not read`);
		const maxSlices = declaredBytes !== void 0 && Number.isSafeInteger(declaredBytes) ? Math.max(1, Math.ceil(Math.min(declaredBytes, byteCap) / this.#contentReadSliceBytes)) : DEFAULT_CONTENT_SLICE_BOUND;
		let offset = "0";
		let sha;
		let complete = false;
		let read = 0;
		const chunks = [];
		const hash = createHash("sha256");
		const inFlight = [];
		const requestSlice = (at) => {
			const promise = connection.rpc.request("agent.content.read", {
				sessionId,
				contentId,
				revision,
				offset: at,
				maxBytes: this.#contentReadSliceBytes
			}, deadline === void 0 ? void 0 : { deadline: deadline.instant }).then((answer) => answer);
			promise.catch(() => {});
			return promise;
		};
		const discardWindow = () => {
			inFlight.length = 0;
		};
		let stride;
		let issued = 0;
		for (let sliceIndex = 0; sliceIndex < maxSlices; sliceIndex += 1) {
			while (inFlight.length < CONTENT_READ_WINDOW && (inFlight.length === 0 || issued < maxSlices)) {
				const at = inFlight.length === 0 ? offset : stride === void 0 ? void 0 : String(BigInt(offset) + BigInt(inFlight.length * stride));
				if (at === void 0) break;
				inFlight.push(requestSlice(at));
				issued += 1;
			}
			const slice = await inFlight.shift();
			const echoedOffset = String(slice["offset"] ?? "");
			if (echoedOffset !== offset) throw new ContentIntegrityError(`agent.content.read for ${contentId} echoed offset ${echoedOffset} at slice ${sliceIndex + 1}, expected ${offset}; refusing to splice bytes at an unrequested position`);
			const echoedContentId = String(slice["contentId"] ?? "");
			if (echoedContentId !== contentId) throw new ContentIntegrityError(`agent.content.read for ${contentId} echoed contentId ${echoedContentId} at slice ${sliceIndex + 1}, expected ${contentId}`);
			const echoedRevision = String(slice["revision"] ?? "");
			if (echoedRevision !== revision) throw new ContentIntegrityError(`agent.content.read for ${contentId} echoed revision ${echoedRevision} at slice ${sliceIndex + 1}, expected ${revision}`);
			const data = typeof slice["dataBase64"] === "string" ? slice["dataBase64"] : "";
			const cap = byteCap;
			if (read + Math.ceil(data.length / 4) * 3 > cap + 2) throw new ContentByteCapError(`agent.content.read for ${contentId} exceeded the ${cap}-byte limit for this read; not read`);
			const chunk = Buffer.from(data, "base64");
			const sliceSha = typeof slice["sha256"] === "string" ? slice["sha256"] : void 0;
			if (sliceSha !== void 0 && declaredSha !== void 0 && sliceSha !== declaredSha) throw new Error(`agent.content.read for ${contentId} returned a sha256 at slice ${sliceIndex + 1} (offset ${offset}) that disagrees with the ref (slice ${sliceSha}, ref ${declaredSha}); refusing to certify either`);
			hash.update(chunk);
			chunks.push(chunk);
			read += chunk.length;
			if (read > cap) throw new ContentByteCapError(`agent.content.read for ${contentId} exceeded the ${cap}-byte limit for this read; not read`);
			if (typeof slice["sha256"] === "string") sha = slice["sha256"];
			if (slice["eof"] === true) {
				complete = true;
				break;
			}
			const next = slice["nextOffset"];
			if (typeof next !== "string" || next === offset) throw new ContentIntegrityError(`agent.content.read for ${contentId} did not advance (offset ${offset})`);
			const full = chunk.length === this.#contentReadSliceBytes;
			const contiguous = next === String(BigInt(offset) + BigInt(chunk.length));
			if (full && contiguous) stride = chunk.length;
			else if (stride !== void 0 || inFlight.length > 0) {
				stride = void 0;
				discardWindow();
			}
			offset = next;
		}
		if (!complete) throw new ContentIntegrityError(`agent.content.read for ${contentId} did not reach eof within ${maxSlices} slice(s); refusing to aggregate a partial content`);
		if (sha !== void 0 && declaredSha !== void 0 && sha !== declaredSha) throw new Error(`agent.content.read for ${contentId} returned a sha256 that disagrees with the ref (slice ${sha}, ref ${declaredSha}); refusing to certify either`);
		const expected = sha ?? declaredSha;
		if (expected === void 0) throw new ContentIntegrityError(`agent.content.read for ${contentId} returned no sha256 to verify`);
		const actual = hash.digest("hex");
		if (actual !== expected) throw new ContentIntegrityError(`agent.content.read for ${contentId} failed its sha256 check (expected ${expected}, got ${actual})`);
		return Buffer.concat(chunks);
	}
	#eventsTool() {
		return defineCherryTool({
			name: "cherry_events",
			description: "Read the session's buffered events newer than `cursor`, delivering them and then acknowledging the advanced cursor to the peer. While the window has dropped no events, every cursor this plugin handed out is servable, including the baseline `cherry_send`/`cherry_wait` report on an empty window. Once the window DISCARDS events, the boundary it reports is not: that boundary and everything below it answer a structured `cursor-out-of-window` verdict, and only positions strictly past it are served — rebuild the baseline with `cherry_read` and resume from that instead. The answer is `{events, nextCursor}`; pass that `nextCursor` back as `cursor` on the next call to continue from it.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session whose events to read."
					},
					cursor: {
						type: "object",
						properties: {
							sessionId: { type: "string" },
							streamEpoch: { type: "string" },
							seq: { type: "string" }
						},
						required: [
							"sessionId",
							"streamEpoch",
							"seq"
						],
						additionalProperties: false,
						description: "Resume point: the last cursor the caller consumed."
					}
				},
				required: ["device", "sessionId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const subscriptions = this.#deps.subs(record.deviceId);
				await this.#ensureSubscription(record.deviceId, sessionId);
				const cursor = readCursor(args["cursor"]);
				const result = subscriptions.read(sessionId, cursor);
				if ("error" in result) return {
					error: "cursor-out-of-window",
					message: `the requested cursor is before the cache window start for session ${sessionId}, or at it after the cache discarded events; the window can no longer prove continuity from that position. Use cherry_read to rebuild the baseline, or cherry_events with no cursor to read the whole retained window`,
					windowStart: this.#windowStart(subscriptions, sessionId)
				};
				try {
					await subscriptions.ack(sessionId, result.nextCursor);
				} catch (error) {
					console.warn(`[cherry-remote] acknowledging session ${sessionId} at ${result.nextCursor.seq} failed: ` + failureText(error));
					this.#reEnsureInBackground(record.deviceId, sessionId);
				}
				return {
					events: result.events,
					nextCursor: result.nextCursor
				};
			}
		});
	}
	#createTool() {
		return defineCherryTool({
			name: "cherry_create",
			description: "Create a session in an agent workspace. The workspace selection is MANDATORY and explicit: pass `workspaceId` for a registered workspace, or `workspace: \"system\"` for the system workspace (which has no enumerable id). There is no implicit default. The receipt carries only the sessionId, so the workspace identity is read back through agent.sessions.get. On desktop 2.2.5+ a `modelId`+`providerId` PAIR pins the model the new session runs on (list the pairs with `cherry_models`); on an older desktop a pair is refused with `model-selection-unsupported` rather than silently ignored.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					agentId: {
						type: "string",
						description: "The agent that owns the new session."
					},
					workspaceId: {
						type: "string",
						description: "The registered workspace to create the session in. Mutually exclusive with `workspace`."
					},
					workspace: {
						type: "string",
						enum: ["system"],
						description: "The literal \"system\" selects the system workspace. Mutually exclusive with `workspaceId`."
					},
					title: {
						type: "string",
						description: "Optional session title."
					},
					modelId: {
						type: "string",
						description: "The model id for the NEW session (desktop 2.2.5+ only). Must be passed together with `providerId`; list the pairs with `cherry_models`."
					},
					providerId: {
						type: "string",
						description: "The provider id that owns `modelId` (desktop 2.2.5+ only). Must be passed together with `modelId`."
					},
					commandId: {
						type: "string",
						description: "Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely."
					}
				},
				required: ["device", "agentId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const agentId = requiredString(args, "agentId");
				const workspaceId = optionalString(args["workspaceId"]);
				const system = args["workspace"] === "system";
				const title = optionalString(args["title"]);
				if (workspaceId !== void 0 && system) return {
					error: "invalid-workspace-selection",
					message: "specify either `workspaceId` or `workspace: \"system\"`, not both"
				};
				if (workspaceId === void 0 && !system) return {
					error: "workspace-required",
					message: "a workspace selection is required: pass `workspaceId` for a registered workspace, or `workspace: \"system\"` for the system workspace"
				};
				if (args["workspace"] !== void 0 && !system) return {
					error: "invalid-workspace-selection",
					message: "`workspace` accepts exactly the literal \"system\""
				};
				const chosen = sessionModelArgument(args, connection.limits);
				if ("error" in chosen) return chosen;
				let receipt;
				try {
					receipt = await this.#command(connection, "agent.sessions.create", {
						commandId: this.#commandId(args),
						agentId,
						...system ? { workspace: { kind: "system" } } : { workspaceId },
						...title === void 0 ? {} : { title },
						...chosen.model === void 0 ? {} : { model: chosen.model }
					});
				} catch (error) {
					const verdict = chosen.model === void 0 ? void 0 : modelUnavailableVerdict(error, chosen.model);
					if (verdict !== void 0) return verdict;
					throw error;
				}
				const sessionId = typeof receipt["sessionId"] === "string" ? receipt["sessionId"] : void 0;
				if (sessionId === void 0) return receipt;
				const sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId });
				const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
				const created = {
					sessionId,
					device: record.deviceId,
					...typeof session["workspaceId"] === "string" ? { workspaceId: session["workspaceId"] } : {},
					...typeof session["workspaceKind"] === "string" ? { workspaceKind: session["workspaceKind"] } : {},
					session
				};
				return {
					...receipt,
					...created
				};
			}
		});
	}
	#sendTool() {
		return defineCherryTool({
			name: "cherry_send",
			description: "Send a message to a session and, by default, wait for the run to reach a terminal state (completed/failed/cancelled/interrupted), then aggregate the assistant text. A pending interaction ends the wait EARLY as a soft terminal (`awaiting-interaction`): answer it with cherry_interactions + cherry_respond, then resume with cherry_wait. `wait: false` returns the command receipt immediately. A timeout is NOT a failure — it returns the partial content and, whenever a stop point can be named honestly, a `messagesResumeCursor` token marking where the unread history begins: hand it to `cherry_read` as `messagesResumeCursor` to read the older messages (re-waiting re-reads the newest window). When content is cut, `messagesTruncated`/`messagesTruncationReason` report a MESSAGE-level cut: the OLDER messages were dropped, never part of a returned one — a returned message missing its own parts carries `incomplete`. The reason `deadline` means the ANSWER's own assembly budget ran out (your window plus a bounded tail): the content read so far is still returned, and `cherry_read` continues past the stop-point token. `attachments` uploads local files first and sends their ids with the message: text may then be blank (but is still capped at the same length). The peer must advertise the upload surface; an older desktop answers `unsupported` before any upload request.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session to send into."
					},
					text: {
						type: "string",
						description: `The message text. At most ${TEXT_MAX_LENGTH} characters (the protocol ceiling). Optional when \`attachments\` is present; otherwise it must not be blank.`
					},
					attachments: {
						type: "array",
						description: `Local files to upload and attach to this message. Paths are resolved like \`read_image\` (the session working directory first), at most 8 per call and 2 GiB in total.`,
						items: {
							type: "object",
							properties: {
								path: {
									type: "string",
									description: "File path, resolved by the filesystem backend."
								},
								filename: {
									type: "string",
									description: "Name shown on the peer. Defaults to the basename of the resolved path."
								},
								mediaType: {
									type: "string",
									description: "MIME type. Defaults from the extension (PNG/JPEG/WebP/GIF), else application/octet-stream; the peer validates the final value."
								}
							},
							required: ["path"],
							additionalProperties: false
						}
					},
					wait: {
						type: "boolean",
						description: "Wait for a terminal state (default true). False returns the command receipt at once."
					},
					timeoutMs: {
						type: "integer",
						description: WAIT_TIMEOUT_DESCRIPTION
					},
					commandId: {
						type: "string",
						description: "Optional idempotency id. Omit to have one generated; REUSE the same id to retry a command whose outcome is unknown."
					}
				},
				required: ["device", "sessionId"],
				additionalProperties: false
			},
			execute: async (args, exec) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const text = optionalString(args["text"]) ?? "";
				if (text.length > TEXT_MAX_LENGTH) return {
					error: "text-too-long",
					limit: TEXT_MAX_LENGTH,
					length: text.length,
					message: `the message is ${text.length} characters; the protocol caps a single send at ${TEXT_MAX_LENGTH}. Split it into several cherry_send calls.`
				};
				const parsed = parseSendAttachments(args["attachments"]);
				if (!parsed.ok) return parsed.verdict;
				const files = await this.#resolveSendAttachments(parsed.value, exec);
				if (!Array.isArray(files)) return files;
				if (text.trim().length === 0 && files.length === 0) return {
					error: "text-empty",
					message: "the message text is empty (or whitespace only) and no attachments were given; the peer requires a non-blank body or at least one attachment."
				};
				if (files.length === 0) return this.#runOnce({
					connection,
					deviceId: record.deviceId,
					sessionId,
					text,
					commandId: optionalString(args["commandId"]),
					wait: args["wait"] !== false,
					timeoutMs: waitTimeout(args["timeoutMs"])
				});
				const callerCommandId = optionalString(args["commandId"]);
				const remembered = callerCommandId === void 0 ? void 0 : this.#recallCommandBody(record.deviceId, callerCommandId);
				if (remembered !== void 0) {
					if (remembered.method !== SEND_METHOD) throw commandBodyDiffers();
					const send = remembered.send;
					if (send === void 0 || !sameSendAttachmentRequests(send.requests, parsed.value) || remembered.body["sessionId"] !== sessionId || remembered.body["text"] !== text) throw commandBodyDiffers();
					const replayed = await this.#runOnce({
						connection,
						deviceId: record.deviceId,
						sessionId,
						text,
						commandId: callerCommandId,
						wait: args["wait"] !== false,
						timeoutMs: waitTimeout(args["timeoutMs"]),
						attachments: send.echo.map((file) => ({ uploadId: file.uploadId })),
						...typeof remembered.body["selectionId"] === "string" ? { selectionId: remembered.body["selectionId"] } : {}
					});
					if (replayed["status"] === "rejected") return replayed;
					return {
						...replayed,
						attachments: send.echo
					};
				}
				if (connection.limits.uploads !== 1) return {
					error: "unsupported",
					message: "this desktop does not advertise the upload surface (agentUploadsVersion); it cannot receive attachments. Upgrade Cherry Studio to 2.1.5 or newer."
				};
				const uploaded = await this.#uploadSendAttachments(connection, files, exec);
				if (!Array.isArray(uploaded)) return uploaded;
				const selectionId = await this.#presentSendAttachments(connection, sessionId, uploaded);
				const echo = uploaded.map((file) => ({
					filename: file.filename,
					mediaType: file.mediaType,
					byteLength: file.byteLength,
					uploadId: file.uploadId
				}));
				const answer = await this.#runOnce({
					connection,
					deviceId: record.deviceId,
					sessionId,
					text,
					commandId: callerCommandId,
					wait: args["wait"] !== false,
					timeoutMs: waitTimeout(args["timeoutMs"]),
					attachments: uploaded.map((file) => ({ uploadId: file.uploadId })),
					...selectionId === void 0 ? {} : { selectionId },
					send: {
						requests: parsed.value,
						echo
					}
				});
				if (answer["status"] === "rejected") {
					await this.#cancelUploads(connection, uploaded);
					return answer;
				}
				return {
					...answer,
					attachments: echo
				};
			}
		});
	}
	/**
	* Resolves and validates every attachment against the LOCAL filesystem, before
	* one upload request is sent (issue #306).
	*
	* The order is the tool's own budget first (count, per-file size, total size),
	* then the filesystem: a caller that named nine files or a 2 GiB one must pay
	* neither a stat nor a round trip for the tenth. A missing/unreadable file
	* answers the same way — structured, and before `agent.uploads.prepare`.
	*/
	async #resolveSendAttachments(requests, exec) {
		if (requests.length > 8) return {
			error: "attachments-too-many",
			limit: 8,
			count: requests.length,
			message: `at most 8 files may be attached to one message.`
		};
		if (requests.length === 0) return [];
		let total = 0;
		const fs = this.#deps.fs?.();
		if (fs === void 0) return {
			error: "unsupported",
			message: "this deployment has no host filesystem service; attachments cannot be read."
		};
		const cwd = await this.#sendWorkingDirectory(exec);
		const prepared = [];
		for (const request of requests) {
			let target;
			let info;
			try {
				target = await fs.resolve(request.path, {
					...cwd === void 0 ? {} : { cwd },
					...exec?.signal === void 0 ? {} : { signal: exec.signal }
				});
				info = await fs.stat(target, exec?.signal);
			} catch (error) {
				return this.#attachmentUnreadable(request.path, error);
			}
			if (info === void 0) return {
				error: "attachment-not-found",
				path: request.path,
				message: `cannot upload "${request.path}": not found.`
			};
			if (info.type !== "file") return {
				error: "attachment-not-regular",
				path: request.path,
				message: `cannot upload "${request.path}": not a regular file.`
			};
			if (info.size > MAX_SEND_ATTACHMENT_BYTES) return this.#attachmentTooLarge(request.path, info.size);
			total += info.size;
			if (total > MAX_SEND_MESSAGE_BYTES) return {
				error: "attachments-too-large",
				limit: MAX_SEND_MESSAGE_BYTES,
				totalBytes: total,
				message: `the attachments total ${total} bytes; one message may carry at most ${MAX_SEND_MESSAGE_BYTES}.`
			};
			const filename = request.filename ?? basename(target.displayPath);
			prepared.push({
				...request,
				target,
				filename,
				mediaType: request.mediaType ?? mediaTypeForFilename(filename),
				byteLength: info.size,
				read: (offset, length, signal) => fs.readByteRange(target, {
					offset,
					length
				}, signal)
			});
		}
		return prepared;
	}
	/** The calling session's working directory, or undefined when the host has none. */
	async #sendWorkingDirectory(exec) {
		const workingDirectory = this.#deps.workingDirectory?.();
		if (workingDirectory === void 0 || exec?.agent === void 0) return void 0;
		try {
			return await workingDirectory.ensure(exec.agent, exec.signal);
		} catch {
			return;
		}
	}
	#attachmentTooLarge(path, byteLength) {
		return {
			error: "attachment-too-large",
			path,
			byteLength,
			limit: MAX_SEND_ATTACHMENT_BYTES,
			message: `"${path}" is ${byteLength} bytes; one uploaded file may be at most ${MAX_SEND_ATTACHMENT_BYTES}.`
		};
	}
	#attachmentUnreadable(path, error) {
		return {
			error: "attachment-unreadable",
			path,
			message: `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`
		};
	}
	/**
	* Uploads the prepared files ONE AT A TIME. Sequential on purpose: the peer's
	* own window is two chunks per upload, and interleaving several uploads would
	* multiply the bytes in flight without buying throughput on a LAN. A failure
	* cancels the files already staged by THIS call, so a partially attached
	* message cannot be sent by a later step.
	*/
	async #uploadSendAttachments(connection, files, exec) {
		const uploaded = [];
		for (const file of files) try {
			const result = await connection.uploadFile({
				filename: file.filename,
				mediaType: file.mediaType,
				byteLength: file.byteLength,
				...exec?.signal === void 0 ? {} : { signal: exec.signal },
				read: (offset, length, signal) => file.read(offset, length, signal)
			});
			uploaded.push({
				...file,
				...result
			});
		} catch (error) {
			await this.#cancelUploads(connection, uploaded);
			const code = uploadFailureReason(error);
			return {
				error: "upload-failed",
				filename: file.filename,
				...code === void 0 ? {} : { reason: code },
				message: `uploading "${file.filename}" failed: ${error instanceof Error ? error.message : String(error)}`
			};
		}
		return uploaded;
	}
	/** Best-effort cancellation of files staged by a failed call. */
	async #cancelUploads(connection, uploaded) {
		for (const file of uploaded) try {
			await connection.rpc.request("agent.uploads.cancel", { uploadId: file.uploadId });
		} catch {}
	}
	/**
	* `agent.attachments.present` is BEST-EFFORT: it tells the peer what this
	* selection is about to contain, and `accepted: false` (or a refusal) must not
	* block the send — the attachments travel on `agent.messages.send` either way.
	* Returns the selection id only when the call succeeded, so the send does not
	* name a selection the peer never recorded.
	*/
	async #presentSendAttachments(connection, sessionId, uploaded) {
		const selectionId = randomUUID();
		try {
			return (await connection.rpc.request("agent.attachments.present", {
				selectionId,
				sessionId,
				sequence: "1",
				items: uploaded.map((file) => ({
					attachmentId: randomUUID(),
					uploadId: file.uploadId,
					filename: file.filename,
					mediaType: file.mediaType,
					byteLength: file.byteLength
				}))
			}))["accepted"] === false ? void 0 : selectionId;
		} catch {
			return;
		}
	}
	/**
	* ONE command's round trip against an ALREADY-EXISTING session: subscribe,
	* admit the send, and — unless the caller asked for the receipt alone — wait
	* out the run and fold the answer this run produced.
	*
	* This is the seam a subagent delegation runs on (#231). The point of
	* extracting it is not code volume but JUDGEMENT: what counts as this run's
	* terminal, and what counts as this run's text, must be answered the same way
	* whether a model asked through `cherry_send` or the runtime asked through the
	* provider. Two implementations of that would drift, and the drift would show
	* up as a delegation reporting a different answer than the tool for the same
	* run.
	*
	* What it deliberately does NOT do, because those are not shared judgements:
	*
	*  - **Create the session.** That is `cherry_create`'s job here, and a
	*    delegation's own creation step is #231's. The tool face requires a
	*    `sessionId`; a delegation has none until it makes one.
	*  - **Act on a pending interaction.** The tool face SURFACES it as the soft
	*    terminal `awaiting-interaction` so a human can answer; a delegation has no
	*    human to ask and denies it (#231). Both read the same soft terminal; only
	*    the reaction differs, so the reaction stays with the caller.
	*/
	async #runOnce(request) {
		const { connection, deviceId, sessionId, text, commandId, wait, timeoutMs } = request;
		await this.#ensureSubscription(deviceId, sessionId);
		const subscriptions = this.#deps.subs(deviceId);
		const { receipt, baselineSeq } = await this.#admitSend(connection, subscriptions, deviceId, sessionId, {
			commandId,
			text,
			...request.attachments === void 0 ? {} : { attachments: request.attachments },
			...request.selectionId === void 0 ? {} : { selectionId: request.selectionId },
			...request.send === void 0 ? {} : { send: request.send }
		});
		if (!wait) return receipt;
		if (receipt["status"] === "rejected" || receipt["status"] === "interrupted") return receipt;
		const startedAt = performance.now();
		let executionId = typeof receipt["executionId"] === "string" ? receipt["executionId"] : void 0;
		const receiptCommandId = typeof receipt["commandId"] === "string" ? receipt["commandId"] : void 0;
		for (;;) {
			const answer = await this.#awaitRun(connection, subscriptions, sessionId, {
				timeoutMs,
				startedAt,
				baselineSeq,
				...executionId === void 0 ? {} : { executionId },
				...receiptCommandId === void 0 ? {} : { commandId: receiptCommandId },
				...request.signal === void 0 ? {} : { signal: request.signal }
			});
			if (request.onInteraction === void 0 || answer["status"] !== "awaiting-interaction") return answer;
			if (await request.onInteraction(answer) === "stop") return answer;
			const named = optionalString(answer["executionId"]);
			if (named !== void 0) executionId = named;
		}
	}
	/**
	* ONE delegation: resolve the target, create the session, run it under the
	* interaction policy and the deadline, and report what the peer said.
	*
	* This is the ONLY door a subagent provider gets into the engine. The provider
	* is written against `ctx.subagents`' four-field shape and knows nothing about
	* the rpc surface, while every judgement below — which run is this run, what
	* counts as its text, what a failure means — is the SAME judgement
	* `cherry_send` makes, because both go through {@link CherryToolEngine.#runOnce}.
	* Two implementations of that would drift, and the drift would surface as a
	* delegation reporting a different answer than the tool for the same run.
	*
	* The interaction policy is here, not in the wait: a delegation has no human
	* to ask, so every card is DENIED and the run continues (SUB-30). A child that
	* keeps asking is not making progress, so the ceiling turns the loop into a
	* reported failure instead of an unbounded run (SUB-31). Nothing is ever
	* surfaced to the DSH user (SUB-32).
	*
	* @param input - the resolved target, the route table, the task and its bounds.
	* @returns what the run amounted to, in the provider's own vocabulary.
	* @throws when the delegation could not be STARTED — an unreachable device, a
	*   session the peer refused. Those are infrastructure faults the seam cannot
	*   express as a run result, and the provider cleans up and rethrows them.
	*/
	async runSubagentDelegation(input) {
		const route = matchRoute(input.routes, input.cwd);
		const deviceId = resolveTargetDevice(input.target, input.routes, input.cwd);
		const workspace = route?.workspaceId === void 0 ? input.target.workspace : { workspaceId: route.workspaceId };
		const resolved = await this.#linkOr(deviceId);
		if (resolved.link === void 0) throw new Error(`cherry subagent: the target device is unavailable (${String(resolved.verdict.error)})`);
		const { connection, record } = resolved.link;
		const title = input.label ?? input.text.trim().slice(0, 60).trim();
		const sendsModel = input.defaultModel !== void 0 && connection.limits.modelSelection === true;
		if (input.defaultModel !== void 0 && !sendsModel && !this.#modelSkipWarned.has(connection)) {
			this.#modelSkipWarned.add(connection);
			console.warn(`[cherry-remote] delegation default model not applied: device ${record.deviceId} does not advertise agentSessionModelSelection (needs Cherry Studio 2.2.5+); this run uses the desktop's own default`);
		}
		const created = await this.#command(connection, "agent.sessions.create", {
			commandId: randomUUID(),
			agentId: input.target.agentId,
			..."workspaceId" in workspace ? { workspaceId: workspace.workspaceId } : { workspace: { kind: "system" } },
			...title === void 0 ? {} : { title },
			...sendsModel ? { model: input.defaultModel } : {}
		});
		const sessionId = optionalString(created["sessionId"]);
		if (sessionId === void 0) throw new Error(`cherry subagent: the peer created no session (${String(created["error"] ?? "no sessionId in the receipt")})`);
		input.onSessionCreated?.(sessionId);
		const subscriptions = this.#deps.subs(record.deviceId);
		let abandons = 0;
		let ceilingHit = false;
		let observedExecutionId;
		let answer;
		try {
			answer = await this.#runOnce({
				connection,
				deviceId: record.deviceId,
				sessionId,
				text: input.text,
				wait: true,
				timeoutMs: input.timeoutMs === 0 ? Number.POSITIVE_INFINITY : input.timeoutMs,
				signal: input.signal,
				onInteraction: async (soft) => {
					const interactionId = optionalString(soft["interactionId"]);
					if (interactionId === void 0) return "stop";
					abandons += 1;
					observedExecutionId = optionalString(soft["executionId"]) ?? observedExecutionId;
					if (abandons >= input.maxInteractionAbandons) {
						ceilingHit = true;
						await this.#cancelRun(connection, record.deviceId, sessionId, observedExecutionId).catch(() => {});
						return "stop";
					}
					await this.#denyInteraction(connection, record.deviceId, sessionId, interactionId).catch(() => {});
					return "continue";
				}
			});
		} catch (error) {
			if (!(error instanceof RunAbortedError)) throw error;
			await this.#cancelRun(connection, record.deviceId, sessionId, error.executionId).catch(() => {});
			return {
				status: "aborted",
				text: await this.#partialText(connection, subscriptions, sessionId).catch(() => "")
			};
		}
		if (answer["status"] === "timeout" || answer["status"] === "subscription-lost") await this.#cancelRun(connection, record.deviceId, sessionId, optionalString(answer["executionId"]) ?? observedExecutionId).catch(() => {});
		if (answer["status"] === "interrupted" && isCommandReceipt(answer)) await this.#cancelRun(connection, record.deviceId, sessionId, optionalString(answer["executionId"])).catch(() => {});
		return this.#foldDelegation(answer, {
			ceilingHit,
			maxInteractionAbandons: input.maxInteractionAbandons,
			timeoutMs: input.timeoutMs
		});
	}
	/**
	* What a delegation's terminal answer means (SUB-50..54).
	*
	* Kept apart from the run so the mapping is a pure function of what the peer
	* said: `cherry_send`'s caller wants the whole receipt, a parent model wants
	* one verdict and one sentence.
	*
	* The distinctions that are easy to get wrong, and are therefore stated:
	*
	*  - **`aggregateError` is NOT an empty answer.** The run settled; only the
	*    history read behind its text failed. Folding that into "the child said
	*    nothing" (SUB-51) would report a content failure as a silent child.
	*  - **A refusal is `completed`.** A Cherry persona may decline the task on
	*    role grounds; its refusal text IS the output, and calling that a failure
	*    would teach the parent to retry a decision (SUB-54).
	*  - **`completed` carries NO diagnostic.** The host appends a result's
	*    diagnostic to the settlement notification, so one on a success would show
	*    up in the parent's context as an unexplained warning.
	*/
	#foldDelegation(answer, extra) {
		const status = String(answer["status"] ?? "");
		const text = typeof answer["text"] === "string" ? answer["text"] : "";
		if (extra.ceilingHit || status === "awaiting-interaction") return {
			status: "error",
			text,
			diagnostic: `the child asked for human input ${String(extra.maxInteractionAbandons)} times without finishing; the run was cancelled. A Cherry child cannot reach a human through a delegation.`
		};
		if (status === "timeout") return {
			status: "error",
			text,
			diagnostic: `the delegation reached its ${String(extra.timeoutMs)} ms timeout and was cancelled; the run may still be finishing on the desktop. Raise \`subagent.timeoutMs\` (0 disables the bound) if the child needs longer.`
		};
		if (typeof answer["aggregateError"] === "string") return {
			status: "error",
			text: "",
			diagnostic: `the run settled but its history could not be read (${answer["aggregateError"]})`
		};
		if (status === "completed") return text.trim().length === 0 ? {
			status: "error",
			text: "",
			diagnostic: "the child completed but produced no text"
		} : {
			status: "completed",
			text
		};
		if (status === "rejected") {
			const refusal = isRecord$1(answer["error"]) ? answer["error"] : void 0;
			const reason = refusal === void 0 ? void 0 : optionalString(refusal["reason"]);
			const message = refusal === void 0 ? void 0 : optionalString(refusal["message"]);
			const detail = reason === void 0 ? "the peer refused the delegation; no child was started" : `the peer refused the delegation (${reason}); no child was started`;
			return {
				status: "error",
				text: "",
				diagnostic: message === void 0 ? detail : `${detail} — ${message}`
			};
		}
		if (status === "subscription-lost") {
			const reason = optionalString(answer["reason"]);
			return {
				status: "error",
				text: "",
				diagnostic: `the delegation could not observe the run${reason === void 0 ? "" : ` (${reason})`}. The child may still be running. ${SUBSCRIPTION_LOST_GUIDANCE}`
			};
		}
		if (status === "interrupted" && isCommandReceipt(answer)) {
			const receiptError = isRecord$1(answer["error"]) ? answer["error"] : void 0;
			const reason = receiptError === void 0 ? void 0 : optionalString(receiptError["reason"]);
			const message = receiptError === void 0 ? void 0 : optionalString(receiptError["message"]);
			const because = reason === void 0 ? "" : ` (${reason}${message === void 0 ? "" : `: ${message}`})`;
			const command = optionalString(answer["commandId"]);
			return {
				status: "error",
				text: "",
				diagnostic: `the peer interrupted the delegation command${because}: its OUTCOME IS UNDETERMINED, so no child may have been started and one that was may still be running. The command was not replayed; its recorded receipt can be read back with the same \`commandId\`${command === void 0 ? "" : ` (\`${command}\`)`}.`
			};
		}
		const error = isRecord$1(answer["executionError"]) ? answer["executionError"] : void 0;
		const reason = error === void 0 ? void 0 : optionalString(error["reason"]);
		const message = error === void 0 ? void 0 : optionalString(error["message"]);
		const detail = reason === void 0 ? `the run ended ${status}` : `the run ended ${status}: ${reason}`;
		return {
			status: "error",
			text,
			diagnostic: message === void 0 ? detail : `${detail} — ${message}`
		};
	}
	/**
	* Deny one pending interaction, so the run can continue (SUB-30).
	*
	* The staleness triple comes from the CACHE, exactly as `cherry_respond`'s does
	* (`#interactionSnapshot`): the caller cannot know what the plugin has observed,
	* and a triple this side invented would be refused by the peer's own fencing.
	* A card that settled between the wait's report and this call answers nothing
	* and is not an error — the next pass re-judges the run.
	*/
	async #denyInteraction(connection, deviceId, sessionId, interactionId) {
		await this.#ensureSubscription(deviceId, sessionId);
		const subscriptions = this.#deps.subs(deviceId);
		const snapshot = await this.#interactionSnapshot(connection, subscriptions, deviceId, sessionId, interactionId);
		if (snapshot === void 0) return;
		await this.#command(connection, RESPOND_METHOD, {
			commandId: randomUUID(),
			sessionId,
			interactionId,
			expectedRevision: snapshot.revision,
			expectedExecutionId: snapshot.executionId,
			inputDigest: snapshot.inputDigest,
			decision: "deny"
		});
	}
	/**
	* Cancel the session's in-flight run, if it still has one.
	*
	* The execution id is the CACHE's, as `cherry_cancel` derives it, and only when
	* the cache can name one: a run that already settled has nothing to cancel, and
	* inventing an id would earn `execution-mismatch` from the peer's fencing.
	*/
	async #cancelRun(connection, deviceId, sessionId, observedExecutionId) {
		let expectedExecutionId = observedExecutionId;
		if (expectedExecutionId === void 0) {
			await this.#ensureSubscription(deviceId, sessionId);
			const subscriptions = this.#deps.subs(deviceId);
			expectedExecutionId = await this.#activeExecutionId(connection, subscriptions, deviceId, sessionId);
		}
		if (expectedExecutionId === void 0) return;
		await this.#command(connection, CANCEL_METHOD, {
			commandId: randomUUID(),
			sessionId,
			expectedExecutionId
		});
	}
	/**
	* The assistant text a cancelled run left behind, on a SHORT budget.
	*
	* The peer persists a run's message when it SETTLES, so a run we just cancelled
	* may have nothing to read yet — empty is then the honest partial, not a
	* failure. The budget is what keeps this off the teardown's critical path: a
	* parent giving up should not wait out an assembly.
	*/
	async #partialText(connection, subscriptions, sessionId) {
		const assembled = await this.#terminalResult(connection, subscriptions, sessionId, "cancelled", {}, new AssemblyDeadline(performance.now(), 1e3));
		return typeof assembled["text"] === "string" ? assembled["text"] : "";
	}
	/**
	* Issues `agent.messages.send` and returns the receipt the caller should act
	* on — self-healing ONCE a stale admission baseline.
	*
	* `expectedIdleRevision` comes from the CACHE's session snapshot. A cold cache
	* is baselined first (`sessions.get`), so the value is always one the peer
	* itself reported; a warm one is trusted without revalidation. That trust is
	* what issue #1 breaks: the cache's freshest source is the event stream, and
	* the stream's buffer is dropped WHOLESALE when its epoch rotates, a
	* re-subscribe rebuilds it, or the LRU evicts it. With the buffer empty the
	* cached value can be arbitrarily old, the peer refuses admission with
	* CONFLICT "Session is not idle at the expected revision", and the same stale
	* entry would be sent again on every later call: a PERMANENT conflict.
	*
	* So a refusal on exactly that ground earns ONE re-baseline and ONE retry:
	*
	*  - "Session is busy" is a DIFFERENT refusal and is never retried. It says
	*    the peer has a run in flight, so the revision is not even the question
	*    and a second attempt could only fail; the receipt is final.
	*  - The retry asks the peer (`agent.sessions.get`) rather than guessing a
	*    revision, and only when that snapshot shows an IDLE session: it must
	*    report NO `activeExecutionId` AND carry an `idleRevision`/
	*    `historyRevision` to quote. A busy session means the first receipt
	*    stands. (A busy summary DOES carry a mid-run `historyRevision`, so the
	*    execution check — not the revision's absence — is what decides this.)
	*  - The retry QUOTES the revision that read returned, rather than letting
	*    `#idleRevision` re-derive one: that helper prefers the event stream, and
	*    a stale buffered `session.updated` would hand back the revision the peer
	*    has just refused.
	*  - The retry uses a FRESH `randomUUID()`, never the caller's id. The peer
	*    settled the refused command in its ledger as `rejected`, and the retry's
	*    body DIFFERS (a new `expectedIdleRevision`): replaying that id would
	*    return the recorded refusal, and a differing body under a settled id is
	*    the peer's IDEMPOTENCY_CONFLICT. A new id is a new command.
	*  - Exactly one retry. A second refusal is returned as-is — the peer has
	*    then answered this caller twice, and a third attempt would just loop.
	*
	* The returned `baselineSeq` belongs to the attempt whose receipt is
	* returned: the caller's waiter must fold events that arrived after the
	* command which actually started the run.
	*/
	async #admitSend(connection, subscriptions, deviceId, sessionId, request) {
		const { commandId, text } = request;
		const attachments = request.attachments ?? [];
		const attachmentIds = attachments.map((attachment) => attachment.uploadId);
		const selectionId = request.selectionId;
		const callerId = optionalString(commandId);
		const attempt = async (commandId, revisionOverride) => {
			const remembered = callerId === void 0 || commandId !== callerId ? void 0 : this.#recallCommandBody(deviceId, callerId);
			if (remembered !== void 0 && remembered.method !== SEND_METHOD) throw commandBodyDiffers();
			const rememberedBody = remembered?.body;
			if (remembered !== void 0 && (rememberedBody?.["sessionId"] !== sessionId || rememberedBody["text"] !== text || !sameAttachmentIds(rememberedBody?.["attachments"], attachmentIds) || rememberedBody?.["selectionId"] !== selectionId)) throw commandBodyDiffers();
			const expectedIdleRevision = optionalString(rememberedBody?.["expectedIdleRevision"]) ?? revisionOverride ?? await this.#idleRevision(connection, subscriptions, deviceId, sessionId);
			const baselineSeq = this.#newestSeq(subscriptions, sessionId);
			if (callerId !== void 0) this.#rememberCommandBody(deviceId, callerId, {
				method: SEND_METHOD,
				fingerprint: {
					sessionId,
					text,
					attachments: attachmentIds,
					...selectionId === void 0 ? {} : { selectionId }
				},
				body: {
					commandId,
					sessionId,
					text,
					expectedIdleRevision,
					...attachments.length === 0 ? {} : { attachments },
					...selectionId === void 0 ? {} : { selectionId }
				},
				...request.send === void 0 && remembered?.send === void 0 ? {} : { send: request.send ?? remembered.send }
			});
			return {
				receipt: await this.#command(connection, SEND_METHOD, {
					commandId,
					sessionId,
					text,
					expectedIdleRevision,
					...attachments.length === 0 ? {} : { attachments },
					...selectionId === void 0 ? {} : { selectionId }
				}),
				baselineSeq
			};
		};
		const first = await attempt(callerId ?? randomUUID());
		if (!isStaleRevisionRefusal(first.receipt)) return first;
		const sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId });
		const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
		const idle = optionalString(session["idleRevision"]) ?? optionalString(session["historyRevision"]);
		if (idle === void 0 || optionalString(session["activeExecutionId"]) !== void 0) return first;
		this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle);
		return attempt(randomUUID(), idle);
	}
	#waitTool() {
		return defineCherryTool({
			name: "cherry_wait",
			description: "Wait for a session's in-flight execution to reach a terminal state, without sending anything. Returns the same shape as `cherry_send(wait: true)`. A session with no in-flight execution answers with its current snapshot (status `idle`) and never parks for the window; the snapshot that decides idleness is bounded too, by a deadline derived from the same window, so a device that cannot answer it in time fails the call with guidance (whether anything is running is then unknown). Use it to resume after answering an interaction. Its message walk is bounded like `cherry_send`'s, with the same verdict wording: a cut drops the OLDER messages, and a returned message missing its own parts carries `incomplete`. A cut whose reason is `deadline` means the ANSWER's own assembly budget ran out — the content read so far is still returned.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session to wait on."
					},
					timeoutMs: {
						type: "integer",
						description: WAIT_TIMEOUT_DESCRIPTION
					}
				},
				required: ["device", "sessionId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const window = waitTimeout(args["timeoutMs"]);
				const entryAt = performance.now();
				const precondition = new AssemblyDeadline(entryAt, window);
				const preconditionBudgetMs = Math.round(precondition.instant - entryAt);
				await this.#ensureSubscription(record.deviceId, sessionId);
				const subscriptions = this.#deps.subs(record.deviceId);
				let sessionResult;
				try {
					sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId }, { deadline: precondition.instant });
				} catch (error) {
					if (!deadlineExhaustion(error)) throw error;
					throw new Error(`cherry_wait: could not read the session snapshot for ${sessionId} on ${record.deviceId} within the wait answer's ${preconditionBudgetMs} ms budget (the ${window} ms window plus its bounded tail); whether anything is running is UNKNOWN — retry \`cherry_wait\` (a later call rebuilds the subscription), and check \`cherry_devices\` if the device stays silent`, { cause: error });
				}
				const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
				const activeExecutionId = optionalString(session["activeExecutionId"]);
				if (activeExecutionId === void 0) {
					const idle = optionalString(session["idleRevision"]) ?? optionalString(session["historyRevision"]);
					if (idle !== void 0) this.#remember(this.#revisionCache, record.deviceId, this.#cacheKey(record.deviceId, sessionId), idle);
					const answerDeadline = new AssemblyDeadline(performance.now(), window);
					const assembled = await this.#assembledTerminalMessages(connection, sessionId, session, {
						status: "idle",
						sessionId,
						cursor: this.#cursorOf(subscriptions, sessionId)
					}, answerDeadline);
					if (assembled.failed !== void 0) return {
						...assembled.failed,
						session,
						executionId: null
					};
					return {
						status: "idle",
						sessionId,
						session,
						executionId: null,
						messages: assembled.messages,
						cursor: this.#cursorOf(subscriptions, sessionId),
						...assembled.walk
					};
				}
				return this.#awaitRun(connection, subscriptions, sessionId, {
					timeoutMs: window,
					startedAt: performance.now(),
					executionId: activeExecutionId
				});
			}
		});
	}
	#interactionsTool() {
		return defineCherryTool({
			name: "cherry_interactions",
			description: "List the session's PENDING interactions (questions and approval decisions) that need an answer. The peer serves the full four-state set (pending/approved/denied/expired) — the pending filter is applied here. Each entry carries its `kind` (question|decision) and a summary; answer questions with cherry_respond's `response` form and decisions with `decision`. A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran out; when the stop point can be named it carries `resumeCursor` — replay it as `cursor` from the same `sessionId` to continue.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session whose interactions to list."
					},
					includeAnswered: {
						type: "boolean",
						description: "Include already-answered interactions too (default false). The peer always returns them; this only controls the local filter."
					},
					limit: {
						type: "integer",
						description: `Maximum number of interactions to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`
					},
					cursor: LIST_CURSOR_PARAMETER
				},
				required: ["device", "sessionId"],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const params = { sessionId };
				const binding = {
					method: "agent.interactions.list",
					deviceId: record.deviceId,
					params
				};
				const resume = this.#listResume(args["cursor"], binding);
				await this.#ensureSubscription(record.deviceId, sessionId);
				const page = await this.#aggregate(connection, "agent.interactions.list", params, (result) => ({
					...arrayOf(result["items"]),
					nextCursor: result["nextCursor"]
				}), {
					limit: aggregateLimit(args["limit"]),
					...resume === void 0 ? {} : { resume },
					safetyBound: MAX_AGGREGATE_LIMIT,
					maxPerPage: INTERACTIONS_LIST_PAGE_CLAMP
				});
				const includeAnswered = args["includeAnswered"] === true;
				const items = page.items.filter((item) => includeAnswered || item["status"] === "pending").map((item) => this.#interactionView(item));
				for (const item of page.items) this.#rememberInteraction(record.deviceId, sessionId, item);
				return {
					...this.#listPage(page, binding),
					items
				};
			}
		});
	}
	/** The tool-facing projection of one interaction. */
	#interactionView(raw) {
		const kind = typeof raw["kind"] === "string" ? raw["kind"] : "decision";
		const form = this.#formView(raw["form"]);
		return {
			interactionId: String(raw["interactionId"] ?? ""),
			revision: String(raw["revision"] ?? ""),
			executionId: String(raw["executionId"] ?? ""),
			toolCallId: String(raw["toolCallId"] ?? ""),
			status: String(raw["status"] ?? ""),
			kind,
			summary: String(raw["summary"] ?? ""),
			...typeof raw["inputDigest"] === "string" ? { inputDigest: raw["inputDigest"] } : {},
			...typeof raw["toolName"] === "string" ? { toolName: clipText(raw["toolName"], 160) } : {},
			...raw["hasForm"] === true ? { hasForm: true } : {},
			...form === void 0 ? {} : { form },
			...kind === "question" ? { questions: questionKeysOf(raw["input"]) } : {}
		};
	}
	/**
	* The tool-facing projection of an interaction FORM (#439), bounded like
	* every other peer-supplied payload: unknown fields are dropped, text is
	* clipped per site, and the lists are capped. An EXTERNALIZED form (`{ref}`)
	* is reported as such rather than silently omitted — a caller that cannot
	* read it must know the difference between "no form" and "a form it cannot
	* see".
	*/
	#formView(raw) {
		if (!isRecord$1(raw)) return void 0;
		if (isRecord$1(raw["ref"])) {
			const ref = raw["ref"];
			return {
				externalized: true,
				...typeof ref["contentId"] === "string" ? { contentId: clipText(ref["contentId"], 160) } : {}
			};
		}
		if (typeof raw["version"] !== "number") return void 0;
		const text = (value, max) => typeof value === "string" ? clipText(value, max) : void 0;
		const put = (target, key, value, max) => {
			const clipped = text(value, max);
			if (clipped !== void 0) target[key] = clipped;
		};
		const list = (value) => Array.isArray(value) ? value.filter(isRecord$1) : [];
		const fields = (value) => list(value).slice(0, 64).map((field) => {
			const out = {};
			put(out, "id", field["id"], 160);
			put(out, "kind", field["kind"], 32);
			put(out, "label", field["label"], 240);
			put(out, "description", field["description"], 240);
			if (field["required"] === true) out["required"] = true;
			if (Array.isArray(field["options"])) out["options"] = list(field["options"]).slice(0, 32).map((option) => {
				const mapped = {};
				put(mapped, "value", option["value"], 240);
				put(mapped, "label", option["label"], 240);
				put(mapped, "description", option["description"], 240);
				return mapped;
			});
			return out;
		});
		const out = { version: raw["version"] };
		put(out, "formType", raw["formType"], 64);
		put(out, "title", raw["title"], 240);
		put(out, "subtitle", raw["subtitle"], 240);
		put(out, "presentation", raw["presentation"], 32);
		out["steps"] = list(raw["steps"]).slice(0, 32).map((step) => {
			const projected = {};
			put(projected, "id", step["id"], 160);
			put(projected, "title", step["title"], 240);
			projected["fieldIds"] = Array.isArray(step["fieldIds"]) ? step["fieldIds"].filter((id) => typeof id === "string").slice(0, 64).map((id) => clipText(id, 160)) : [];
			return projected;
		});
		out["fields"] = fields(raw["fields"]);
		out["actions"] = list(raw["actions"]).slice(0, 16).map((action) => {
			const projected = {};
			put(projected, "id", action["id"], 160);
			put(projected, "label", action["label"], 240);
			put(projected, "tone", action["tone"], 32);
			put(projected, "submitMode", action["submitMode"], 32);
			if (action["isDismiss"] === true) projected["isDismiss"] = true;
			return projected;
		});
		return out;
	}
	#respondTool() {
		return defineCherryTool({
			name: "cherry_respond",
			description: "Answer a pending interaction. A `question` with no form MUST be answered with `response: {kind: \"answer\", answers: {...}}`, keyed by the FULL question text and covering EVERY question (the peer refuses a partial set with CONFLICT). A card that CARRIES a form (`hasForm`, with `form` on `cherry_interactions`) takes `response: {kind: \"submit\", actionId, values}`, where `actionId` is one of the form's `actions[].id` and `values` maps field ids to values — only on a desktop that advertises interaction forms. Approving a question is refused; use `decision: \"deny\"` to abandon one. A `decision` card takes `decision: \"approve\" | \"deny\"`. The staleness triple (expectedRevision / expectedExecutionId / inputDigest) is taken from the subscription cache, not from the caller.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session holding the interaction."
					},
					interactionId: {
						type: "string",
						description: "The interaction to answer."
					},
					decision: {
						type: "string",
						enum: ["approve", "deny"],
						description: "For a `decision` card. `deny` is also the sanctioned way to abandon a question."
					},
					response: {
						type: "object",
						properties: {
							kind: {
								type: "string",
								enum: ["answer", "submit"]
							},
							answers: {
								type: "object",
								additionalProperties: true,
								description: "Every question text mapped to its answer, each value a string. Blank answers are refused."
							},
							actionId: {
								type: "string",
								description: "For `kind: \"submit\"`: the id of an action the card's FORM offers (`cherry_interactions`'s `form.actions[].id`). Requires a desktop that advertises the forms capability."
							},
							values: {
								type: "object",
								additionalProperties: true,
								description: "For `kind: \"submit\"`: field id → value, from the form's `fields`. A key the form does not declare is refused by the peer."
							}
						},
						required: ["kind"],
						additionalProperties: false,
						description: "The structured answer: `{kind: \"answer\", answers}` for a `question`, or `{kind: \"submit\", actionId, values?}` for a card that carries a form."
					},
					commandId: {
						type: "string",
						description: "Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely."
					}
				},
				required: [
					"device",
					"sessionId",
					"interactionId"
				],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const interactionId = requiredString(args, "interactionId");
				const decision = optionalString(args["decision"]);
				const response = isRecord$1(args["response"]) ? args["response"] : void 0;
				if (decision === void 0 && response === void 0) return {
					error: "response-required",
					message: "provide either `decision` (approve|deny) or `response` ({kind:\"answer\", answers})"
				};
				if (decision !== void 0 && response !== void 0) return {
					error: "ambiguous-response",
					message: "provide either `decision` or `response`, not both"
				};
				if (decision !== void 0 && decision !== "approve" && decision !== "deny") return {
					error: "invalid-decision",
					message: "`decision` accepts exactly \"approve\" or \"deny\""
				};
				let submits = false;
				if (response !== void 0) {
					const kind = response["kind"];
					if (kind === "submit") {
						const actionId = optionalString(response["actionId"]);
						if (actionId === void 0 || actionId.trim() === "") return {
							error: "invalid-response",
							message: "a `submit` response needs a non-empty `actionId` (the form action to take)"
						};
						const values = response["values"];
						if (values !== void 0 && !isRecord$1(values)) return {
							error: "invalid-response",
							message: "a `submit` response's `values` must be an object of field id → value"
						};
						submits = true;
					} else if (kind !== "answer" || !isRecord$1(response["answers"])) return {
						error: "invalid-response",
						message: "`response` must be {kind:\"answer\", answers} or {kind:\"submit\", actionId, values?}"
					};
				}
				const callerId = optionalString(args["commandId"]);
				const answer = response === void 0 ? { decision } : { response };
				const remembered = callerId === void 0 ? void 0 : this.#recallCommandBody(record.deviceId, callerId);
				if (remembered !== void 0 && remembered.method !== RESPOND_METHOD) throw commandBodyDiffers();
				if (remembered !== void 0) {
					const fingerprint = {
						sessionId,
						interactionId,
						...answer
					};
					if (!sameCommandValue(remembered.fingerprint, fingerprint)) throw commandBodyDiffers();
					return this.#command(connection, RESPOND_METHOD, remembered.body);
				}
				if (submits && connection.limits.interactionForms !== 1) return {
					error: "unsupported",
					message: "this desktop does not advertise interaction forms (hello `agentInteractionFormsVersion`), so a `submit` response cannot be sent; answer with `decision` or `response: {kind:\"answer\"}` instead"
				};
				await this.#ensureSubscription(record.deviceId, sessionId);
				const subscriptions = this.#deps.subs(record.deviceId);
				const snapshot = await this.#interactionSnapshot(connection, subscriptions, record.deviceId, sessionId, interactionId);
				if (snapshot === void 0) return {
					error: "unknown-interaction",
					message: `no interaction ${interactionId} is known for session ${sessionId}`
				};
				const body = {
					commandId: this.#commandId(args),
					sessionId,
					interactionId,
					expectedRevision: snapshot.revision,
					expectedExecutionId: snapshot.executionId,
					inputDigest: snapshot.inputDigest,
					...answer
				};
				if (callerId !== void 0) this.#rememberCommandBody(record.deviceId, callerId, {
					method: RESPOND_METHOD,
					fingerprint: {
						sessionId,
						interactionId,
						...answer
					},
					body
				});
				return this.#command(connection, RESPOND_METHOD, body);
			}
		});
	}
	#cancelTool() {
		return defineCherryTool({
			name: "cherry_cancel",
			description: "Cancel a session's in-flight execution. `expectedExecutionId` is REQUIRED by the protocol and is checked against the subscription cache's current active execution: pass the id a previous result reported, and the call succeeds only while it is still the active run. A divergence is refused in band with the id the cache actually holds, so a stale caller is told what to re-read rather than cancelling the wrong execution.",
			parameters: {
				type: "object",
				properties: {
					device: {
						type: "string",
						description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
					},
					sessionId: {
						type: "string",
						description: "The session whose execution to cancel."
					},
					expectedExecutionId: {
						type: "string",
						description: "The execution to cancel. Required by the protocol; must match the cached active execution, so the caller can only cancel a run it has actually observed."
					},
					commandId: {
						type: "string",
						description: "Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely."
					}
				},
				required: [
					"device",
					"sessionId",
					"expectedExecutionId"
				],
				additionalProperties: false
			},
			execute: async (args) => {
				const resolved = await this.#linkOr(requiredString(args, "device"));
				if (resolved.link === void 0) return resolved.verdict;
				const { connection, record } = resolved.link;
				const sessionId = requiredString(args, "sessionId");
				const callerId = optionalString(args["commandId"]);
				const supplied = optionalString(args["expectedExecutionId"]);
				const remembered = callerId === void 0 ? void 0 : this.#recallCommandBody(record.deviceId, callerId);
				if (remembered !== void 0 && remembered.method !== CANCEL_METHOD) throw commandBodyDiffers();
				if (remembered !== void 0) {
					if (!sameCommandValue(remembered.fingerprint, {
						sessionId,
						expectedExecutionId: supplied
					})) throw commandBodyDiffers();
					return this.#command(connection, CANCEL_METHOD, remembered.body);
				}
				await this.#ensureSubscription(record.deviceId, sessionId);
				const subscriptions = this.#deps.subs(record.deviceId);
				const expectedExecutionId = await this.#activeExecutionId(connection, subscriptions, record.deviceId, sessionId);
				if (expectedExecutionId === void 0) return {
					error: "no-active-execution",
					message: `session ${sessionId} has no in-flight execution to cancel`
				};
				if (supplied !== void 0 && supplied !== expectedExecutionId) return {
					error: "execution-mismatch",
					expectedExecutionId,
					supplied,
					message: `the cached active execution is ${expectedExecutionId}, not ${supplied}; re-read the session before cancelling`
				};
				const body = {
					commandId: this.#commandId(args),
					sessionId,
					expectedExecutionId
				};
				if (callerId !== void 0) this.#rememberCommandBody(record.deviceId, callerId, {
					method: CANCEL_METHOD,
					fingerprint: {
						sessionId,
						expectedExecutionId: supplied
					},
					body
				});
				return this.#command(connection, CANCEL_METHOD, body);
			}
		});
	}
	#pairTool() {
		return defineCherryTool({
			name: "cherry_pair",
			description: "Pair this harness with a Cherry Studio desktop from its pairing information. The desktop shows only a QR CODE: scan it (WeChat, a browser) and paste the pairing information that page displays. The 6-digit `verificationCode` the desktop displays is returned so the user can confirm it matches. Every outcome is a RESULT, never an error: `status` is \"approved\" (with the new device id), or the terminal \"rejected\"/\"expired\" verdict, or this plugin's own \"invalid-payload\"/\"unreachable\", the relay verdicts \"relay-grant-required\"/\"relay-unreachable\", or \"archive-quarantined\" when the device archive is unreadable and must be moved aside by hand. Pairing can take up to a minute — it waits for the user to approve on the desktop.",
			parameters: {
				type: "object",
				properties: {
					payload: {
						type: "string",
						description: "The pairing information shown by the page the desktop QR code points at (a JSON string). Scan that code with WeChat or a browser and copy the text from there."
					},
					name: {
						type: "string",
						description: "Optional display name for this device as the desktop will show it (default: this host's name)."
					}
				},
				required: ["payload"],
				additionalProperties: false
			},
			execute: async (args) => {
				const payload = requiredString(args, "payload");
				const name = optionalString(args["name"]);
				let verificationCode;
				return {
					...await this.#runPair({
						payload,
						...name === void 0 ? {} : { name },
						onVerificationCode: (code) => {
							verificationCode = code;
						}
					}),
					...verificationCode === void 0 ? {} : { verificationCode }
				};
			}
		});
	}
	/**
	* Runs one pairing and maps its outcome onto {@link CherryPairResult}.
	*
	* The mapping is TOTAL over the outcome currency a pairing can legitimately
	* reach: `PairingError.kind` IS the result's `status`, and the quarantined
	* archive — the run's LAST step, the persist — gets its own structured status
	* rather than an exception. "Every pairing outcome is a RESULT" is the tool's
	* whole contract: a damaged `devices.json` is a condition the caller must be
	* told about in-band, with the recovery step, not a raw file error thrown out
	* of a tool call. Anything else that is NOT a `PairingError` is a real fault
	* (a bug, or the identity not being loaded yet) and is rethrown — the tool has
	* no honest in-band shape for "this should not have happened".
	*/
	async #runPair(request) {
		try {
			const record = await this.#deps.pair(request);
			return {
				status: "approved",
				device: record.deviceId,
				displayName: record.displayName
			};
		} catch (error) {
			if (error instanceof QuarantinedArchiveError) return {
				status: "archive-quarantined",
				message: `${QUARANTINE_RECOVERY} (archive: ${error.file}; preserved as ${error.corruptPath ?? `${error.file}.corrupt`})`
			};
			if (!(error instanceof PairingError)) throw error;
			return {
				status: error.kind,
				message: error.message
			};
		}
	}
	#unpairTool() {
		return defineCherryTool({
			name: "cherry_unpair",
			description: "Forget a paired desktop: tear its connection down and delete it from the device archive, so this harness no longer holds its access token. The `device` selector is REQUIRED (an exact deviceId, or a unique prefix of a deviceId or display name); unpairing is permanent and the device must be paired again from a fresh QR code.",
			parameters: {
				type: "object",
				properties: { device: {
					type: "string",
					description: "Device selector: exact deviceId, or a unique prefix of a deviceId or display name."
				} },
				required: ["device"],
				additionalProperties: false
			},
			execute: async (args) => {
				const selector = requiredString(args, "device");
				const selected = this.#selectRecords(selector);
				if (!Array.isArray(selected)) return selected;
				const record = selected[0];
				this.#forgetDevice(record.deviceId, { dropCommandBodies: true });
				await this.#deps.evict(record.deviceId);
				try {
					this.#deps.store.remove(record.deviceId);
				} catch (error) {
					if (error instanceof QuarantinedArchiveError) return {
						error: "archive-quarantined",
						guidance: QUARANTINE_RECOVERY,
						archive: error.file,
						...error.corruptPath === void 0 ? {} : { preservedAs: error.corruptPath }
					};
					throw error;
				}
				return {
					device: record.deviceId,
					displayName: record.displayName,
					removed: true
				};
			}
		});
	}
	/**
	* Issues one command and returns its RECEIPT verbatim.
	*
	* A receipt (`accepted`/`applied`/`rejected`/`interrupted`) is the peer's
	* own record of a command and is handed back UNCHANGED — including its
	* `error`, which is a receipt field, not a thrown RPC error. Transport and
	* subscription failures still reject this call: the two surfaces stay
	* distinct all the way to the caller (spec §6).
	*
	* TWO exceptions, and both are HINTS rather than translations: the peer's
	* `IDEMPOTENCY_CONFLICT` — the same `commandId` re-used with a DIFFERENT body
	* — and its `RATE_LIMITED` refusal (desktop >= 2.1.7) each carry their
	* recovery advice on the rethrown error (see {@link withIdempotencyHint} /
	* {@link withRateLimitHint}). The reason, the `data` and the failure currency
	* are untouched; only the prose a caller reads grows the actionable half.
	*/
	async #command(connection, method, params) {
		try {
			return await connection.rpc.request(method, params);
		} catch (error) {
			throw withRateLimitHint(withIdempotencyHint(error));
		}
	}
	/**
	* The commandId for this call. A caller-supplied id is honoured verbatim —
	* that is what makes a RETRY reuse the same id (and what makes a differing
	* body under the same id surface as the peer's IDEMPOTENCY_CONFLICT rather
	* than being silently re-run). Otherwise a fresh uuid is generated.
	*/
	#commandId(args) {
		return optionalString(args["commandId"]) ?? randomUUID();
	}
	/**
	* The cache key for one session's revision/execution snapshot.
	*
	* DEVICE-SCOPED, and that is not defensive padding: this engine is
	* ENGINE-GLOBAL (one instance serves every device the pool holds) while a
	* `sessionId` is the PEER's identifier, not this plugin's. Two desktops can
	* hand out the same session id, and a bare-sessionId key then injects the
	* first device's `idleRevision`/`activeExecutionId` into the second device's
	* commands — revisions and executions its peer has never issued. The `\u0000`
	* separator makes the composite unambiguous (neither id may contain NUL).
	*/
	#cacheKey(deviceId, sessionId) {
		return `${deviceId}\u0000${sessionId}`;
	}
	/** The subscription cache key for one interaction's staleness snapshot. */
	#interactionKey(deviceId, sessionId, interactionId) {
		return `${deviceId}\u0000${sessionId}\u0000${interactionId}`;
	}
	/**
	* One message's cache key (issue #15). Device-scoped for exactly the reason
	* {@link CherryToolEngine.#cacheKey} is: a message id is the PEER's, and two
	* desktops can hand out the same one. The revision is deliberately NOT part of
	* the key — it is the FENCE, checked on lookup, so a moved revision finds the
	* stale entry, rejects it, and the store overwrites it in place (see
	* {@link CherryToolEngine.#rememberPartsPage}).
	*/
	#messageKey(deviceId, messageId) {
		return `${deviceId}${CACHE_KEY_SEPARATOR}${messageId}`;
	}
	/**
	* The cached parts page of one message, or `undefined` when this call must
	* walk `agent.parts.list`.
	*
	* THE ONE LOOKUP every face reaches through
	* {@link CherryToolEngine.#projectMessage}, and it returns the PARTS LIST, not
	* a projection: the caller re-resolves every part's content from it, so a hit
	* never short-circuits the digest verification. A hit requires a stored entry
	* whose revision EQUALS the revision the current `agent.messages.list` row
	* carries; anything else is a miss, which costs exactly the walk a cold
	* process pays.
	*
	* The page is handed out BY REFERENCE, and that is safe precisely because it
	* is a list of RECORDS: the projection loop only reads it (it builds new part
	* objects), so no caller can mutate what a later hit reads.
	*/
	#cachedPartsPage(deviceId, messageId, revision) {
		const lookupKey = this.#messageKey(deviceId, messageId);
		const found = this.#messageCache.get(lookupKey);
		if (found === void 0 || found.revision !== revision) return void 0;
		return found.page;
	}
	/**
	* Holds one `agent.parts.list` RESULT for as long as the peer keeps serving
	* the message under the same revision, and makes room first.
	*
	* The refusal list is the mirror of {@link CherryToolEngine.#cachedPartsPage}
	* and belongs HERE, at the one store path, so no future caller can cache
	* something the lookup would never serve correctly:
	*
	*  - `revision === ''` — nothing to fence;
	*  - `page.truncated` — the parts walk stopped early, so the list is SHORT.
	*    REASON-BLIND on purpose: the circuit breaker (`'safety-bound'`) and a
	*    wait answer's spent budget (`'deadline'`) are both transient from the
	*    cache's point of view — the next read may well complete — and the ONE
	*    thing that must not happen is remembering a short list as if it were the
	*    peer's complete answer. Matching on the reason would leave the next
	*    reason word free to reintroduce that bug;
	*  - `bytes > messageCacheEntryBytes` — walked fresh every time instead.
	*
	* NOT a refusal: a message whose parts then FAILED to resolve. That
	* degradation happens in the projection loop, not in the list, so the held
	* records are still the peer's complete answer and the next read re-attempts
	* every part. (The previous, projection-cached design had to refuse an
	* `incomplete` message because the projection WAS the entry, and holding a
	* degraded one would have made a transient content failure permanent for as
	* long as the revision stood.)
	*
	* EVICTION IS FIFO, oldest insertion first, and it drops the device's entries
	* only: `Map` iterates in insertion order, which IS the policy, so no recency
	* structure has to be kept in sync. A refresh (`set` on an existing key) keeps
	* its position — deliberately not delete-then-set, which would make this LRU
	* (the reason is spelled out in {@link CherryToolEngine.#remember}).
	*
	* The entry is sized with `JSON.stringify(page.items).length`, the same cheap
	* approximation of wire cost {@link AGGREGATE_BYTES} uses — and here it is a
	* fair one, because what is held IS a subset of what travelled on the wire.
	* What it keeps OUT is the `{ref}` text (the multi-megabyte half); what it
	* KEEPS IN is inline part text, up to the peer's 4,096-character
	* `INLINE_TEXT_LIMIT` per part, and the entry is the AGGREGATED page rather
	* than one 3-item RPC page. A few hundred fat inline parts therefore reach
	* {@link MESSAGE_CACHE_ENTRY_BYTES}, which is what the bound is for: no single
	* entry may evict the device's working set. That it rarely bites for real
	* traffic is an expectation, not a measurement.
	*/
	#rememberPartsPage(deviceId, messageId, revision, page) {
		if (revision === "") return;
		if (page.truncated) return;
		const bytes = JSON.stringify(page.items).length;
		if (bytes > Math.min(this.#messageCacheEntryBytes, this.#messageCacheBytesPerDevice)) return;
		const key = this.#messageKey(deviceId, messageId);
		const previous = this.#messageCache.get(key)?.bytes ?? 0;
		const growth = Math.max(0, bytes - previous);
		let evicted = 0;
		for (const candidate of [...this.#messageCache.keys()]) {
			if ((this.#deviceMessageCacheBytes.get(deviceId) ?? 0) + growth <= this.#messageCacheBytesPerDevice) break;
			if (!candidate.startsWith(`${deviceId}${CACHE_KEY_SEPARATOR}`)) continue;
			if (candidate === key) continue;
			this.#dropCachedMessage(candidate);
			evicted += 1;
		}
		this.#messageCache.set(key, {
			revision,
			bytes,
			page
		});
		this.#deviceMessageCacheBytes.set(deviceId, (this.#deviceMessageCacheBytes.get(deviceId) ?? 0) - previous + bytes);
		if (evicted > 0) console.warn(`[cherry-remote] message cache for device ${deviceId} reached its ${this.#messageCacheBytesPerDevice}-byte budget; evicted ${evicted} ${evicted === 1 ? "oldest entry" : "oldest entries"} (they will be re-read from the desktop on next use)`);
	}
	/**
	* Removes one entry and returns its bytes to the device's total — the ONE
	* path by which an entry LEAVES {@link CherryToolEngine.#messageCache}.
	*
	* One delete path is what keeps {@link CherryToolEngine.#deviceMessageCacheBytes}
	* true: every route that removes (an eviction, a device being forgotten) runs
	* through here, so no caller can drop from the map and leave the total
	* counting bytes nothing holds. (A REFRESH is not a removal — it replaces the
	* value in place and the store corrects the total by the size difference.)
	* A device whose last entry leaves has its total key REMOVED rather than
	* zeroed, so the totals map describes exactly the devices holding memory.
	*/
	#dropCachedMessage(key) {
		const entry = this.#messageCache.get(key);
		if (entry === void 0) return;
		this.#messageCache.delete(key);
		const deviceId = key.slice(0, key.indexOf(CACHE_KEY_SEPARATOR));
		const remaining = (this.#deviceMessageCacheBytes.get(deviceId) ?? 0) - entry.bytes;
		if (remaining > 0) this.#deviceMessageCacheBytes.set(deviceId, remaining);
		else this.#deviceMessageCacheBytes.delete(deviceId);
	}
	/**
	* The ONE write path into {@link CherryToolEngine.#revisionCache} and
	* {@link CherryToolEngine.#executionCache}.
	*
	* Every writer goes through here instead of touching the map, because the
	* capacity bound is only as good as its coverage: a single `map.set` left
	* raw would be an unbounded growth path that no test at a small bound would
	* notice. The mechanics are the same for all three caches, and they are
	* deliberately trivial:
	*
	*  - `Map` iterates in INSERTION order, so the first key is the oldest;
	*  - an INSERT whose key is NEW first makes room (evicting this device's
	*    oldest entry when the device is already at the bound) and then sets the
	*    new key at the END — it becomes the newest. Steady state therefore holds
	*    at most `cacheEntriesPerDevice` entries per device; the check runs
	*    BEFORE the insert, so the map never passes the bound by one.
	*  - a REFRESH (an existing key) overwrites the value in place. `Map.set` on
	*    an existing key keeps its position, which is why no delete-then-set is
	*    used: that WOULD move the key to the back.
	*
	* WHY FIFO rather than LRU. Both bound the map, so the choice is not about
	* the cap; it is about what it costs to maintain and to reason about. FIFO
	* needs no bookkeeping at all — `Map` insertion order IS the policy — so
	* there is no recency structure to keep in sync with three caches and two
	* write paths. And eviction here never costs correctness, only a re-read:
	* every value is derived state the desktop serves authoritatively, so an
	* evicted (or wrongly evicted) entry costs one round trip on next use, not a
	* wrong answer. LRU's extra bookkeeping would buy a hit-rate improvement on
	* exactly the wrong shapes — a working set larger than the bound, where
	* either policy evicts something live.
	*
	* The warning names only the device and the count — never session ids.
	*/
	#remember(cache, deviceId, key, value) {
		if (!cache.has(key)) this.#evictOldestForKey(cache, deviceId);
		cache.set(key, value);
	}
	/**
	* Drops the device's oldest entry when the device is already AT the bound.
	*
	* `Map` iteration is insertion-ordered, so the first matching key is the
	* oldest one for that device. The scan is bounded by the map's own size —
	* which the bound keeps small — and stops at the first hit.
	*/
	#evictOldestForKey(cache, deviceId) {
		const prefix = `${deviceId}${CACHE_KEY_SEPARATOR}`;
		let own = 0;
		let oldest;
		for (const key of cache.keys()) {
			if (!key.startsWith(prefix)) continue;
			own += 1;
			if (oldest === void 0) oldest = key;
		}
		if (own < this.#cacheEntriesPerDevice || oldest === void 0) return;
		cache.delete(oldest);
		console.warn(`[cherry-remote] cache for device ${deviceId} reached its ${this.#cacheEntriesPerDevice}-entry bound; evicted the oldest entry (it will be re-read from the desktop on next use)`);
	}
	/** Removes one key from a cache — the ONE delete path, beside `#remember`. */
	#forget(cache, key) {
		cache.delete(key);
	}
	/**
	* Joins the device's connection-state channel ONCE, so its caches can be
	* invalidated when the pairing itself stops being good (P3-2).
	*
	* What this closes: the caches outlive every ordinary reconnect — that is
	* their point — so a device that was re-paired (or whose grant was revoked
	* and re-granted) would keep answering from snapshots taken against the OLD
	* pairing. The two transitions that say "this evidence is void" are the ones
	* where the peer REFUSED us rather than merely went away:
	*
	*  - `offline` — reached on a rejected `authenticate` (`GRANT_REVOKED` /
	*    `UNAUTHENTICATED`) and on the refresh-grace expiry, both of which mean
	*    the stored credential no longer describes a valid pairing. A transient
	*    network drop ALSO lands here and clears the caches unnecessarily; that
	*    is accepted, because the cost is one round trip per session on reuse and
	*    the alternative is keeping snapshots across an identity change. (The
	*    remembered command BODIES are the one exception: see `#forgetDevice`.)
	*  - `identity-mismatch` — the peer's pinned key changed: the pairing is over.
	*
	* {@link CherryToolEngine.#resolve} installs the watch on every tool call that
	* names a device, and {@link CherryToolEngine.#watchedConnections} makes that
	* idempotent.
	*
	* RESIDUAL WINDOW, stated where the hook is: invalidation happens on STATE
	* TRANSITIONS, and a live session's revisions can move WITHOUT one. A message
	* edited on the desktop while the link stays up leaves a cached
	* `expectedIdleRevision` behind, and `cherry_send` then eats the peer's
	* CONFLICT ("Session is not idle at the expected revision") with no re-list
	* hint in the verdict. `#admitSend`'s single self-heal absorbs the common
	* case; the rest is the documented cost of caching at all, and closing it
	* (a verdict shape change) is deliberately OUT of this batch.
	*/
	#watchConnection(deviceId, connection) {
		const watch = this.#deps.watchDeviceState;
		if (watch === void 0) return;
		if (this.#watchedConnections.has(connection)) return;
		this.#watchedConnections.add(connection);
		watch(deviceId, (state) => {
			if (state !== "offline" && state !== "identity-mismatch") return;
			this.#tasksUnsupported.delete(connection);
			this.#tasksMissingMethods.delete(connection);
			this.#forgetDevice(deviceId, { dropCommandBodies: state === "identity-mismatch" });
		});
	}
	/**
	* Every cache key that belongs to one device, for eviction.
	*
	* A prefix match is safe because the device id is the FIRST component and the
	* separator cannot appear inside an id: the only strings that start with
	* `${deviceId}\u0000` are that device's own entries. Called when the device
	* leaves the archive (`cherry_unpair`), so a re-paired device cannot inherit
	* the previous pairing's snapshots and a long-lived process does not
	* accumulate entries for devices that no longer exist.
	*
	* The remembered command bodies obey a NARROWER seam than the read caches:
	* `dropCommandBodies` is passed by the callers that invalidate the PAIRING
	* (unpair, identity-mismatch), never by an ordinary `offline`. What a body
	* replays against — the peer's command ledger — survives a reconnect, and the
	* body is the only local copy of the exact bytes that ledger will accept, so
	* a link drop that emptied it would cost the recovery itself, where the read
	* caches merely pay one re-walk.
	*/
	#forgetDevice(deviceId, options = {}) {
		const prefix = `${deviceId}\u0000`;
		for (const key of [...this.#revisionCache.keys()]) if (key.startsWith(prefix)) this.#forget(this.#revisionCache, key);
		for (const key of [...this.#executionCache.keys()]) if (key.startsWith(prefix)) this.#forget(this.#executionCache, key);
		for (const key of [...this.#interactionCache.keys()]) if (key.startsWith(prefix)) this.#forget(this.#interactionCache, key);
		for (const key of [...this.#messageCache.keys()]) if (key.startsWith(prefix)) this.#dropCachedMessage(key);
		if (options.dropCommandBodies === true) {
			for (const key of [...this.#commandBodies.keys()]) if (key.startsWith(prefix)) this.#forget(this.#commandBodies, key);
		}
	}
	/**
	* The command remembered for one caller-supplied `commandId`, keyed
	* `<deviceId>\0<commandId>` — or `undefined` when this device has never
	* emitted one (a first attempt, or an entry the FIFO evicted).
	*
	* The METHOD is the caller's to judge, and it is a THREE-WAY decision, never
	* a miss:
	*
	*  - no entry → a fresh call;
	*  - an entry under the caller's own method → match the fingerprint, then
	*    replay or refuse;
	*  - an entry under a DIFFERENT method → a MISMATCH, refused locally. An id
	*    minted for `agent.messages.send` is not a respond retry, and collapsing
	*    that case into "no entry" would send a respond under a send's id and
	*    let the PEER answer the conflict one round trip later.
	*/
	#recallCommandBody(deviceId, commandId) {
		return this.#commandBodies.get(this.#cacheKey(deviceId, commandId));
	}
	/**
	* TEST SEAM — the remembered bodies, as one `commandId` per device.
	*
	* The memory itself is PRIVATE, and stays that way for callers. What a test
	* needs to assert is its bookkeeping — that the bound evicts the oldest entry
	* and that {@link CherryToolEngine.#forgetDevice} drops a device's entries —
	* and neither can be observed through a real retry: a retry of an evicted id
	* is indistinguishable from a retry of an absent one, because both are refused
	* locally by the same rule. Keys are rendered WITHOUT the device component so
	* a test reads ids, not cache internals.
	*/
	rememberedCommandIds(deviceId) {
		const prefix = `${deviceId}${CACHE_KEY_SEPARATOR}`;
		return [...this.#commandBodies.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
	}
	/**
	* TEST SEAM — fill the memory the way a long-lived process would: one entry
	* per id, WITHOUT spending a wire call on each. The bound and the FIFO order
	* are the engine's own ({@link CherryToolEngine.#rememberCommandBody}), which
	* is what makes this a test of the real policy rather than of a mock of it.
	*/
	rememberCommandBodyForTest(deviceId, commandId) {
		this.#rememberCommandBody(deviceId, commandId, {
			method: "agent.messages.send",
			fingerprint: {
				sessionId: "session-for-test",
				text: "text-for-test"
			},
			body: {
				commandId,
				sessionId: "session-for-test",
				text: "text-for-test",
				expectedIdleRevision: "0"
			}
		});
	}
	/**
	* Remembers the exact body one caller-supplied `commandId` was ISSUED with,
	* evicting this device's oldest entry when it is at the bound.
	*
	* FIFO, per device: `Map` insertion order IS the policy, the same deliberate
	* choice the session caches document, and a `set` on an EXISTING key keeps its
	* position — a refresh is a rewrite, not a use, so the policy stays
	* insert-order rather than becoming LRU. One line per eviction, naming the
	* device and the bound only.
	*/
	#rememberCommandBody(deviceId, commandId, remembered) {
		const key = this.#cacheKey(deviceId, commandId);
		if (!this.#commandBodies.has(key)) {
			let own = 0;
			let oldest;
			for (const candidate of this.#commandBodies.keys()) {
				if (!candidate.startsWith(`${deviceId}\u0000`)) continue;
				own += 1;
				if (oldest === void 0) oldest = candidate;
			}
			if (own >= this.#commandBodyEntriesPerDevice && oldest !== void 0) {
				this.#commandBodies.delete(oldest);
				console.warn(`[cherry-remote] remembered command bodies for device ${deviceId} reached their ${this.#commandBodyEntriesPerDevice}-commandId bound; evicted the oldest (a retry of that commandId now re-derives its body, and the peer decides whether it replays)`);
			}
		}
		this.#commandBodies.set(key, remembered);
	}
	/**
	* The session's current idle revision, from the SUBSCRIPTION CACHE.
	*
	* Two sources, in this order:
	*  1. the REAL-TIME event stream — a `session.updated` carries the peer's own
	*     `idleRevision`, which is the freshest value the plugin can hold;
	*  2. a baseline `agent.sessions.get`, used when the cache has nothing.
	*
	* The sent `expectedIdleRevision` must be a revision the peer recognises as
	* current, so the baseline is mandatory rather than optional: guessing would
	* earn a CONFLICT from a session that had merely moved on.
	*/
	async #idleRevision(connection, subscriptions, deviceId, sessionId) {
		const streamed = this.#streamedIdleRevision(subscriptions, sessionId);
		if (streamed !== void 0) {
			this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), streamed);
			return streamed;
		}
		const cached = this.#revisionCache.get(this.#cacheKey(deviceId, sessionId));
		if (cached !== void 0) return cached;
		const sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId });
		const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
		const idle = optionalString(session["idleRevision"]) ?? optionalString(session["historyRevision"]);
		if (idle === void 0) throw new Error(`agent.sessions.get returned no idle revision for session ${sessionId}`);
		this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle);
		return idle;
	}
	/** The newest idle/history revision the session's live events have carried. */
	#streamedIdleRevision(subscriptions, sessionId) {
		let revision;
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			if (String(entry["kind"] ?? "") !== "session.updated") continue;
			const payload = isRecord$1(entry["payload"]) ? entry["payload"] : {};
			revision = optionalString(payload["idleRevision"]) ?? optionalString(payload["historyRevision"]) ?? revision;
		}
		return revision;
	}
	/**
	* The session's ACTIVE execution id, from the most authoritative source
	* available — in this order:
	*
	*  1. the live `execution.updated` stream (a non-terminal status means the run
	*     is still in flight; a terminal one means nothing is);
	*  2. the PEER's current `agent.sessions.get` snapshot, which is the ground
	*     truth about what is running right now;
	*  3. the local cache, and only as a value the peer CONFIRMS — a cached id the
	*     peer no longer reports is dropped rather than returned.
	*
	* The cache deliberately does NOT outrank the peer (I2): a stale entry would
	* otherwise become the `execution-mismatch` authority, refusing a caller that
	* holds the CORRECT live id and telling it the wrong one.
	*
	* Shared by `cherry_cancel` and the responder's `expectedExecutionId` — ONE
	* source, so the two can never disagree about what is running.
	*/
	async #activeExecutionId(connection, subscriptions, deviceId, sessionId) {
		const streamed = this.#streamedActiveExecution(subscriptions, sessionId);
		if (streamed !== void 0) {
			this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), streamed);
			return streamed;
		}
		const sessionResult = await connection.rpc.request("agent.sessions.get", { sessionId });
		const session = isRecord$1(sessionResult["session"]) ? sessionResult["session"] : {};
		const idle = optionalString(session["idleRevision"]) ?? optionalString(session["historyRevision"]);
		if (idle !== void 0) this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle);
		const active = optionalString(session["activeExecutionId"]);
		if (active !== void 0) {
			this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), active);
			return active;
		}
		this.#forget(this.#executionCache, this.#cacheKey(deviceId, sessionId));
	}
	/**
	* The live stream's verdict on the session's active execution: the newest
	* `execution.updated`'s executionId while it is non-terminal, or undefined
	* once it has settled (the run is over, so nothing is active).
	*/
	#streamedActiveExecution(subscriptions, sessionId) {
		let active;
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			if (String(entry["kind"] ?? "") !== "execution.updated") continue;
			const payload = isRecord$1(entry["payload"]) ? entry["payload"] : {};
			const executionId = optionalString(payload["executionId"]);
			const status = optionalString(payload["status"]);
			if (executionId === void 0 || status === void 0) continue;
			active = TERMINAL_EXECUTION_STATUSES.includes(status) ? void 0 : executionId;
		}
		return active;
	}
	/**
	* The cached interaction snapshot — the SOURCE of respond's staleness triple.
	*
	* Two sources, in this order:
	*  1. the REAL-TIME `interaction.updated` stream, folded into the cache before
	*     every lookup (spec §3.6: the soft terminal rides exactly these events);
	*  2. ONE `agent.interactions.list` query, when the stream has never carried
	*     this interaction. That path is not optional: an approval card the peer
	*     persisted only after the turn ended never streams live, so the query is
	*     the only way to discover it.
	*
	* The caller supplies NONE of these values — it cannot know what the plugin
	* has actually observed.
	*/
	async #interactionSnapshot(connection, subscriptions, deviceId, sessionId, interactionId) {
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			if (String(entry["kind"] ?? "") !== "interaction.updated") continue;
			const payload = isRecord$1(entry["payload"]) ? entry["payload"] : {};
			if (optionalString(payload["interactionId"]) !== interactionId) continue;
			this.#rememberInteraction(deviceId, sessionId, payload);
		}
		const streamed = this.#interactionCache.get(this.#interactionKey(deviceId, sessionId, interactionId));
		if (streamed !== void 0) return streamed;
		const page = await this.#aggregate(connection, "agent.interactions.list", { sessionId }, (result) => ({
			...arrayOf(result["items"]),
			nextCursor: result["nextCursor"]
		}), {
			limit: MAX_AGGREGATE_LIMIT,
			safetyBound: MAX_AGGREGATE_LIMIT,
			maxPerPage: INTERACTIONS_LIST_PAGE_CLAMP
		});
		for (const item of page.items) this.#rememberInteraction(deviceId, sessionId, item);
		return this.#interactionCache.get(this.#interactionKey(deviceId, sessionId, interactionId));
	}
	/**
	* Records one interaction's staleness snapshot from a wire view.
	*
	* A PENDING interaction also refreshes the session's active-execution cache,
	* because the run it blocks is by definition still in flight. A SETTLED
	* (approved/denied/expired) one deliberately does NOT: its execution may have
	* finished long ago, and recording it would make `cherry_cancel` name a dead
	* run and turn an idle session into a peer-side CONFLICT instead of the
	* in-band `no-active-execution`.
	*/
	#rememberInteraction(deviceId, sessionId, raw) {
		const interactionId = optionalString(raw["interactionId"]);
		const revision = optionalString(raw["revision"]);
		const executionId = optionalString(raw["executionId"]);
		const inputDigest = optionalString(raw["inputDigest"]);
		if (interactionId === void 0 || revision === void 0 || executionId === void 0) return;
		if (inputDigest === void 0) return;
		this.#remember(this.#interactionCache, deviceId, this.#interactionKey(deviceId, sessionId, interactionId), {
			revision,
			executionId,
			inputDigest
		});
		if (raw["status"] === "pending") this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), executionId);
	}
	/**
	* The session's current EVENT cursor, for a result that has to say where the
	* event stream stands (this one IS an input: `cherry_events` takes it).
	* Read from the subscription cache without advancing the ACK cursor —
	* waiters CONSUME, they do not acknowledge (controller ruling: ack stays the
	* `cherry_events` delivery call site).
	*/
	#cursorOf(subscriptions, sessionId) {
		const result = subscriptions.read(sessionId);
		return "events" in result ? result.nextCursor : void 0;
	}
	/**
	* The cursor a re-ensure should resume a MID-WAIT session from.
	*
	* It CANNOT be {@link #cursorOf} at the moment of recovery: the subscription
	* is gone by definition, so `read` answers `cursor-out-of-window` and there is
	* no layer cursor left to ask for. So the cursor is CARRIED — the last one the
	* layer handed out while the session was still live, captured on every pass of
	* the wait.
	*
	* Carrying it matters because the two recovery modes are NOT equivalent for a
	* waiter. A cursor lets the peer REPLAY, so the events that arrived while the
	* stream was down reach the fold as events — which is all `#observedState`
	* understands. A cursorless ensure lands in checkpoint mode instead, which
	* rebuilds peer-side STATE and delivers no events at all: the run could settle
	* and this wait would never see it. The carried cursor keeps the recovery on
	* the replay path.
	*
	* It is only usable while its EPOCH still matches: a re-subscribe creates a
	* new peer-side stream, and offering a foreign epoch is refused as "epoch
	* changed". That refusal is not a hazard — the layer answers it by falling
	* back to a checkpoint, which is the same place the cursorless call would have
	* landed — so the stale-epoch cursor is passed through rather than guessed
	* about here.
	*/
	#resumeCursorOf(carried) {
		return carried;
	}
	/**
	* The wait's terminal answer when its event stream could not be rebuilt.
	*
	* A RESULT, not a throw: the run is almost certainly fine — it is this
	* harness's VIEW of it that was lost — and a caller that can read the session
	* back (`cherry_read` needs no subscription) has everything it needs to
	* recover. The `guidance` says so in one sentence, because a bare status name
	* leaves the caller with no next step.
	*
	* The execution id is still reported whenever the wait had attached to one,
	* so a caller can re-wait on it or read it back by id rather than guess.
	*/
	#subscriptionLostResult(sessionId, executionId, commandId, reason) {
		console.warn(`[cherry-remote] wait on session ${sessionId} lost its event subscription and could not re-establish it (${reason || "the session is no longer tracked"}); reporting subscription-lost rather than inventing a timeout`);
		return {
			status: "subscription-lost",
			sessionId,
			executionId: executionId ?? null,
			...commandId === void 0 ? {} : { commandId },
			reason: reason === "" ? "the session is no longer tracked" : reason,
			guidance: SUBSCRIPTION_LOST_GUIDANCE
		};
	}
	/**
	* The waiter: parks until the session's EXECUTION reaches one of the four
	* terminal states, an unanswered interaction makes the run a SOFT terminal,
	* or the window elapses.
	*
	* The predicate covers the execution dimension ONLY. A command receipt's
	* `interrupted` — where the command's outcome is undecided — is a different
	* dimension and deliberately does NOT settle a wait (Task 13 asserts the two
	* layers separately).
	*
	* Waiters do not ack what they fold. The subscription LAYER acks its own
	* buffer on a byte watermark (issue #212) so the peer keeps delivering past
	* its un-acked window; that ack is about flow control, not consumption.
	*
	* A wait can also end because the LINK went away — the plugin was torn down,
	* the device was unpaired, or the connection closed. That is not a timeout and
	* not a terminal state: the run's outcome is simply unknowable, so the wait
	* FAILS FAST with the established {@link DeviceUnavailableError} rather than
	* parking out its whole window. Without this check a torn-down pool's parked
	* waiter would sit for the full timeout (120s by default), because `waitFor`'s
	* rejection — the disposal signal — is deliberately swallowed below.
	*/
	async #awaitRun(connection, subscriptions, sessionId, options) {
		const deadline = options.startedAt + options.timeoutMs;
		const answerDeadline = new AssemblyDeadline(options.startedAt, answerWindowFor(options.timeoutMs));
		let latestExecutionId = options.executionId;
		const baselineSeq = options.baselineSeq ?? this.#newestSeq(subscriptions, sessionId);
		const observation = {};
		let reEnsureAttempted = false;
		let reEnsureFailure = "";
		let carriedCursor;
		for (;;) {
			if (options.signal?.aborted === true) throw new RunAbortedError(latestExecutionId);
			if (connection.state !== "connected") throw new DeviceUnavailableError(connection.record.deviceId, connection.state);
			if (!subscriptions.activeSessions().includes(sessionId)) {
				if (reEnsureAttempted) return this.#subscriptionLostResult(sessionId, latestExecutionId, options.commandId, reEnsureFailure);
				reEnsureAttempted = true;
				try {
					await subscriptions.ensure(sessionId, this.#resumeCursorOf(carriedCursor));
				} catch (error) {
					reEnsureFailure = error instanceof Error ? error.message : String(error);
					return this.#subscriptionLostResult(sessionId, latestExecutionId, options.commandId, reEnsureFailure);
				}
				continue;
			}
			const observed = this.#observedState(subscriptions, sessionId, {
				baselineSeq,
				carry: observation,
				...latestExecutionId === void 0 ? {} : { awaitedExecutionId: latestExecutionId }
			});
			if (observed.executionId !== void 0) latestExecutionId = observed.executionId;
			const pending = observed.pendingInteractions[0];
			if (pending !== void 0) return {
				status: "awaiting-interaction",
				sessionId,
				executionId: observed.executionId ?? options.executionId ?? null,
				...options.commandId === void 0 ? {} : { commandId: options.commandId },
				interactionId: pending.interactionId,
				kind: pending.kind,
				summary: pending.summary,
				questions: pending.questions,
				pendingInteractions: observed.pendingInteractions,
				cursor: this.#cursorOf(subscriptions, sessionId)
			};
			if (observed.terminalStatus !== void 0) return await this.#terminalResult(connection, subscriptions, sessionId, observed.terminalStatus, {
				...latestExecutionId === void 0 ? {} : { executionId: latestExecutionId },
				...options.commandId === void 0 ? {} : { commandId: options.commandId },
				...observed.terminalMessageId === void 0 ? {} : { terminalMessageId: observed.terminalMessageId },
				...observed.terminalError === void 0 ? {} : { executionError: observed.terminalError }
			}, answerDeadline);
			const now = performance.now();
			if (now >= deadline) return await this.#timeoutResult(connection, subscriptions, sessionId, {
				timeoutMs: options.timeoutMs,
				...latestExecutionId === void 0 ? {} : { executionId: latestExecutionId },
				...options.commandId === void 0 ? {} : { commandId: options.commandId }
			}, answerDeadline);
			const cursor = this.#cursorOf(subscriptions, sessionId);
			if (cursor !== void 0) carriedCursor = cursor;
			const pollMs = Math.min(this.#waitPollMs, Math.max(1, deadline - now));
			const park = subscriptions.waitFor(sessionId, cursor);
			try {
				if (!await Promise.race([park.promise.then(() => true, () => false), sleep(pollMs).then(() => true)])) await sleep(pollMs);
			} finally {
				park.dispose();
			}
		}
	}
	/**
	* The session's observed execution/interaction state, as the real-time event
	* stream has reported it.
	*
	* Two scoping rules make this correct across CONSECUTIVE runs on one session
	* (the session buffer is cumulative and an ack does not shrink it, so a naive
	* replay would re-see every prior run's terminal):
	*
	*  1. **A terminal is attributed to its own execution.** `terminalStatus` is
	*     reported ONLY for `awaitedExecutionId`; every other execution's terminal
	*     is ignored. This is the fix for the stale-terminal bug — a second send
	*     on one session must not read the FIRST run's `completed` and return
	*     while its own run is still in flight.
	*  2. **Only terminals are cut at the baseline; pendings never are.** The
	*     baseline excludes an execution that settled BEFORE this wait began, but
	*     a still-unanswered interaction is not history — it is exactly the soft
	*     terminal the waiter exists to report, so it must stay visible however
	*     long it has been pending.
	*  3. **A wait with no id ADOPTS the first post-baseline run.** See
	*     {@link CherryToolEngine.#adoptExecution}.
	*
	* `terminalStatus` is the closed four-state set; the receipt dimension's
	* `interrupted` never lands here.
	*
	* `pendingInteractions` is a SET, not a slot: the soft-terminal predicate is
	* "ANY unanswered pending interaction" (spec §3.6), so two pendings where the
	* later-registered settles first must leave the earlier one visible.
	*
	* INCREMENTAL BY DESIGN. The fold is cumulative over the session buffer, which
	* only ever APPENDS, so re-reading it from index 0 on every poll pass is
	* wasted work that grows with the run's length. `carry` is the fold state from
	* the previous pass; when supplied, only entries with a seq above
	* `carry.scannedSeq` are folded, and the pending map / settled set / terminal
	* observation are inherited rather than rebuilt. The semantics are IDENTICAL —
	* the same events are folded in the same order, exactly once — because the
	* buffer preserves order and `scannedSeq` only ever moves forward.
	*
	* A caller with no carry (the first pass) simply folds everything, which is
	* still linear in the buffer once.
	*/
	#observedState(subscriptions, sessionId, options) {
		const state = { pendingInteractions: [] };
		const awaited = options.awaitedExecutionId ?? options.carry?.awaited ?? this.#adoptExecution(subscriptions, sessionId, options.baselineSeq);
		const pending = options.carry?.pending ?? /* @__PURE__ */ new Map();
		const settledBeforeBaseline = options.carry?.settledBeforeBaseline ?? /* @__PURE__ */ new Set();
		const scannedSeq = options.carry?.scannedSeq;
		state.executionId = options.carry?.executionId;
		state.terminalStatus = options.carry?.terminalStatus;
		state.terminalMessageId = options.carry?.terminalMessageId;
		state.terminalError = options.carry?.terminalError;
		let scannedSeqNext = scannedSeq ?? -Infinity;
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			const seq = Number(entry["seq"]);
			if (scannedSeq !== void 0 && Number.isFinite(seq) && seq <= scannedSeq) continue;
			if (Number.isFinite(seq) && seq > scannedSeqNext) scannedSeqNext = seq;
			const beforeBaseline = !Number.isFinite(seq) || seq <= options.baselineSeq;
			const kind = String(entry["kind"] ?? "");
			const payload = isRecord$1(entry["payload"]) ? entry["payload"] : {};
			if (kind === "interaction.updated") {
				const interactionId = optionalString(payload["interactionId"]);
				const status = optionalString(payload["status"]);
				if (interactionId === void 0) continue;
				if (status !== "pending") {
					pending.delete(interactionId);
					continue;
				}
				pending.set(interactionId, {
					interactionId,
					kind: optionalString(payload["kind"]) ?? "decision",
					summary: String(payload["summary"] ?? ""),
					questions: questionKeysOf(payload["input"])
				});
				continue;
			}
			if (kind !== "execution.updated") continue;
			const executionId = optionalString(payload["executionId"]);
			const status = optionalString(payload["status"]);
			if (executionId === void 0 || status === void 0) continue;
			const terminal = TERMINAL_EXECUTION_STATUSES.includes(status);
			if (beforeBaseline) {
				if (terminal) settledBeforeBaseline.add(executionId);
				continue;
			}
			if (awaited === void 0 || executionId !== awaited) continue;
			state.executionId = executionId;
			state.terminalStatus = terminal ? status : void 0;
			state.terminalError = terminal ? executionErrorOf(payload) : void 0;
			if (terminal) state.terminalMessageId = optionalString(payload["messageId"]);
		}
		if (state.terminalStatus === void 0 && awaited !== void 0 && settledBeforeBaseline.has(awaited) && pending.size === 0) {
			const settled = this.#settledStatusOf(subscriptions, sessionId, awaited, options.baselineSeq);
			state.terminalStatus = settled.status;
			state.terminalMessageId = settled.messageId;
			state.executionId = awaited;
		}
		state.pendingInteractions = [...pending.values()];
		if (options.carry !== void 0) {
			options.carry.pending = pending;
			options.carry.settledBeforeBaseline = settledBeforeBaseline;
			options.carry.awaited = awaited;
			options.carry.executionId = state.executionId;
			options.carry.terminalStatus = state.terminalStatus;
			options.carry.terminalMessageId = state.terminalMessageId;
			options.carry.terminalError = state.terminalError;
			options.carry.scannedSeq = Number.isFinite(scannedSeqNext) ? scannedSeqNext : void 0;
		}
		return state;
	}
	/**
	* The execution a wait with NO id should attach to: the first
	* `execution.updated` that arrived strictly after `baselineSeq`, or undefined
	* when no run has appeared yet.
	*
	* This is the "receipt did not name the run" recovery (see
	* {@link CherryToolEngine.#observedState}'s rule 3). The BASELINE is what
	* makes it sound rather than a guess: an execution whose only events sit at or
	* before the cut belongs to a run that was already under way when this wait
	* began, so it cannot be the run this command is about to start.
	*
	* "First" means first in the buffer's own order — the buffer is append-ordered
	* by construction, so this is the earliest post-baseline run, not whichever
	* event happens to be newest.
	*
	* ACCEPTED BOUND (adjudicated, no behavior change): both this scan and
	* {@link CherryToolEngine.#settledStatusOf} read the session buffer, which the
	* subscription layer TRIMS to its per-session byte budget by dropping the
	* OLDEST events. Once a run's `execution.updated` has been trimmed away, the
	* id it named is no longer knowable from here, so a wait that has not yet
	* attached to that run degrades to what it would have been without adoption at
	* all: it parks out its window and answers `timeout` (with the partial content
	* and the stop-point cursor, per spec §6's timeout row) rather than
	* `completed`. The bound is therefore ~2 MiB of buffered events per session —
	* the default budget — and reaching it takes a run that both emits that much
	* event traffic AND whose command receipt omitted `executionId`. The
	* degradation is bounded and recoverable rather than silent: `timeout` is a
	* non-failure answer, and `cherry_read` rebuilds the full picture without the
	* buffer.
	*
	* It is NOT fixed by scanning the peer's journal, because the peer's replay
	* window is itself bounded and the tool has no cursor to offer it — the same
	* trim would simply move one layer down, at the cost of an RPC on every pass.
	*/
	#adoptExecution(subscriptions, sessionId, baselineSeq) {
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			if (String(entry["kind"] ?? "") !== "execution.updated") continue;
			const seq = Number(entry["seq"]);
			if (Number.isFinite(seq) && seq <= baselineSeq) continue;
			const executionId = optionalString((isRecord$1(entry["payload"]) ? entry["payload"] : {})["executionId"]);
			if (executionId !== void 0) return executionId;
		}
	}
	/**
	* The terminal an awaited execution settled on at or before the baseline, or
	* undefined when it never settled. Only consulted for an awaited execution
	* that was already over when the wait began — the "I am waiting on a run that
	* has already finished" case `cherry_wait` must answer rather than park on.
	*/
	#settledStatusOf(subscriptions, sessionId, executionId, baselineSeq) {
		let settled = {};
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			if (String(entry["kind"] ?? "") !== "execution.updated") continue;
			const seq = Number(entry["seq"]);
			if (Number.isFinite(seq) && seq > baselineSeq) continue;
			const payload = isRecord$1(entry["payload"]) ? entry["payload"] : {};
			if (optionalString(payload["executionId"]) !== executionId) continue;
			const status = optionalString(payload["status"]);
			if (status !== void 0 && TERMINAL_EXECUTION_STATUSES.includes(status)) settled = {
				status,
				messageId: optionalString(payload["messageId"])
			};
		}
		return settled;
	}
	/**
	* The session's buffered events as raw views, oldest first — read through the
	* subscription layer's own `read` with NO cursor, so nothing is consumed and
	* no waiter can disturb the delivery ack.
	*
	* This is the real-time view the soft-terminal predicate is defined over
	* (spec §3.6: 「经实时 `interaction.updated` 入流」). It is deliberately NOT
	* `projection()`, which carries checkpoint-rebuilt STATE rather than stream
	* events and so has no notion of what arrived live.
	*
	* `seq` is preserved on each view — {@link CherryToolEngine.#observedState}
	* needs it to cut the fold at a baseline.
	*/
	#eventsOf(subscriptions, sessionId) {
		const result = subscriptions.read(sessionId);
		if (!("events" in result)) return [];
		return result.events.map((event) => event);
	}
	/**
	* The newest stream seq the session buffer holds — the baseline a waiter
	* captures at its start, so its fold sees only events that arrive AFTER it.
	*/
	#newestSeq(subscriptions, sessionId) {
		const events = this.#eventsOf(subscriptions, sessionId);
		let newest = 0;
		for (const entry of events) {
			const seq = Number(entry["seq"]);
			if (Number.isFinite(seq) && seq > newest) newest = seq;
		}
		return newest;
	}
	/**
	* The terminal aggregate: the run's status plus the assistant text THIS RUN
	* produced, with `{ref}` parts resolved through the same externalized content
	* walk `cherry_read` uses.
	*
	* `text` is RUN-SCOPED (spec §3.6: 「终态后聚合助手最终消息文本」). The session
	* history is cumulative and the peer appends a FRESH assistant message per
	* run, so concatenating every assistant message would re-deliver a prior
	* run's reply on the second send of a reused session — the primary workflow.
	* The cut is the terminal's own `messageId` when the peer named one (the
	* waiter carries it from `execution.updated`); without that name the text
	* falls back to the NEWEST assistant message (see
	* {@link aggregateAssistantText}). Either way the `messages` array stays on
	* the result as context, bounded by {@link TERMINAL_AGGREGATE_MESSAGES} and
	* {@link AGGREGATE_BYTES}.
	*
	* A CONTENT ASSEMBLY FAILURE DOES NOT UNDO THE VERDICT (issue #3). The run
	* really did settle on `status`; only the history read behind `text` failed.
	* Throwing would take the status and the run's identifiers down with it —
	* the field report could not even recover the `commandId` of the command it
	* had just issued. So the failure DEGRADES to a stub receipt: the verdict,
	* the session, the execution/command ids and the event cursor, plus
	* `aggregateError` and `guidance`, and NO `messages`/`text` (half an
	* assembly must never be presented as the run's output).
	*/
	async #terminalResult(connection, subscriptions, sessionId, status, extra, deadline) {
		const { terminalMessageId, ...rest } = extra;
		const cursor = this.#cursorOf(subscriptions, sessionId);
		let session;
		try {
			session = await this.#sessionSnapshot(connection, sessionId, deadline);
		} catch (error) {
			return this.#assemblyFailed({
				status,
				sessionId,
				...rest,
				cursor
			}, error);
		}
		const idle = optionalString(session["idleRevision"]) ?? optionalString(session["historyRevision"]);
		if (idle !== void 0) this.#remember(this.#revisionCache, connection.record.deviceId, this.#cacheKey(connection.record.deviceId, sessionId), idle);
		const assembled = await this.#assembledTerminalMessages(connection, sessionId, session, {
			status,
			sessionId,
			...rest,
			cursor
		}, deadline);
		if (assembled.failed !== void 0) return assembled.failed;
		return {
			status,
			sessionId,
			...rest,
			session,
			text: aggregateAssistantText(assembled.messages, typeof terminalMessageId === "string" ? terminalMessageId : void 0),
			messages: assembled.messages,
			cursor,
			...assembled.walk
		};
	}
	/**
	* The timeout result: NOT a failure. Partial content read so far +, whenever a
	* stop point can be named honestly, a `messagesResumeCursor` token marking
	* where the unread history begins. The token is missing in TWO OPPOSITE cases
	* — a COMPLETE walk, or a TRUNCATED one whose stop point could not be named —
	* and `messagesTruncated` is what tells them apart; see
	* {@link CherryMessageWalkVerdict.messagesResumeCursor}.
	*
	* The spec's own sentence (§3.6, 2026-10-09 design: 「超时不是失败：返回已收到
	* 的部分内容 + 当前游标，agent 可续查」) is a statement of that contract in
	* cursor terms, and BOTH halves are now answerable: the event cursor
	* (`cursor`, still returned) resumes the run's EVENT stream through
	* `cherry_events`, and `messagesResumeCursor` resumes the HISTORY through
	* `cherry_read`'s `messagesResumeCursor` argument (issue #26) — so "续查"
	* reaches the older messages instead of re-reading the newest window.
	*
	* Unlike the terminal aggregate the text here is NOT run-scoped: the run has
	* not settled, so there is no terminal message to cut at, and the whole point
	* of the timeout answer is to hand back the PARTIAL content produced so far
	* (spec §3.6: 超时非失败返回部分内容+游标).
	*
	* WHERE THE PARTIAL CONTENT ACTUALLY LIVES — and therefore how honest `text`
	* is. A run that has not settled has usually not committed anything to the
	* HISTORY face yet: on the real peer the assistant message exists as a
	* pending row whose `parts` are still empty, and the tokens stream on the
	* EVENT channel as `part.append` events. So a timeout's `text` is very often
	* `''`, and that empty string is the truthful answer: the newest assistant
	* message — this run's — has no parts in the history face. The content is in
	* the event stream, which is where `part.append` carries it; it reaches the
	* history face (and this aggregate) only when the run commits. The fallback
	* anchor is the NEWEST assistant message for exactly this reason: an older
	* message's text would say "this is your run's output" about a run that has
	* produced none. See {@link aggregateAssistantText}.
	*
	* The result also carries `progress` — a zero-round-trip HEARTBEAT: the
	* newest event already in this session's subscription buffer, with its kind.
	* It costs no RPC (the waiter holds the buffer) and it is the one thing that
	* lets a caller tell "the run is still moving" from "the stream went silent"
	* without a second call. Its limits are stated where it is built
	* ({@link CherryToolEngine.#timeoutProgress}).
	*/
	async #timeoutResult(connection, subscriptions, sessionId, extra, deadline) {
		const cursor = this.#cursorOf(subscriptions, sessionId);
		const progress = this.#timeoutProgress(subscriptions, sessionId);
		const identity = {
			status: "timeout",
			sessionId,
			...extra,
			cursor,
			...progress === void 0 ? {} : { progress }
		};
		let session;
		try {
			session = await this.#sessionSnapshot(connection, sessionId, deadline);
		} catch (error) {
			return this.#assemblyFailed(identity, error);
		}
		const assembled = await this.#assembledTerminalMessages(connection, sessionId, session, identity, deadline);
		if (assembled.failed !== void 0) return assembled.failed;
		return {
			status: "timeout",
			sessionId,
			...extra,
			session,
			text: aggregateAssistantText(assembled.messages),
			messages: assembled.messages,
			cursor,
			...progress === void 0 ? {} : { progress },
			...assembled.walk
		};
	}
	/**
	* The timeout answer's HEARTBEAT: the newest event the session's own
	* subscription buffer already holds, and its kind.
	*
	* ZERO ROUND TRIPS BY CONSTRUCTION. The waiter has been folding this buffer
	* every poll pass, so the newest entry is already in hand; asking the peer
	* (`agent.sessions.get`, a journal read) for the same fact would spend the
	* caller's window on a second RPC at the exact moment the first one is
	* already late — and would re-introduce the unbounded-ring-time defect this
	* result is being fixed for. Both numbers are read from one scan of the
	* buffer's tail, so they always describe the SAME event.
	*
	* ITS LIMITS, stated here rather than discovered by a caller:
	*
	*  - **Omitted when the buffer is empty.** An epoch rotation (a
	*    `resetRequired`, a re-subscribe, an LRU eviction) drops the buffer
	*    WHOLESALE, and a session with no event traffic at all starts empty. In
	*    both cases there is no event to report, so the field is ABSENT — never a
	*    zero or an invented seq, which a caller would read as "the stream is at
	*    position 0" and conclude the opposite of what is true.
	*  - **It is not a liveness PROOF, only a liveness HINT.** `seq` is this
	*    session's stream position, so an unchanged `lastEventSeq` across two
	*    timeouts means no event arrived in between — the stream is quiet, not
	*    that the run is dead (a run can legitimately emit nothing for a while).
	*    A CHANGED `lastEventSeq` is the strong signal: the run (or the session)
	*    is producing events.
	*  - **The buffer is bounded per session** (the subscriptions layer trims it
	*    to a byte budget by dropping the OLDEST events). That only ever hides
	*    old events, and the heartbeat reads the newest.
	*/
	#timeoutProgress(subscriptions, sessionId) {
		let newest;
		let newestSeq = Number.NEGATIVE_INFINITY;
		for (const entry of this.#eventsOf(subscriptions, sessionId)) {
			const seq = Number(entry["seq"]);
			if (!Number.isFinite(seq) || seq <= newestSeq) continue;
			newest = entry;
			newestSeq = seq;
		}
		if (newest === void 0) return void 0;
		return {
			lastEventSeq: newestSeq,
			lastEventKind: String(newest["kind"] ?? "")
		};
	}
	/**
	* The bounded history read the three wait answers share, with its two
	* possible outcomes folded into one type:
	*
	*  - the projection succeeded → `messages` + the walk verdict (which may
	*    itself say the walk was bounded or byte-capped — surfaced, never
	*    silent);
	*  - the projection FAILED → `failed`, the STUB RECEIPT the caller returns
	*    verbatim (issue #3): the verdict and the identifiers already collected
	*    in `identity`, plus `aggregateError` and `guidance`, and no content.
	*
	* Failure does not distinguish an integrity error from a transport fault
	* here, deliberately: `cherry_read`'s rule (an unverifiable `{ref}` fails the
	* WHOLE read) is about not presenting unverified content as a snapshot, and
	* that rule still holds — `cherry_read` still throws. A WAIT is a different
	* question: the run's verdict is already known and must survive, so here the
	* same failure degrades the CONTENT (`messages`/`text` absent) while the
	* verdict stands. Nothing unverified is handed back either way.
	*/
	async #assembledTerminalMessages(connection, sessionId, session, identity, deadline) {
		try {
			const { messages, ...walk } = await this.#readTerminalMessages(connection, sessionId, session, deadline);
			return {
				messages,
				walk
			};
		} catch (error) {
			return { failed: this.#assemblyFailed(identity, error) };
		}
	}
	/**
	* The STUB RECEIPT: the run's verdict and identifiers, the assembly failure,
	* and the route that rebuilds the content (issue #3).
	*
	* One builder for both failure points of all three wait faces — the session
	* snapshot and the message walk — so the shape cannot drift between paths
	* that mean the same thing. It is deliberately built from the CALLER's
	* identity object: the verdict is already known and true, and only the
	* content behind it failed.
	*
	* `aggregateError` is a TOOL RESULT, not a log line — see
	* {@link defineCherryTool} for the product decision (issue #161): a result is
	* the MODEL's signal, so it is not bounded by the logging rule, and the
	* 200-character clip here is this field's own choice.
	*
	* The LOG line IS the logging face, and it renders the failure as ONE bounded
	* string through {@link failureText} (issue #161). An assembly failure is
	* usually a peer RPC refusal — its `error.message` is the peer's own text,
	* capped at 512 characters by the failure schema — and the old line
	* interpolated it whole: one 512-char refusal made a 654-character line for
	* the `timeout` / `s-1` fixture (83 fixed prefix + 512 + 59 suffix). The
	* RESULT keeps the raw message's first 200 characters; a bound on the log
	* does not change what the model receives.
	*/
	#assemblyFailed(identity, error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[cherry-remote] the ${String(identity["status"])} answer for session ${String(identity["sessionId"])} could not assemble its content (${failureText(error)}); returning the verdict with the assembly failure reported`);
		return {
			...identity,
			aggregateError: message.slice(0, 200),
			guidance: AGGREGATE_FAILED_GUIDANCE
		};
	}
	/**
	* One session snapshot, inside the answer's budget when it has one (issue
	* #21).
	*
	* The snapshot is the FIRST request every wait answer makes (it carries the
	* `historyRevision` the history walk needs), so it sits inside the same
	* deadline as the walk: a link that would make the caller wait
	* `transportRetryWaitMs` for a replay must not do so after the answer's
	* budget is spent.
	*
	* A reply whose `session` is not a record yields `{}` — the same tolerance
	* every reader here applies — and the walk then finds no `historyRevision`
	* and answers with an empty message list. That is the pre-existing behaviour
	* and deliberately not an error: a peer that sends no session has no history
	* to read, which is different from one that refused the read.
	*/
	async #sessionSnapshot(connection, sessionId, deadline) {
		const result = await connection.rpc.request("agent.sessions.get", { sessionId }, deadline === void 0 ? void 0 : { deadline: deadline.instant });
		return isRecord$1(result["session"]) ? result["session"] : {};
	}
	/**
	* The session's recent messages, projected with `{ref}` parts aggregated
	* through `agent.content.read` — the SAME projection `cherry_read` uses
	* (spec §3.6: the terminal aggregate resolves externalized parts too).
	*
	* BOUNDED, in two dimensions (issue #3):
	*
	*  1. **Messages** — at most {@link TERMINAL_AGGREGATE_MESSAGES}, starting
	*     from the NEWEST page. The peer's `listSessionMessages` walks
	*     newest-first, so the walk reaches the current run's own messages first;
	*     history past the ceiling is not what a wait is asking for.
	*  2. **Bytes** — the projected messages are accumulated (their
	*     `JSON.stringify` length as a wire-cost proxy) and the projection stops
	*     once {@link AGGREGATE_BYTES} is exceeded. The message COUNT
	*     alone bounds nothing: one message may carry hundreds of parts, each a
	*     separate `agent.content.read`.
	*
	* The FIRST message is always projected and always kept WHOLE — it is the
	* newest, i.e. the run's own reply — so the byte budget is only ever checked
	* AFTER a complete message has been taken. That places the budget on the
	* same side as every other bound: the walk runs newest-first and stops
	* BETWEEN messages, so what it leaves out is the OLDER end of the history,
	* never the tail of a message it returned. A returned message missing part
	* of its OWN content is flagged by its own projection
	* ({@link CherryReadMessage.incomplete}) — a content verdict, not this
	* walk's. A walk that stopped for either reason comes back with the verdict
	* filled in (`messageWalkVerdict` handles the ceiling;
	* `'aggregate-bytes'` is attributed here), and the three callers (terminal,
	* timeout, idle) each surface it.
	*
	* THE STOP POINT IS THE SAME TOKEN `cherry_read` EMITS AND ACCEPTS (issue
	* #26), from the same helper ({@link messageResumeToken}), so the two message
	* faces can never word a stop differently:
	*
	*  - the WHOLE collected window was returned → `cursor:<peer position>`, the
	*    position the walk was handed when it stopped;
	*  - the stop happened INSIDE the window (a byte stop that trimmed collected
	*    messages) → `after:<last returned id>`. The peer's position sits past
	*    those trimmed messages and would skip them, and no peer cursor can be
	*    synthesised for the boundary (`AgentMessage` has no `createdAt`), so the
	*    anchor is the honest stop. It is feedable to `cherry_read` as
	*    `messagesResumeCursor`: the read scans from the newest end to the anchor
	*    and continues strictly after it.
	*
	* The token is missing in TWO OPPOSITE cases — a COMPLETE walk, and a
	* TRUNCATED one whose stop point could not be named — and `messagesTruncated`
	* is what tells them apart; absence never means "nothing older left" on its
	* own. See {@link CherryMessageWalkVerdict.messagesResumeCursor}.
	*/
	async #readTerminalMessages(connection, sessionId, session, deadline) {
		const historyRevision = optionalString(session["historyRevision"]);
		if (historyRevision === void 0) return { messages: [] };
		const messageList = messageListRequest(connection);
		const page = await this.#aggregate(connection, "agent.messages.list", {
			sessionId,
			historyRevision,
			...messageList.params
		}, (result) => ({
			...arrayOf(result["items"]),
			nextCursor: result["nextCursor"]
		}), {
			limit: TERMINAL_AGGREGATE_MESSAGES,
			deadline,
			maxPerPage: messageList.maxPerPage
		});
		const messages = [];
		let projectedBytes = 0;
		let stop;
		for (const raw of page.items) {
			if (deadline !== void 0 && deadline.expired()) {
				stop = "deadline";
				break;
			}
			const message = await this.#projectMessage(connection, sessionId, raw, deadline === void 0 ? {} : { deadline });
			messages.push(message);
			projectedBytes += JSON.stringify(message).length;
			if (projectedBytes >= AGGREGATE_BYTES) {
				stop = "aggregate-bytes";
				break;
			}
		}
		const leftBehind = messages.length < page.items.length || page.truncated;
		if (stop !== void 0 && leftBehind) {
			const resumeToken = messageResumeToken(page, messages.length, messages[messages.length - 1]?.messageId);
			return {
				messages,
				messagesTruncated: true,
				messagesTruncationReason: stop,
				...resumeToken === void 0 ? {} : { messagesResumeCursor: resumeToken }
			};
		}
		return {
			messages,
			...messageWalkVerdict(page, messages.length, messages[messages.length - 1]?.messageId)
		};
	}
	async #ensureSubscription(deviceId, sessionId) {
		const subscriptions = this.#deps.subs(deviceId);
		if (subscriptions.activeSessions().includes(sessionId)) return;
		await subscriptions.ensure(sessionId);
	}
	/**
	* Rebuilds one session's subscription in the BACKGROUND, for the recovery
	* paths that must not block the answer they are attached to (P3-3).
	*
	* It goes through the SAME `ensure` entry every other re-ensure uses — the
	* layer closes the old peer subscription first and subscribes once — rather
	* than inventing a second recovery route. Cursorless on purpose: the caller's
	* delivered cursor has just been REFUSED, so handing it back would ask the
	* peer to replay from exactly the position it said is outside its window.
	* The layer falls back to checkpoint mode, which rebuilds peer-side state
	* without events — the right mode when the cursor is the thing that is wrong.
	*
	* A failure here is logged and dropped: the delivery already succeeded, and
	* the caller can still `cherry_read` the history without this subscription.
	*/
	#reEnsureInBackground(deviceId, sessionId) {
		let layer;
		try {
			layer = this.#deps.subs(deviceId);
		} catch (error) {
			console.warn(`[cherry-remote] could not re-ensure session ${sessionId} of ${deviceId}: ${failureText(error)}`);
			return;
		}
		layer.ensure(sessionId).catch((error) => {
			console.warn(`[cherry-remote] re-ensuring session ${sessionId} of ${deviceId} failed: ${failureText(error)}`);
		});
	}
	/**
	* The session's current cache window start, or null when it is untracked.
	*
	* The subscriptions layer OWNS this boundary and now exposes it directly
	* (`windowStart(sessionId)`), so the tool reads it instead of rediscovering
	* it. It used to reconstruct the value from the outside by probing `read`
	* with candidate cursors, which was worse in every dimension: the probe
	* compared seqs as NUMBERS while the verdict compares them numerically too,
	* but it could not tell "below the window" apart from "wrong stream epoch",
	* and it scanned upward one seq at a time, so a session whose window start
	* was far above 0 walked the whole interval.
	*
	* The read-only accessor is the same adjudication `subscriptions.ts` records
	* for its own boundary (controller ruling in commit f2b852b): the layer is
	* the only thing that knows the window start, so it publishes it rather than
	* leaving callers to rediscover it.
	*
	* `streamEpoch` is reported from the LAYER's current epoch rather than from
	* the caller's stale cursor: the verdict is about what can be served NOW, and
	* echoing a foreign epoch back would name a stream this session never had.
	*/
	#windowStart(subscriptions, sessionId) {
		return subscriptions.windowStart(sessionId) ?? null;
	}
};
/**
* The array at `value`, or an empty array when the peer sent something else —
* plus HOW MANY entries were dropped as non-records (v0.1.3 review, P3-6a) and,
* when `value` is not an array AT ALL, the shape it was instead (issue #46).
*
* The count is returned rather than logged here because this helper has no
* idea which method it is projecting: the CALLER (`#aggregate`) owns the
* method name and the page's terminality, so it is the only place that can
* say "agent.sessions.list dropped 2" without guessing, and the only place
* that can decide what a wholesale drop means.
*
* `notAnArray` is the same division of labour for a DIFFERENT fault: a missing
* or wrong-typed `items` is a page the protocol does not allow (`pageOf` types
* it `array(item)`, and a page with nothing to say says `items: []`), so it
* must be refused rather than read as an empty page. It is reported, never
* thrown here, for the same reason the count is: only the caller knows the
* method and the params to name in the diagnosis.
*/
function arrayOf(value) {
	if (!Array.isArray(value)) return {
		items: [],
		dropped: 0,
		notAnArray: value === void 0 ? "missing" : value === null ? "null" : typeof value
	};
	const items = value.filter(isRecord$1);
	return {
		items,
		dropped: value.length - items.length
	};
}
/**
* One model row off the wire, projected for the picker (#426).
*
* A row without BOTH ids is dropped: `sessions.create` cannot name half a
* model, so such a row is not a candidate — the same rule the create call
* enforces. `name`/`providerName` are presentation only and stay optional.
*/
function projectModelOptions(items) {
	const rows = [];
	for (const item of items) {
		const modelId = optionalString(item["modelId"]);
		const providerId = optionalString(item["providerId"]);
		if (modelId === void 0 || providerId === void 0) continue;
		const name = optionalString(item["name"]);
		const providerName = optionalString(item["providerName"]);
		rows.push({
			modelId,
			providerId,
			...name === void 0 ? {} : { name },
			...providerName === void 0 ? {} : { providerName }
		});
	}
	return rows;
}
/**
* One agent row off the wire as the settings page's dropdown row (#260).
*
* A row with no usable `agentId` is DROPPED rather than labelled: an id-less
* agent can be neither selected nor saved, and inventing one would put a target
* on the page that no save could ever honour. A row with an id but no `name` is
* KEPT and reported nameless — the page falls back to the id, which is exactly
* what an operator would have typed by hand.
*/
function projectTargetAgents(items) {
	const rows = [];
	for (const item of items) {
		const agentId = optionalString(item["agentId"]);
		if (agentId === void 0) continue;
		const name = optionalString(item["name"]);
		const emoji = optionalString(item["emoji"]);
		rows.push({
			agentId,
			...name === void 0 ? {} : { name },
			...emoji === void 0 ? {} : { emoji }
		});
	}
	return rows;
}
/** The same projection for the workspace list — id plus label, nothing else. */
function projectTargetWorkspaces(items) {
	const rows = [];
	for (const item of items) {
		const workspaceId = optionalString(item["workspaceId"]);
		if (workspaceId === void 0) continue;
		const name = optionalString(item["name"]);
		rows.push({
			workspaceId,
			...name === void 0 ? {} : { name }
		});
	}
	return rows;
}
/** The caller's aggregate limit, defaulting to one page and capped at the max. */
function aggregateLimit(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return PAGE_ITEMS_FALLBACK;
	return Math.min(Math.max(Math.floor(value), 1), MAX_AGGREGATE_LIMIT);
}
/** Parses the tool-facing cursor argument into the protocol's cursor shape. */
function readCursor(value) {
	if (!isRecord$1(value)) return void 0;
	const { sessionId, streamEpoch, seq } = value;
	if (typeof sessionId !== "string" || typeof streamEpoch !== "string" || typeof seq !== "string") return void 0;
	return {
		sessionId,
		streamEpoch,
		seq
	};
}
/** A cancellable-free sleep, used only to bound a waiter's judgement cadence. */
function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
* The caller's wait window in ms, defaulting to {@link DEFAULT_WAIT_TIMEOUT_MS}.
*
* The default is a DEFAULT, never a ceiling (spec §3.6): a caller may raise or
* lower it freely, and the only floor is {@link MIN_WAIT_TIMEOUT_MS} — below
* that a "wait" would be a snapshot read wearing a wait's name.
*/
function waitTimeout(value) {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_WAIT_TIMEOUT_MS;
	return Math.max(MIN_WAIT_TIMEOUT_MS, Math.floor(value));
}
/**
* The question TEXTS an interaction asks its answers to be keyed by.
*
* The protocol carries a question interaction's input as serialized JSON under
* `input.text` (or an externalized `input.ref`), with the shape
* `{questions: [{question, options, ...}]}`. A caller answering by question
* text should not have to parse that itself, so the texts are surfaced.
*/
function questionKeysOf(input) {
	const parsed = parseQuestionInput(input);
	if (parsed === void 0) return [];
	return parsed;
}
/**
* Extracts the ordered question texts from an interaction input, if any.
*
* BEST-EFFORT BY DESIGN, and the `{ref}` branch is where that shows. The peer
* externalizes an interaction input above 4 KiB into a `{ref}`, and resolving
* one needs an `agent.content.read` round trip this pure parse has no way to
* make. So a `{ref}` input yields `undefined` and the caller gets an EMPTY
* question list.
*
* What that means for a caller is worth stating plainly: a question card whose
* input was externalized is UNANSWERABLE through the tool face today, because
* `cherry_respond`'s `response` form is keyed by question TEXT and there is no
* text to key by. The card is still visible (`cherry_interactions` reports its
* id, kind and summary) and a `decision` card is unaffected — its answer is the
* `decision` field, not a per-question map. Resolving `{ref}` inputs through the
* SAME externalized-content walk `cherry_read` uses is the deferred fix
* (adjudicated: documented best-effort now, `content.read` resolution later),
* and it is deferred rather than half-done because an unverified ref must never
* be presented as an answer key.
*/
function parseQuestionInput(input) {
	if (!isRecord$1(input)) return void 0;
	let body;
	if (typeof input["text"] === "string") try {
		body = JSON.parse(input["text"]);
	} catch {
		return;
	}
	else if (isRecord$1(input["ref"])) return;
	else body = input;
	if (!isRecord$1(body) || !Array.isArray(body["questions"])) return void 0;
	return body["questions"].map((question) => isRecord$1(question) ? optionalString(question["question"]) : void 0).filter((question) => question !== void 0);
}
/**
* The full stop-point TOKEN a message walk hands out (issue #26), or
* `undefined` when the walk has no older history left to name.
*
* ONE helper, shared by BOTH message-walk faces (`#readOnce` and
* `#readTerminalMessages` via {@link messageWalkVerdict}), because the marker
* is now also the resume INPUT: two independently derived tokens would give the
* two faces two dialects, and a caller that fed one into `cherry_read` would be
* refused by a token the bridge itself had just printed.
*
* `returned < page.items.length` says the walk stopped INSIDE the window it
* collected: messages it already holds were trimmed, so the page's own
* `nextCursor` — which sits past ALL of them — would skip them on the way back.
* A peer that OVERSHOT the requested page leaves items in the same position
* ({@link CherryPage.pageOverflow}) and takes the same branch, for the same
* reason. The token is then `after:<lastReturnedId>`, "strictly older than this
* one". With no id to anchor (a peer item that carried none) NO token is
* invented: a wrong anchor is worse than no anchor, and `truncated` still says
* the walk was cut. Otherwise the whole collected window was consumed, and the
* peer's page position is exactly where the unread history begins
* (`cursor:<pos>`).
*
* BOTH arms name a remainder only when the PARSER would accept it
* ({@link mangledRemainder}): empty, not equal to its own `.trim()` (which is
* leading/trailing whitespace), or carrying a control character anywhere is
* refused HERE exactly as `parseMessageResume` refuses it on replay. The
* emitter must never mint what the parser refuses — a token this tool will not
* take back is worse than none, because the refusal then surfaces at the RESUME
* call instead of at the answer that produced it. This is the CONTENT
* dimension; {@link withinResumeTokenCeiling} is the sibling LENGTH one. The
* `after:` anchor is covered by the same rule, not just the `cursor:` position:
* a message id is an `opaqueId` too, and padding is schema-valid, so a padded
* id really can reach the anchor.
*
* EXPORTED FOR ITS OWN TESTS. The LENGTH guard on the `after:` arm cannot be
* driven through a tool: an anchor is a message ID, and projecting that message
* means asking the peer for `agent.parts.list` with it, whose `messageId` is an
* `opaqueId` (256 characters). A peer item carrying an id above the token
* ceiling therefore fails its parts walk and is never RETURNED, so no walk
* reaches the point of naming it. The length guard on that arm is still
* required — the emitter must never mint what the parser refuses, whatever the
* peer's cap becomes — and this export is how a unit test pins it
* (`tests/unit/resumeTokenEmit.test.ts`). The CONTENT guard on both arms IS
* reachable, because `opaqueId` allows padding: `tests/integration/
* toolsReadResume.test.ts` ⑭d/⑭e drive it through the tools.
*/
function messageResumeToken(page, returned, lastReturnedId) {
	const anchor = nameableRemainder(optionalString(lastReturnedId));
	if (returned < page.items.length || page.pageOverflow === true) return anchor === void 0 ? void 0 : withinResumeTokenCeiling(`${RESUME_ANCHOR_PREFIX}${anchor}`);
	const position = nameablePeerPosition(optionalString(page.nextCursor));
	return position === void 0 ? void 0 : withinResumeTokenCeiling(`${RESUME_CURSOR_PREFIX}${position}`);
}
/**
* The CONTENT dimension of "a remainder this bridge may name", or `undefined`
* when it must not name one.
*
* The parsers run `mangledRemainder` on every remainder they read, so one that
* fails it is a remainder this tool would refuse on replay: naming it hands the
* caller a stop point that can never be used, and the refusal then surfaces at
* the RESUME call instead of at the answer that produced it (issues #70, #80).
* What it rejects, exactly: empty, not equal to its own `.trim()` (leading/
* trailing whitespace), or a control character ANYWHERE — an interior plain space
* is legal and round-trips.
*
* This is the parser's own predicate, not a copy of it, so the two sides cannot
* drift into two dialects. The sibling dimension is the LENGTH ceiling, judged
* on the FINAL token ({@link withinResumeTokenCeiling}).
*/
function nameableRemainder(value) {
	return value === void 0 || mangledRemainder(value) ? void 0 : value;
}
/**
* A remainder this bridge may name AS A PAGE POSITION: {@link nameableRemainder}
* plus the one refusal that applies to positions and NOT to anchors.
*
* `looksLikeV1ListToken` exists because a v1 list token (0.1.6: base64url of
* `{v,m,d,h,p}`) lives under `cursor:` and is indistinguishable from a peer
* position, so both parsers NAME and refuse it rather than forwarding it to a
* desktop that would silently serve its FIRST page. An emitter that wrapped such
* a position would mint `cursor:<v1 shape>` and then have its own parser answer
* "issued by an older plugin version" about a token this tool had just printed —
* the same broken round trip as #76/#80, one detector further out (issue #85).
*
* The `after:` arm deliberately does NOT use this: `parseMessageResume`'s
* `after:` branch never consults the detector, so an `after:` remainder of that
* shape is a token it accepts.
*/
function nameablePeerPosition(value) {
	const remainder = nameableRemainder(value);
	return remainder === void 0 || looksLikeV1ListToken(remainder) ? void 0 : remainder;
}
/**
* The token ceiling, enforced on the way OUT as well as in. A token this tool
* refuses to replay is worse than no token at all: `truncated` already says the
* walk was cut, and the remedy then follows the reason — a `'limit'` stop
* answers to a wider `limit` only where the caller owns that ceiling — so a
* stop point whose token would push past
* {@link MAX_RESUME_TOKEN_CHARS} is simply not named. Measured on the FINAL
* string, never on a reconstruction of its length, so a format change cannot
* leave the guard behind. Exactly at the ceiling is accepted — it is a length
* the parser takes back.
*/
function withinResumeTokenCeiling(token) {
	return token.length <= 4096 ? token : void 0;
}
/**
* The message-walk verdict, projected off an aggregate page.
*
* Extracted so the three non-`cherry_read` walkers ({@link
* CherryToolEngine.#readTerminalMessages}) report truncation in EXACTLY the
* shape `cherry_read` already does, from one place: a second, independently
* worded projection is how the terminal face and the read face drift apart
* again. `returned`/`lastReturnedId` describe how much of this page the caller
* actually took, because the stop point depends on it
* ({@link messageResumeToken}). Absent fields (rather than `false`/`undefined`
* keys) keep a complete walk's result shape unchanged for existing callers.
*/
function messageWalkVerdict(page, returned, lastReturnedId) {
	if (!page.truncated) return {};
	const resumeToken = messageResumeToken(page, returned, lastReturnedId);
	return {
		messagesTruncated: true,
		...page.truncationReason === void 0 ? {} : { messagesTruncationReason: page.truncationReason },
		...resumeToken === void 0 ? {} : { messagesResumeCursor: resumeToken }
	};
}
/**
* Whether a token REMAINDER is one this bridge could not have emitted (review
* P2-1).
*
* Checking the prefix is not enough: `'cursor: 20'` (a token copied with a stray
* space) and `'cursor:\n7'` carry a remainder no emission can produce. Passing
* one on is the exact failure the prefix check exists to prevent — the real
* desktop SILENTLY falls back to the newest page for a malformed cursor, so the
* caller would receive the newest window as "continued history" — and an
* `after:` remainder that can never match a message id turns into a misleading
* "the message is probably gone" naming a phantom id. Blank, leading/trailing
* whitespace and control characters are refused. INTERIOR characters are left
* alone on purpose: the remainder is the peer's opaque token and this bridge does
* not know its alphabet.
*/
function mangledRemainder(remainder) {
	return remainder === "" || remainder !== remainder.trim() || /[\u0000-\u001f\u007f]/.test(remainder);
}
/**
* Whether a request's rejection means the ANSWER's budget ran out (issue #21).
*
* Two classes, one meaning, from the two layers that wait:
*
*  - {@link RpcDeadlineExceededError} — the connection refused to wait longer
*    for a reconnect, or refused the replay, because the deadline had passed.
*    It is raised only in that case, so no extra test is needed.
*  - {@link RequestTimeoutError} — the rpc layer's per-request timeout, but ONLY
*    when that timeout was DERIVED from the deadline (`clampedByDeadline`). The
*    same class is raised by the ordinary 60 s default on a walk whose deadline
*    is farther away, and a peer that goes silent for a minute is not the
*    caller's budget running out: converting that one would report `'deadline'`
*    for a different failure, and the caller would stop looking for a peer that
*    stopped answering. The flag exists instead of a clock comparison because a
*    timer may fire a millisecond early — "the budget shortened my timeout" is a
*    fact, "the deadline has passed by now" is a race.
*
* Everything else is a verdict about something else (the peer, the link, the
* content) and keeps its own error.
*/
function deadlineExhaustion(error) {
	if (error instanceof RpcDeadlineExceededError) return true;
	return error instanceof RequestTimeoutError && error.clampedByDeadline;
}
/**
* The message id a projection uses, read from a raw `agent.messages.list` item.
*
* ONE reading, TWO users: `#projectMessage` prints it into the result and the
* anchor scan compares against it, so a divergence would make this bridge emit
* an `after:` token its own scan can never match (review P3-4). Coerced exactly
* as the projection always has (`String(value)`), and `''` when the item carries
* none — which can never equal a non-empty anchor, so such an item is simply
* never the anchor.
*/
function messageIdOf(raw) {
	const value = raw["messageId"];
	return value === void 0 || value === null ? "" : String(value);
}
/**
* Parse a caller's `messagesResumeCursor` into a {@link MessageResume}, or
* refuse it HERE (issue #26).
*
* The peer's cursor format is NEVER parsed or validated: the real desktop's is
* an opaque keyset token (`<createdAt-ms>:<messageId>`), the loopback peer's is
* a numeric offset, and a future desktop may change it. Every token this bridge
* EMITS is therefore self-describing — it carries one of OUR two prefixes — and
* every token it ACCEPTS must carry one of them too. That is the only property
* that can be checked without knowing the peer's format, and it is the property
* that matters: the real desktop SILENTLY falls back to the newest page for a
* malformed cursor, so a foreign string forwarded to it would come back as the
* newest page presented as "continued history". A refusal here costs no dial
* and no page, and it names both accepted forms.
*
* `undefined`/`null` means "from the newest message", which is the ordinary
* read. An empty remainder (`'cursor:'`, `'after:'`) is refused like any other
* foreign token: an empty anchor could never match a message.
*
* EXPORTED FOR ITS OWN TESTS — specifically for the round-trip property, which
* is the invariant this whole file is built around: every token the emitters
* NAME must be one this function ACCEPTS. Pinning that with a probe table is
* what turns "we mirrored every refusal" from a promise into a check
* (`tests/unit/resumeTokenEmit.test.ts`, issue #85).
*/
function parseMessageResume(value) {
	if (value === void 0 || value === null) return void 0;
	const refuse = () => {
		throw new Error(`cherry_read: messagesResumeCursor must be a token this tool emitted ("cursor:<peer position>" or "after:<messageId>"), got ${JSON.stringify(value)}; omit the argument to read from the newest message.`);
	};
	if (typeof value !== "string") refuse();
	const token = value;
	if (token.length > 4096) throw new Error(`cherry_read: messagesResumeCursor is ${token.length} characters long, over the ${MAX_RESUME_TOKEN_CHARS}-character ceiling for a resume token; omit the argument to read from the newest message.`);
	if (token.startsWith(RESUME_CURSOR_PREFIX)) {
		const cursor = token.slice(7);
		if (mangledRemainder(cursor)) refuse();
		if (looksLikeV1ListToken(cursor)) throw new Error("cherry_read: messagesResumeCursor is a v1 LIST `resumeCursor` (issued by an older plugin version, before list tokens were compact): it resumes a list walk, not a message history, and it can no longer be verified. Omit the argument to read from the newest message, or pass the token this tool returned.");
		return {
			kind: "cursor",
			cursor
		};
	}
	if (token.startsWith(RESUME_ANCHOR_PREFIX)) {
		const messageId = token.slice(6);
		if (mangledRemainder(messageId)) refuse();
		return {
			kind: "anchor",
			messageId
		};
	}
	if (token.startsWith(LIST_RESUME_PREFIX)) throw new Error("cherry_read: messagesResumeCursor is a LIST `resumeCursor` (`list:…`) — it resumes a list walk (cherry_agents / cherry_workspaces / cherry_sessions / cherry_interactions), not a message history. Omit the argument to read from the newest message, or pass the token this tool returned.");
	return refuse();
}
/**
* The LIST face's stop point (issue #65): a self-describing token that the SAME
* tool accepts back, bound to the query that produced it.
*
* The message face wraps the peer position in `cursor:` / `after:` and is done,
* because a message walk is scoped by its session. A list walk is scoped by
* (method, device, filters), and the peer position is opaque: a position from
* another query is a perfectly valid number that reads the WRONG slice with no
* error anywhere. So this token carries a fingerprint of the binding and a
* mismatched replay is refused HERE — before any RPC.
*
* Wire format (issue #70):
* `list:v2:<tool>:<device12>:<filters8>:<checksum8>:<peer position>` — the
* position verbatim and LAST. It replaced a base64 JSON blob (`{v,m,d,h,p}`)
* that was ~2.3x longer and had no integrity check: measured over 20,000 random
* single-character corruptions, 28.7% of the old tokens were ACCEPTED with a
* different position, because the position is the one field a structural check
* cannot validate. The compact form plus the checksum makes that class empty.
*
* The prefix is `list:` and NOT `cursor:` (issue #72): the message face already
* owns `cursor:` / `after:`, and while the two faces shared a prefix a list
* token was a legal `messagesResumeCursor` payload — it was forwarded to the
* desktop, which answers an unparseable position by serving its FIRST page, so
* "continue from here" silently re-read the newest page. Two faces, two
* prefixes: the refusal is a PREFIX check on either side, never an inspection
* of the peer's position (a position that merely starts with `list:` still
* travels verbatim inside its own `cursor:` token).
*/
const LIST_RESUME_PREFIX = "list:";
/**
* The token's format marker (issue #70). It is a FIELD, not part of the prefix,
* so a token from the PREVIOUS format is recognised and refused by name
* ({@link looksLikeV1ListToken}) instead of getting the generic shape error: a
* resume token outlives a plugin upgrade (the caller is holding it), and "start
* the walk over" is actionable where "not a token this tool emitted" invites
* one more attempt with the same string.
*
* A format NEWER than this one has no detector and falls through to the
* generic refusal, which is the honest verdict: this release cannot know that a
* future format is a resume token at all.
*/
const LIST_TOKEN_VERSION = "v2";
/**
* One character per list tool, replacing the full method name (19 characters of
* a 225-character token). Every method a list tool can issue MUST appear here:
* {@link encodeListResumeCursor} throws on an unknown one rather than emit a
* token the matching parser could never accept.
*/
const LIST_TOOL_CODES = {
	"agent.agents.list": "a",
	"agent.workspaces.list": "w",
	"agent.models.list": "m",
	"agent.sessions.list": "s",
	"agent.interactions.list": "i",
	"agent.tasks.list": "t",
	"agent.tasks.runs.list": "r"
};
/** The inverse of {@link LIST_TOOL_CODES}, for {@link parseListResumeCursor}. */
const LIST_CODE_METHODS = Object.fromEntries(Object.entries(LIST_TOOL_CODES).map(([method, code]) => [code, method]));
/**
* The fields after the version marker, BEFORE the peer position: tool code,
* device digest, filter fingerprint and checksum. The position is the rest of
* the token — it is peer-supplied and may contain the delimiter itself (the
* desktop's session cursor is `entity:<orderKey>:<uuid>`), so the split stops
* at a fixed count and never consumes it.
*/
const LIST_TOKEN_FIELDS = 4;
/** The `cursor` parameter every list tool shares (issues #65 and #70). */
const LIST_CURSOR_PARAMETER = {
	type: "string",
	description: `A \`resumeCursor\` a previous TRUNCATED answer of this tool returned: replay it with the SAME device and filters to continue from that stop point (\`limit\` then bounds this answer). A token from another tool, device or filter set is refused locally, and so is a token this account cannot have received intact (the token carries a checksum; ${MAX_RESUME_TOKEN_CHARS} characters is the ceiling).`
};
/** Canonical, key-sorted rendering of the caller's filters (undefined keys dropped). */
function listParamsFingerprint(params) {
	const entries = Object.keys(params).sort().filter((key) => params[key] !== void 0).map((key) => [key, params[key]]);
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 8);
}
/**
* The device half of the binding, as a digest rather than the id itself: a
* `deviceId` is a 36-character UUID, and the token only ever has to answer "was
* this issued for the device I just resolved?", never "which device was it?".
* 12 hex characters (48 bits) make an accidental collision between two paired
* desktops a non-event, where the old field was a third of the token.
*/
function listDeviceFingerprint(deviceId) {
	return createHash("sha256").update(deviceId).digest("hex").slice(0, 12);
}
/**
* The token's integrity check (issue #70). It covers the peer position, which
* is the ONE field no structural check can validate: a substitution there used
* to decode as a perfectly well-formed token and was forwarded, and the desktop
* silently falls back to its FIRST page for a position it cannot parse — so the
* caller's "continue from here" came back as the newest page presented as older
* history. 8 hex characters (32 bits) turn every single-character corruption
* into a local refusal; the token is not a security boundary, so a MAC would
* only make it longer.
*/
function listTokenChecksum(body, peerPosition) {
	return createHash("sha256").update(`${body}\u0000${peerPosition}`).digest("hex").slice(0, 8);
}
function encodeListResumeCursor(binding, peerPosition) {
	const code = LIST_TOOL_CODES[binding.method];
	if (code === void 0) throw new Error(`${binding.method}: no list resume token code`);
	const body = `${LIST_TOKEN_VERSION}:${code}:${listDeviceFingerprint(binding.deviceId)}:${listParamsFingerprint(binding.params)}`;
	return `${LIST_RESUME_PREFIX}${body}:${listTokenChecksum(body, peerPosition)}:${peerPosition}`;
}
/**
* Whether a `cursor:` remainder is a token from the base64-JSON era (issue #65,
* `v: 1`). Only used to explain a refusal: the payload is never replayed.
*/
function looksLikeV1ListToken(raw) {
	if (raw === "" || raw.includes(":")) return false;
	try {
		const decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
		return typeof decoded === "object" && decoded !== null && decoded["v"] === 1;
	} catch {
		return false;
	}
}
/**
* Decode a list token, refusing anything that is not one this tool emitted for
* THIS binding. The refusal names the dimension that differs (tool / device /
* filters) and never echoes the peer position, which is peer-supplied data.
*
* An `after:` token is refused by the prefix check: list walks have no anchor
* form (they never trim a page, so a peer position always exists for a stop the
* peer reported).
*/
function parseListResumeCursor(value, binding) {
	const refuse = (why) => {
		throw new Error(`cursor ${why}; omit \`cursor\` to read from the start, or replay the token with the same tool, device and filters.`);
	};
	if (typeof value !== "string") refuse("must be a `list:` token this tool emitted");
	const token = value;
	if (token.length > 4096) throw new Error(`cursor is ${token.length} characters long, over the ${MAX_RESUME_TOKEN_CHARS}-character ceiling for a resume token; omit \`cursor\` to read from the start.`);
	if (token.startsWith(RESUME_CURSOR_PREFIX)) {
		if (looksLikeV1ListToken(token.slice(7))) throw new Error("cursor was issued by an older plugin version (a v1 list token, from before list tokens were compact and checksummed), so it can no longer be verified; start this walk over with `cursor` omitted.");
		refuse("is a MESSAGE-face token (`cursor:<peer position>`, i.e. a `messagesResumeCursor`), which a list walk never issues — a list token starts with `list:`");
	}
	if (!token.startsWith(LIST_RESUME_PREFIX)) refuse("must be a `list:` token this tool emitted");
	const raw = token.slice(5);
	if (!raw.startsWith(`${LIST_TOKEN_VERSION}:`)) {
		if (looksLikeV1ListToken(raw)) throw new Error("cursor was issued by an older plugin version (a v1 token, from before list tokens were compact and checksummed), so it can no longer be verified; start this walk over with `cursor` omitted.");
		refuse("is not a token this tool emitted");
	}
	let rest = raw.slice(3);
	const fields = [];
	for (let index = 0; index < LIST_TOKEN_FIELDS; index += 1) {
		const separator = rest.indexOf(":");
		if (separator < 0) refuse("is not a token this tool emitted");
		fields.push(rest.slice(0, separator));
		rest = rest.slice(separator + 1);
	}
	const [code, device, filters, checksum] = fields;
	const peerPosition = rest;
	if (checksum !== listTokenChecksum(`${LIST_TOKEN_VERSION}:${code}:${device}:${filters}`, peerPosition)) refuse("is not a token this tool emitted (its checksum does not match, so it was altered in transit)");
	if (LIST_CODE_METHODS[code] !== binding.method) refuse("was issued for a different tool");
	if (device !== listDeviceFingerprint(binding.deviceId)) refuse("was issued for a different device");
	if (filters !== listParamsFingerprint(binding.params)) refuse("was issued for a different filter set");
	if (mangledRemainder(peerPosition)) refuse("is not a token this tool emitted");
	return peerPosition;
}
/**
* The assistant text a terminal aggregate reports: the awaited RUN's assistant
* message text parts, joined.
*
* `{ref}` parts are already resolved by {@link CherryToolEngine}'s
* `#projectMessage` (the externalized content walk), so this only has to
* concatenate what the read produced.
*
* The scope is what makes this correct on a REUSED session: the peer appends a
* fresh assistant message per run and `messages.list` serves the cumulative
* history, so summing every assistant message would re-deliver run N-1's reply
* as run N's output. `terminalMessageId` — the message the awaited execution's
* terminal named — is the exact cut, and it is matched BY ID, so the array's
* order is irrelevant to it.
*
* ## The fallback anchors the NEWEST assistant message
*
* The array is NEWEST-FIRST. The peer's `listSessionMessages` "walks
* newest-first; an absent cursor returns the most recent page, each
* `nextCursor` walks one page older", so `messages[0]` is the most recent
* message in the session — which is why the fallback starts at index 0 and
* takes the first assistant message it meets.
*
* It used to anchor the array's TAIL, on the assumption that the protocol
* appended per run in read order. It does not: the tail is the OLDEST assistant
* message in the whole history, and the field defect was a 2026-10 run whose
* fallback text came from a July message. Anchoring the newest end is the exact
* inverse mistake — the right one, because the run this answer is about is the
* most recent thing the session produced.
*
* ## An empty string is a real answer
*
* On the TIMEOUT path the run is still in flight and has usually committed
* nothing to the history face: its assistant message exists as a pending row
* whose `parts` are empty, while the streamed tokens ride the EVENT channel as
* `part.append`. So the newest assistant message is the run's own, and it can
* legitimately have no text — `''` then says exactly that, where an older
* message's text would say "this is your run's output" about a run that has
* produced none. The partial content is in the event stream, not here.
*
* ## The scope is bounded, and that is flagged
*
* The walk this reads was bounded by the caller
* (`TERMINAL_AGGREGATE_MESSAGES` / `AGGREGATE_BYTES`), so on a long
* session the text is assembled from the newest window only. When even that
* window was cut, the result carries the walk verdict
* ({@link CherryMessageWalkVerdict}) and `terminalMessageId` may fall outside
* it — both leave the text partial or stale, and neither may be presented as a
* complete answer.
*/
function aggregateAssistantText(messages, terminalMessageId) {
	const scoped = terminalMessageId === void 0 ? newestAssistantMessage(messages) : messages.filter((message) => message.messageId === terminalMessageId);
	const chunks = [];
	for (const message of scoped) {
		if (message.role !== "assistant") continue;
		for (const part of message.parts) {
			if (part.kind !== "text") continue;
			if (part.content === "") continue;
			chunks.push(part.content);
		}
	}
	return chunks.join("");
}
/**
* The session's NEWEST assistant message, as a one-element list (or empty).
*
* Index 0 is the newest: the peer serves the history newest-first (see
* {@link aggregateAssistantText}). Named for the direction it reads rather than
* for its position, because conflating the two is exactly the defect this
* replaced.
*/
function newestAssistantMessage(messages) {
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index];
		if (message !== void 0 && message.role === "assistant") return [message];
	}
	return [];
}
//#endregion
//#region src/subagentConfigStore.ts
/**
* Where the experiment's configuration lives: `<dataDir>/subagent.json` (#233).
*
* The settings page cannot write the profile's YAML, so a switch there would be
* a control nothing reads. This is the document it writes instead, deliberately
* the same shape as `scope.json`: 0600, atomic, one monotonic `revision`, and a
* read-modify-write save so two open pages cannot silently overwrite each other.
*
* ## Two sources, one winner
*
* The profile's `subagent` key still works — it is the SEED, used until the page
* writes a document. After that the FILE wins, because a save the operator just
* made must not be undone by a YAML value they edited last week. A seed has no
* `revision` (the profile cannot carry an `expectedRevision`), so {@link read}
* drops it rather than let it pose as a baseline.
*
* **A damaged file is not an absent one** (#258). Only ENOENT seeds: a file that
* exists and cannot be read or parsed is fail-CLOSED — an empty document, which
* resolves to `disabled` — because falling back to the seed would let a broken
* document re-enable an experiment the operator had turned off.
*
* ## The resolver stays the only validator
*
* `save` checks the LOCK and the body's shape, and nothing else. Every field
* verdict belongs to `resolveSubagentConfig`, which already answers with the
* codes the page renders — so a save that stores an unusable value is not a
* refused request, it is a document whose next read reports `failed` with its
* problems. One validator, one set of codes, no second dialect to keep in step.
*
* The consequence is stated rather than hidden: this store will happily write
* `{ enabled: 'true' }`, and the page then shows the `not-boolean` problem. That
* is the same answer the profile YAML gets, which is the point.
*/
/** A plain JSON object, which is the only thing a config document can be. */
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** The document's own `revision`, or `0` when it does not carry a usable one. */
function revisionOf(document) {
	if (!isRecord(document)) return 0;
	const revision = document["revision"];
	return typeof revision === "number" && Number.isInteger(revision) && revision >= 0 ? revision : 0;
}
/**
* Build the store for ONE apply.
*
* @param parts - the file, the profile's seed value, and a warning sink. Nothing
*   is read here: {@link SubagentConfigDocument.read} does the I/O, so building
*   a store cannot throw on a missing or unreadable data directory.
*/
function createSubagentConfigDocument(parts) {
	const log = parts.log ?? (() => {});
	const readFile = () => {
		let text;
		try {
			text = readFileSync(parts.file, "utf8");
		} catch (error) {
			const code = error instanceof Error && "code" in error ? String(error.code) : "";
			if (code === "ENOENT") return { kind: "absent" };
			log(`[cherry-remote] 读取子智能体配置失败（${code || "unknown"}）；按未启用处理`);
			return { kind: "damaged" };
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			log("[cherry-remote] 子智能体配置文件损坏（不是合法 JSON）；按未启用处理，保存会覆盖它");
			return { kind: "damaged" };
		}
		if (!isRecord(parsed)) {
			log("[cherry-remote] 子智能体配置文件损坏（不是对象）；按未启用处理，保存会覆盖它");
			return { kind: "damaged" };
		}
		return {
			kind: "ok",
			stored: {
				document: parsed,
				revision: revisionOf(parsed),
				source: "file"
			}
		};
	};
	const read = () => {
		const found = readFile();
		if (found.kind === "ok") return found.stored;
		if (found.kind === "absent") return {
			document: parts.seed,
			revision: 0,
			source: "config"
		};
		return {
			document: {},
			revision: 0,
			source: "file"
		};
	};
	return {
		read,
		save(body, expectedRevision) {
			if (!isRecord(body)) return {
				ok: false,
				status: 400,
				error: "invalid-request",
				message: "请求体必须是 JSON 对象"
			};
			if (typeof expectedRevision !== "number" || !Number.isFinite(expectedRevision)) return {
				ok: false,
				status: 400,
				error: "missing-expected-revision",
				message: "请求必须携带基准 expectedRevision（读-改-写）"
			};
			const current = read();
			if (expectedRevision !== current.revision) return {
				ok: false,
				status: 409,
				error: "subagent-revision-conflict",
				message: `配置已被他处修改（当前 revision=${current.revision}），请重新读取后再保存`
			};
			const { revision: _serverOwned, expectedRevision: _baseline, ...fields } = body;
			const revision = current.revision + 1;
			const document = {
				...fields,
				revision
			};
			writeFileAtomicSync(parts.file, `${JSON.stringify(document, null, 2)}\n`);
			return {
				ok: true,
				stored: {
					document,
					revision,
					source: "file"
				}
			};
		}
	};
}
//#endregion
//#region src/subagentTool.ts
/**
* The model-facing description.
*
* Four facts, each one a mistake the model would otherwise make (SUB-64), plus
* the refusal note SUB-54 requires. Kept as one constant so a test can assert
* the phrases and a reader can see all of them at once.
*/
const DESCRIPTION = "Delegate a self-contained task to a Cherry Studio agent: a separate agent that works in its own context on the operator's desktop, so the work does not consume this conversation's context.\n\nThe child does NOT see this conversation — include everything it needs in `prompt`. It does NOT accept follow-up messages: nothing you say after this call reaches it. This tool starts the run and returns at once; the runtime notifies you when the child finishes, and the notification carries the child's final answer.\n\nThe child may decline the task — Cherry agents have their own role boundaries — and a refusal is a normal completed run whose text IS the refusal. Read the answer before assuming the work was done.";
/**
* Read one required non-empty string argument.
*
* A local copy of `tools.ts`'s `requiredString` on purpose: sharing it would
* publish a three-line predicate from a module whose exports are a compatibility
* commitment (`src` ships in the tarball), which is a worse trade than the
* duplication.
*/
function requiredArgument(args, key) {
	const value = args[key];
	if (typeof value !== "string" || value === "") throw new Error(`cherry_subagent: "${key}" is required and must be a non-empty string`);
	return value;
}
/**
* Build the tool for one apply.
*
* @param parts - the configured provider name and the activation call.
* @returns a registry-ready definition; nothing is registered here.
*/
function createCherrySubagentTool(parts) {
	return {
		name: parts.toolName ?? "cherry_subagent",
		description: DESCRIPTION,
		parameters: {
			type: "object",
			properties: {
				description: {
					type: "string",
					description: "A short (3-5 word) description of the delegated task, for display."
				},
				prompt: {
					type: "string",
					description: "The complete, self-contained task for the child. It does not share this conversation's context, so include everything it needs."
				},
				cwd: {
					type: "string",
					description: "Initial child working directory. Relative paths use your current directory; omitted inherits it. It also selects the operator's route for this directory, so a delegation may land on a different desktop or workspace than the default. Later directory changes in either agent are independent."
				}
			},
			required: ["description", "prompt"],
			additionalProperties: false
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				required: ["kind", "subagentId"],
				properties: {
					kind: {
						type: "string",
						const: "activation"
					},
					subagentId: { type: "string" },
					device: { type: "string" }
				}
			},
			render: (_args, value) => {
				const { subagentId, device } = value;
				return [{
					type: "text",
					text: device === void 0 ? `started subagent ${String(subagentId)}` : `started subagent ${String(subagentId)} on device ${String(device)}`
				}];
			}
		},
		isConcurrencySafe: () => true,
		execute: async (args, exec) => {
			if (exec?.agent === void 0) throw new Error("cherry_subagent: this tool requires a calling agent (exec.agent was undefined)");
			const parent = exec.agent;
			const label = requiredArgument(args, "description");
			const text = requiredArgument(args, "prompt");
			const cwd = typeof args["cwd"] === "string" && args["cwd"] !== "" ? args["cwd"] : void 0;
			const device = cwd !== void 0 && isAbsolute(cwd) ? parts.resolveDevice(cwd) : void 0;
			return {
				kind: "activation",
				subagentId: (await parts.startActivation({
					provider: parts.providerName,
					label,
					...cwd === void 0 ? {} : { cwd },
					prompt: [{
						type: "text",
						text
					}],
					parent,
					signal: exec.signal,
					delivery: "parent"
				})).childId,
				...device === void 0 ? {} : { device }
			};
		}
	};
}
//#endregion
//#region src/subagentHost.ts
/**
* Narrows the untyped `ctx.get` answer.
*
* A service without `registerProvider` is not the seam we consume, and reading
* its methods would crash on a shape we only guessed at; anything else reads as
* "not here (yet)". The interface's one REQUIRED member is therefore the whole
* test.
*/
function asSubagentsService(value) {
	if (typeof value !== "object" || value === null) return void 0;
	return typeof value.registerProvider === "function" ? value : void 0;
}
/** The injection key. ONE key, so the subsystem cannot be held pending by another. */
const INJECT_KEYS$1 = ["subagents"];
/**
* Build the subsystem for ONE apply.
*
* @param parts - the resolved config and the run seam the provider is built on.
* @returns the mount handle; `status()` reflects the state at any moment.
*/
function createSubagentHost(parts) {
	const log = parts.log ?? (() => {});
	const resolution = parts.resolution;
	let status = resolution.kind === "disabled" ? {
		state: "pending",
		reason: { code: "disabled" }
	} : resolution.kind === "invalid" ? {
		state: "failed",
		reason: {
			code: "invalid",
			problems: resolution.problems
		}
	} : {
		state: "pending",
		reason: { code: "awaiting-injection" }
	};
	let release;
	return {
		mount(ctx) {
			if (resolution.kind === "disabled") return () => {};
			if (resolution.kind === "invalid") return () => {};
			/**
			* Register the model-facing tool against the service we just registered a
			* provider on.
			*
			* The refusal names its OWN cause: a seam that cannot start an
			* activation is a host-version mismatch, while a registry refusal is a
			* name collision the host reports itself.
			*
			* @returns the tool's disposer, or the reason there is none.
			*/
			const registerTool = (service) => {
				const registry = parts.registry;
				if (registry === void 0) return { problem: { code: "no-tools-service" } };
				const startActivation = service.startActivation;
				if (typeof startActivation !== "function") return { problem: { code: "no-start-activation" } };
				const definition = createCherrySubagentTool({
					toolName: resolution.config.toolName,
					providerName: resolution.config.providerName,
					resolveDevice: (cwd) => resolveTargetDevice(resolution.config.target, resolution.config.routes, cwd),
					startActivation: (spec) => startActivation.call(service, spec)
				});
				return { release: registry.register(definition) };
			};
			const register = (service) => {
				if (service === void 0) {
					status = {
						state: "unsupported",
						reason: { code: "unsupported" }
					};
					return;
				}
				let releaseProvider;
				try {
					releaseProvider = service.registerProvider(createCherryProvider({ run: parts.run }, { name: resolution.config.providerName }));
				} catch (error) {
					status = {
						state: "failed",
						reason: {
							code: "provider-refused",
							message: error instanceof Error ? error.message : String(error)
						}
					};
					log("[cherry-remote] 子智能体 provider 注册失败", error);
					return;
				}
				let releaseTool;
				let toolProblem;
				try {
					const added = registerTool(service);
					if ("problem" in added) toolProblem = added.problem;
					else releaseTool = added.release;
				} catch (error) {
					toolProblem = {
						code: "host-refused",
						message: error instanceof Error ? error.message : String(error)
					};
					log("[cherry-remote] cherry_subagent 工具注册失败", error);
				}
				release = () => {
					releaseTool?.();
					releaseProvider();
				};
				const providerName = resolution.config.providerName;
				const toolName = resolution.config.toolName;
				status = toolProblem === void 0 ? {
					state: "ready",
					reason: {
						code: "ready",
						providerName,
						toolName
					}
				} : {
					state: "ready",
					reason: {
						code: "ready-without-tool",
						providerName,
						toolName,
						problem: toolProblem
					}
				};
			};
			const present = asSubagentsService(ctx.get?.("subagents"));
			const teardown = () => {
				release?.();
				release = void 0;
			};
			if (typeof ctx.inject === "function") {
				if (present === void 0) status = {
					state: "unsupported",
					reason: { code: "unsupported" }
				};
				try {
					ctx.inject(INJECT_KEYS$1, (injected) => {
						register(injected.subagents);
						return () => {
							teardown();
							status = {
								state: "pending",
								reason: { code: "awaiting-injection" }
							};
						};
					});
					return teardown;
				} catch (error) {
					log("[cherry-remote] subagents 注入被宿主拒绝；改用 ctx.get 的静态结果", error);
				}
			}
			if (present === void 0) {
				status = {
					state: "unsupported",
					reason: { code: "unsupported" }
				};
				log("[cherry-remote] 子智能体子系统不可用", status.reason);
				return () => {};
			}
			if (release === void 0) register(present);
			return teardown;
		},
		status() {
			return status;
		}
	};
}
//#endregion
//#region src/toolScopeHost.ts
const EFFECT_LABEL = "cherry-remote.tool-scope()";
/** The neutral waiting wording: `pending` must never read as "the host refuses". */
const PENDING_REASON = "等待宿主注入 agents / workspaceRegistry";
/** `ready` for the 0.3.0 `include` seam. */
const READY_REASON = "宿主支持按 Agent 的工具可见性（0.3.0 的 tools.include）";
/** Reported after a released mount: neutral, never a stale `ready`. */
const RELEASED_REASON = "作用域挂载已释放";
/** The two dependency keys this subsystem gates on. They enter ONE `inject` call. */
const INJECT_KEYS = ["agents", "workspaceRegistry"];
function describeError(error) {
	return error instanceof Error ? error.message : String(error);
}
function createToolScopeHost(deps) {
	const { scope } = deps;
	const names = deps.names;
	const log = deps.log ?? ((message, error) => console.warn(message, error));
	let staticCapable = false;
	/** Increments per `mount()` and per call of its disposer: callbacks from an
	*  older mount (a late injection, a stale disposer) must be inert. */
	let mountGeneration = 0;
	/** The effect run currently holding the registration, if any. */
	let current;
	function probe(tools) {
		if (tools === void 0) return {
			capable: false,
			reason: UNSUPPORTED_REASON("tools")
		};
		if (typeof tools.include !== "function") return {
			capable: false,
			reason: UNSUPPORTED_REASON("tools.include（需要 dsh-tools ≥ 0.3.0-rc.1）")
		};
		return {
			capable: true,
			reason: READY_REASON
		};
	}
	function UNSUPPORTED_REASON(missing) {
		return `宿主缺 ${missing}，无法做到“注册即可隐藏” ⇒ scope 子系统不注册任何工具（fail-closed），这 ${names.length} 个受治理的名字装不上按 Agent 的可见性集合；实验性委托工具同样拿不到这个 registry，也不会注册`;
	}
	function projectAgent(raw) {
		if (typeof raw !== "object" || raw === null) return void 0;
		const value = raw;
		const id = value.id;
		if (typeof id !== "string" || id === "") return void 0;
		const cwdValue = value.session?.header?.cwd;
		const cwd = typeof cwdValue === "string" && cwdValue !== "" ? cwdValue : void 0;
		return {
			id,
			...cwd === void 0 ? {} : { cwd }
		};
	}
	function rawAgents(state) {
		const service = state.agents;
		const list = service?.list;
		if (typeof list !== "function") return [];
		let raw;
		try {
			raw = list.call(service);
		} catch (error) {
			log("[cherry-remote] agents.list() 抛出；本轮按“没有 live agent”处理", error);
			return [];
		}
		return Array.isArray(raw) ? raw : [];
	}
	function liveAgents(state) {
		return rawAgents(state).map((entry) => projectAgent(entry)).filter((agent) => agent !== void 0);
	}
	/**
	* The `agent-preset/selected` event names the SESSION, not the Agent: resolve
	* it through the registry's id lookup (0.4) or a `list()` scan (0.3.0).
	*/
	function resolveAgent(state, sessionId) {
		if (typeof sessionId !== "string" || sessionId === "") return void 0;
		const service = state.agents;
		const get = service?.get;
		if (typeof get === "function") try {
			const agent = get.call(service, sessionId);
			if (agent !== void 0) return agent;
		} catch {}
		const list = service?.list;
		if (typeof list !== "function") return void 0;
		try {
			const raw = list.call(service);
			if (!Array.isArray(raw)) return void 0;
			return raw.find((entry) => projectAgent(entry)?.id === sessionId);
		} catch {
			return;
		}
	}
	/**
	* The 0.3.0 write: hand every live agent to the registry through the ONE
	* predicate that decides its visibility.
	*/
	function applyAgents(state, visibleFor) {
		const agents = rawAgents(state);
		if (agents.length === 0) return;
		deps.applyToAgents(agents, visibleFor);
	}
	/**
	* The registry's per-agent set is rewritten at mount, on agent events and on
	* every recompute. The async judgement generation runs to resolve a `cwd` that
	* only realpath can match; the synchronous predicate reads
	* `judgement ?? resolveNow(agent)` and fails closed until that round lands.
	*/
	function setupScope(agentCtx, mountId) {
		if (!staticCapable || mountId !== mountGeneration) return () => {};
		if (current !== void 0 && !current.tornDown) return () => {};
		scope.setHost({
			state: "ready",
			capable: true,
			reason: READY_REASON
		});
		const state = {
			tornDown: false,
			agents: agentCtx.agents,
			registry: agentCtx.workspaceRegistry,
			releaseRegistrations: void 0,
			visibleFor: void 0,
			releaseEvents: void 0,
			teardown: () => {}
		};
		state.teardown = () => teardownEffect(state);
		const visibleFor = (raw) => {
			const agent = projectAgent(raw);
			if (agent === void 0) return false;
			try {
				return scope.visibleForAgent(agent);
			} catch (error) {
				log("[cherry-remote] 作用域判定抛错；该 Agent 按不可见处理", error);
				return false;
			}
		};
		let release;
		try {
			release = deps.registerTools();
		} catch (error) {
			state.tornDown = true;
			scope.setHost({
				state: "unsupported",
				capable: false,
				reason: `cherry_* 工具注册失败：${describeError(error)}`
			});
			log("[cherry-remote] cherry_* 工具注册失败；作用域子系统未启用", error);
			return state.teardown;
		}
		state.releaseRegistrations = release;
		state.visibleFor = visibleFor;
		applyAgents(state, visibleFor);
		const offs = [];
		const applyOne = (payload) => {
			if (payload !== void 0) deps.applyToAgents([payload], visibleFor);
		};
		offs.push(agentCtx.on?.("agent/created", (payload) => {
			if (typeof payload !== "object" || payload === null || !("agent" in payload)) return;
			applyOne(payload.agent);
		}) ?? (() => {}));
		offs.push(agentCtx.on?.("agent-preset/selected", (sessionId) => {
			const agent = resolveAgent(state, sessionId);
			if (agent !== void 0) applyOne(agent);
		}) ?? (() => {}));
		state.releaseEvents = () => {
			for (const off of offs.splice(0)) try {
				off();
			} catch {}
		};
		current = state;
		rebuildJudgements(state);
		return state.teardown;
	}
	/** One async judgement generation, never awaited by a step (#343). */
	function rebuildJudgements(state) {
		const registry = state.registry;
		if (registry === void 0) return;
		scope.rebuild(registry, liveAgents(state)).then((summary) => {
			if (summary.discarded) return;
			if (state.tornDown || current !== state) return;
			if (state.visibleFor !== void 0) applyAgents(state, state.visibleFor);
		}).catch((error) => {
			log("[cherry-remote] 作用域判定重建失败（保留上一代判定）", error);
		});
	}
	function recompute() {
		const state = current;
		if (state === void 0 || state.tornDown || !staticCapable) return;
		rebuildJudgements(state);
		if (state.visibleFor !== void 0) applyAgents(state, state.visibleFor);
	}
	function teardownEffect(state) {
		if (state.tornDown) return;
		state.tornDown = true;
		const releaseEvents = state.releaseEvents;
		state.releaseEvents = void 0;
		try {
			releaseEvents?.();
		} catch (error) {
			log("[cherry-remote] 释放 Agent 事件监听失败", error);
		}
		const releaseRegistrations = state.releaseRegistrations;
		state.releaseRegistrations = void 0;
		try {
			releaseRegistrations?.();
		} catch (error) {
			log("[cherry-remote] 释放 cherry_* 工具注册失败", error);
		}
		if (current === state) {
			current = void 0;
			scope.invalidateDerived();
			scope.setHost({
				state: "pending",
				capable: false,
				reason: RELEASED_REASON
			});
		}
	}
	return {
		mount(ctx) {
			const mountId = ++mountGeneration;
			current?.teardown();
			const probed = probe(ctx.tools);
			staticCapable = probed.capable;
			if (!staticCapable) {
				scope.setHost({
					state: "unsupported",
					capable: false,
					reason: probed.reason
				});
				log(`[cherry-remote] 作用域子系统未启用：${probed.reason}`);
			} else scope.setHost({
				state: "pending",
				capable: false,
				reason: PENDING_REASON
			});
			try {
				ctx.inject?.(INJECT_KEYS, (agentCtx) => {
					if (mountId !== mountGeneration) return;
					agentCtx.effect?.(() => {
						if (mountId !== mountGeneration) return () => {};
						return setupScope(agentCtx, mountId);
					}, EFFECT_LABEL);
				});
			} catch (error) {
				log("[cherry-remote] agents / workspaceRegistry 注入不可用；作用域子系统保持 pending", error);
				scope.setHost({
					state: "pending",
					capable: false,
					reason: PENDING_REASON
				});
			}
			return () => {
				if (mountId !== mountGeneration) return;
				mountGeneration += 1;
				current?.teardown();
			};
		},
		recompute,
		state() {
			return scope.host();
		}
	};
}
//#endregion
//#region src/toolRegistry.ts
/**
* The plugin's `AgentToolRegistry` equivalent: a name-keyed set of definitions
* with a per-agent visibility filter.
*/
var CherryToolRegistry = class {
	#tools = /* @__PURE__ */ new Map();
	#added = /* @__PURE__ */ new WeakMap();
	/**
	* Add one definition.
	*
	* @throws when the name is already registered here — two definitions under
	*   one name would make `get()` ambiguous, and the host resolves that with an
	*   error at the composition root instead.
	* @returns the disposer that removes exactly this registration.
	*/
	register(tool) {
		if (this.#tools.has(tool.name)) throw new Error(`tool "${tool.name}" is already registered`);
		this.#tools.set(tool.name, tool);
		return () => {
			if (this.#tools.get(tool.name) === tool) this.#tools.delete(tool.name);
		};
	}
	/**
	* Replace the set of names one agent sees.
	*
	* @param agent - the host's Agent object; identity-keyed, so two agents never
	*   share a set even when their ids collide in a test.
	* @param names - registered (or not-yet-registered) names to show; `[]` hides
	*   every tool for this agent.
	*/
	set(agent, names) {
		this.#added.set(agent, new Set(names));
	}
	/**
	* Resolve one entry as a scope sees it.
	*
	* @param scope - an agent; omitted selects the unscoped view.
	*/
	get(name, scope) {
		if (scope !== void 0 && this.#added.get(scope)?.has(name) !== true) return void 0;
		return this.#tools.get(name);
	}
	/**
	* List the entries a scope sees; the unscoped view lists every registration.
	*
	* @param scope - an agent; omitted selects the unscoped view.
	*/
	getAll(scope) {
		const all = [...this.#tools.values()];
		if (scope === void 0) return all;
		const names = this.#added.get(scope);
		return names === void 0 ? [] : all.filter((tool) => names.has(tool.name));
	}
};
//#endregion
//#region src/httpApi.ts
/**
* The plugin's same-origin HTTP face (spec §3.7): device management REST plus
* an SSE stream, mounted on the HOST web server's `/cherry-remote/api` prefix.
* There is no dedicated port, no bootstrap file and no credential channel — the
* settings page and this surface are same-origin by construction.
*
* Two disciplines run through every route:
*
*  - **The trust fence is per-route and unconditional** (ruling 1): the host
*    owns the listen address, but DNS rebinding and cross-site requests are
*    the plugin's problem, so `isTrustedWebRequest` guards each handler before
*    any work happens.
*  - **No route throws.** Every failure leaves as a structured JSON body, and
*    the pairing verdicts stay distinguishable (`invalid-payload` is the
*    client's 400; `unreachable`/`rejected`/`expired` are the peer's 502).
*    A QUARANTINED archive gets its own shape rather than the generic
*    `invalid-device` 400 — see {@link writeQuarantineRefusal}.
*
* Registration is lazy and headless-safe: `registerHttpApi` dynamically
* injects `webServer` alone and degrades to a warning when the deployment has
* no web half. `trustedHosts` is resolved by optional lookup across host
* generations — 0.2.0's `webRuntime` or 0.2.1's `webStartup` (issue #7).
*/
/** The plugin's route prefix: an absolute pathname with no trailing slash. */
const HTTP_API_PREFIX = "/cherry-remote/api";
/** SSE heartbeat cadence; keeps proxies from reaping an idle stream. */
const HEARTBEAT_MS = 3e4;
function header(headers, name) {
	const value = headers[name];
	if (Array.isArray(value)) return value[0];
	return value;
}
/**
* Whether a `URL.hostname`-shaped authority names the local machine.
*
* The input is the WHATWG host SERIALIZATION, which KEEPS the brackets on an
* IPv6 literal: `new URL('http://[::1]:23023').hostname` is `'[::1]'` in Node
* and in the browser alike, so the bracketed spellings below are the real ones.
* (Review E2-2 claimed the brackets are stripped and the `'[::1]'` literal was
* therefore dead; that is measurably false — the fence already admitted
* `[::1]:23023` before this change. Both spellings are accepted so a caller
* passing a raw `Host` header value gets the same verdict either way.)
*
* The gap that WAS real is the IPv4-MAPPED loopback family: a dual-stack
* listener reached over IPv6 is addressed as `::ffff:127.0.0.1`, and the
* WHATWG serializer rewrites that to the hex form `[::ffff:7f00:1]`. Those are
* loopback by any honest reading and now qualify. Only the mapped 127/8 range
* does — `[::ffff:8.8.8.8]` is NOT loopback, so this is not a blanket "any v6
* with a ffff: prefix" admission.
*/
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "::1" || hostname === "[::1]") return true;
	const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	if (bare === "::1") return true;
	if (bare.startsWith("::ffff:")) {
		const mapped = bare.slice(7);
		const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
		if (hex !== null) return Number.parseInt(hex[1], 16) >>> 8 === 127;
		return isLoopbackHostname(mapped);
	}
	const parts = bare.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/** Canonical authority of a `trustedHosts` entry or a `Host` header. */
function parseAuthority(authority) {
	if (typeof authority !== "string" || authority.length === 0) return void 0;
	try {
		const url = new URL(`http://${authority}`);
		return url.hostname === "" ? void 0 : {
			hostname: url.hostname,
			host: url.host,
			bare: url.port === ""
		};
	} catch {
		return;
	}
}
/**
* Whether the request authority is a deployment-declared trusted host.
*
* A port-less entry matches the hostname on any port (the shape the CLI derives
* for IP-literal LAN serving, where the bound port may be OS-assigned); an
* entry with an explicit port matches that exact authority.
*/
function isTrustedAuthority(hostUrl, trustedHosts) {
	for (const entry of trustedHosts) {
		const parsed = parseAuthority(entry);
		if (parsed === void 0) continue;
		if (parsed.bare ? parsed.hostname === hostUrl.hostname : parsed.host === hostUrl.host) return true;
	}
	return false;
}
/**
* The browser-trust fence, applied on EVERY route before any work.
*
* Two confused-deputy paths are closed: DNS rebinding (a name the attacker
* controls resolving to this server) and cross-site requests fired from a
* malicious page. `Host` is judged first and unconditionally — over plain HTTP
* a browser attaches neither `Origin` nor Fetch Metadata to reads, so an
* unmarked request may still be a rebound browser read, and Host is the one
* header rebinding cannot forge.
*
* The four branches, in order:
*  1. non-loopback / undeclared Host → reject;
*  2. `sec-fetch-site: cross-site` → reject;
*  3. attached `Origin` not same-origin with Host → reject;
*  4. **absent `Origin` → admit** — that is a non-browser client (curl, a
*     same-host script), not a browser doing a cross-site request.
*/
function isTrustedWebRequest(request, trustedHosts = []) {
	const host = header(request.headers, "host");
	if (host === void 0) return false;
	const hostUrl = parseAuthority(host);
	if (hostUrl === void 0) return false;
	if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
	if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
	const origin = header(request.headers, "origin");
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
function writeJson(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
		"content-length": Buffer.byteLength(body)
	});
	res.end(body);
}
/** Structured rejection: 403 for the fence, `{error}` for everything else. */
function writeError(res, status, error, message) {
	writeJson(res, status, message === void 0 ? { error } : {
		error,
		message
	});
}
/**
* The quarantine refusal, as the browser and the operator see it.
*
* A damaged `devices.json` is not the request's fault and it is not something
* the browser can fix: the archive is READ-ONLY until a human moves the bad
* file aside. So the answer is a 503 with the two paths an operator actually
* needs — the archive, and the `<file>.corrupt` copy the plugin preserved —
* plus the recovery step in words. That is the whole point of giving this its
* own shape rather than letting it land in the generic `invalid-device` 400,
* which reads as "you sent something wrong" and is the opposite of the truth.
*
* Returns true when the error was a quarantine (and a response was written).
*/
function writeQuarantineRefusal(res, route, error) {
	if (!(error instanceof QuarantinedArchiveError)) return false;
	try {
		route.deps.onArchiveQuarantined?.(error);
	} catch (reportError) {
		console.warn("[cherry-remote] reporting the quarantined archive failed", reportError);
	}
	writeJson(res, 503, {
		error: "archive-quarantined",
		file: error.file,
		corrupt: error.corruptPath ?? `${error.file}.corrupt`,
		recovery: QUARANTINE_RECOVERY,
		message: error.message
	});
	return true;
}
const MAX_BODY_BYTES = 1048576;
/** Reads and parses a JSON request body; throws a body-level error on refusal. */
async function readJsonBody(req) {
	const chunks = [];
	let length = 0;
	if (req[Symbol.asyncIterator] !== void 0) for await (const chunk of req) {
		length += chunk.length;
		if (length > MAX_BODY_BYTES) throw new Error("request body exceeds 1 MiB");
		chunks.push(Buffer.from(chunk));
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return {};
	const parsed = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("request body must be a JSON object");
	return parsed;
}
/** Splits the pathname under the API prefix; undefined = not this route's. */
function matchPath(req) {
	let url;
	try {
		url = new URL(req.url ?? "/", "http://localhost");
	} catch {
		return;
	}
	const pathname = url.pathname;
	if (pathname === "/cherry-remote/api") return {
		segments: [],
		query: url.searchParams
	};
	if (!pathname.startsWith(`/cherry-remote/api/`)) return void 0;
	return {
		segments: pathname.slice(19).split("/").filter((segment) => segment !== ""),
		query: url.searchParams
	};
}
function decodeSegment(segment) {
	try {
		return decodeURIComponent(segment);
	} catch {
		return;
	}
}
/** Field caps mirroring pairing's payload rules (spec §3.3 step 1). */
const HOST_MAX = 256;
const DISPLAY_NAME_MAX = 64;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** A validation refusal, mapped to 400 by the route. */
var PatchError = class extends Error {};
/**
* Normalizes one candidate host the same way pairing does: the archive stores
* bare hosts, and a bracketed IPv6 literal is unwrapped (a bracketed non-literal
* is refused rather than silently rewritten).
*/
function normalizeHost(raw) {
	if (raw.length === 0) throw new PatchError("hosts must not contain an empty entry");
	if (raw.length > HOST_MAX) throw new PatchError(`hosts entry exceeds ${HOST_MAX} characters`);
	if (!(raw.startsWith("[") && raw.endsWith("]"))) return raw;
	try {
		new URL(`http://${raw}/`);
	} catch {
		throw new PatchError(`hosts entry "${raw}" is not a valid IPv6 literal`);
	}
	return raw.slice(1, -1);
}
/**
* Validates a PATCH body. `hosts` is WHOLE-REPLACE by contract.
*
* The map semantics this face owes (the record's per-host maps are DERIVED,
* never patched directly — there is no `ports` field in this body):
*
*  - neither `hosts` nor `port` patched → the maps are unchanged;
*  - `hosts` replaced → a host that stays keeps ITS OWN scheme and port, a new
*    host gets `ws` and the record-level port;
*  - a CHANGED `port` (with or without `hosts`) → EVERY final host is
*    re-pointed to it. The face has one port field, so leaving per-host
*    entries would make the edit inert for every listed host that already had
*    one. Sending the CURRENT value is a no-op for the maps — the settings page
*    sends both fields on every save, and a mixed-port record must not be
*    flattened by a save that did not change the port.
*/
function parsePatch(body) {
	const patch = {};
	const displayName = body["displayName"];
	if (displayName !== void 0) {
		if (typeof displayName !== "string") throw new PatchError("displayName must be a string");
		if (displayName.length === 0) throw new PatchError("displayName must not be empty");
		if (displayName.length > DISPLAY_NAME_MAX) throw new PatchError(`displayName exceeds ${DISPLAY_NAME_MAX} characters`);
		if (LONE_SURROGATE_RE.test(displayName)) throw new PatchError("displayName is not valid unicode text");
		patch.displayName = displayName;
	}
	const enabled = body["enabled"];
	if (enabled !== void 0) {
		if (typeof enabled !== "boolean") throw new PatchError("enabled must be a boolean");
		patch.enabled = enabled;
	}
	const hosts = body["hosts"];
	if (hosts !== void 0) {
		if (!Array.isArray(hosts)) throw new PatchError("hosts must be an array");
		patch.hosts = hosts.map((entry) => {
			if (typeof entry !== "string") throw new PatchError("hosts entries must be strings");
			return normalizeHost(entry);
		});
		const seen = /* @__PURE__ */ new Set();
		for (const host of patch.hosts) {
			const key = host.toLowerCase();
			if (seen.has(key)) throw new PatchError("hosts must not contain duplicates");
			seen.add(key);
		}
	}
	const port = body["port"];
	if (port !== void 0) {
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw new PatchError("port must be an integer in 1..65535");
		patch.port = port;
	}
	return patch;
}
/**
* The same-origin event stream: device states plus pairing progress.
*
* Per the shared contract, a NEW subscriber is pushed one `device-state` frame
* per known device before anything else, so the client's first render already
* has initial state instead of waiting for a change. Disconnects remove the
* client and stop the heartbeat once the last one leaves (a leaked interval
* would keep the process alive; Review Focus #5 covers the dispose path too).
*/
var SseHub = class {
	deps;
	#clients = /* @__PURE__ */ new Set();
	#detachers = [];
	#timer;
	#disposed = false;
	constructor(deps) {
		this.deps = deps;
	}
	/**
	* Starts observing the assembly channels. Called once, after registration.
	*
	* Registering is not enough: the listener sets live on the ASSEMBLY, which
	* outlives any one hub, so each detacher is kept and run in {@link dispose}.
	* Without that, a re-apply (a new hub over the same assembly) accumulates one
	* stale pair per cycle, and every later event fans out to hubs that are
	* already closed.
	*/
	start() {
		const detachDevice = this.deps.onDeviceState((event) => this.publish("device-state", event));
		const detachPairing = this.deps.onPairingProgress((event) => this.publish("pairing-progress", event));
		if (typeof detachDevice === "function") this.#detachers.push(detachDevice);
		if (typeof detachPairing === "function") this.#detachers.push(detachPairing);
	}
	subscribe(req, res) {
		const snapshot = this.#snapshot();
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no"
		});
		const client = {
			req,
			res
		};
		this.#clients.add(client);
		const close = () => this.#remove(client);
		req.on?.("close", close);
		res.on?.("close", close);
		for (const device of snapshot) this.#write(client, "device-state", device);
		this.#ensureHeartbeat();
	}
	publish(event, payload) {
		for (const client of [...this.#clients]) this.#write(client, event, payload);
	}
	/** Live device projections, sourced from the record + its connection state. */
	#snapshot() {
		return this.deps.store.list().map((device) => {
			const relayProblem = relayProblemOf(device, this.deps.connect);
			return {
				deviceId: device.deviceId,
				state: projectState(device, this.deps.connect),
				...relayProblem === void 0 ? {} : { relayProblem }
			};
		});
	}
	#write(client, event, payload) {
		try {
			client.res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
		} catch {
			this.#remove(client);
		}
	}
	#ensureHeartbeat() {
		if (this.#timer !== void 0 || this.#clients.size === 0) return;
		this.#timer = setInterval(() => {
			for (const client of [...this.#clients]) try {
				client.res.write(`: ping ${Date.now()}\n\n`);
			} catch {
				this.#remove(client);
			}
		}, HEARTBEAT_MS);
		this.#timer.unref?.();
	}
	#remove(client) {
		if (!this.#clients.delete(client)) return;
		if (this.#clients.size === 0 && this.#timer !== void 0) {
			clearInterval(this.#timer);
			this.#timer = void 0;
		}
	}
	/** Ends every live stream, detaches the assembly listeners, stops the heartbeat. */
	dispose() {
		this.#disposed = true;
		for (const detach of this.#detachers.splice(0)) try {
			detach();
		} catch (error) {
			console.warn("[cherry-remote] sse listener detach failed", error);
		}
		if (this.#timer !== void 0) {
			clearInterval(this.#timer);
			this.#timer = void 0;
		}
		for (const client of [...this.#clients]) try {
			client.res.end();
		} catch {}
		this.#clients.clear();
	}
	get disposed() {
		return this.#disposed;
	}
};
/**
* The projected state of one device (ruling 7): a device the user disabled is
* `disabled` regardless of what its connection last reported, and a device
* whose connection has not been built yet is `offline` — the same honest
* "unknown" the connection starts from.
*/
function projectState(device, connect) {
	if (!device.enabled) return "disabled";
	try {
		return connect(device.deviceId).state;
	} catch {
		return "offline";
	}
}
/**
* The relay latch as the settings page sees it (#445). A missing connection, a
* disabled device or a pre-#445 stand-in all read as "not latched"; only a
* connection that actually carries the flag reports the problem.
*/
function relayProblemOf(device, connect) {
	if (!device.enabled) return void 0;
	try {
		return connect(device.deviceId).relayGrantRequired === true ? "grant-required" : void 0;
	} catch {
		return;
	}
}
/**
* Maps a pairing failure to the HTTP verdict; a local refusal is not a peer
* failure. `invalid-payload` and `relay-grant-required` ride on 400 — the first
* is this side's judgement of the PAYLOAD, the second is a judgement about the
* ENTRY (it wants a credential we can never present, so the caller must change
* the desktop's configuration). `relay-unreachable` is REACHABILITY, the same
* class as a plain `unreachable` (502): nothing about the payload or the entry
* is wrong, and a retry at a later moment can succeed.
*/
function pairingVerdict(error) {
	if (error instanceof PairingError) {
		if (error.kind === "invalid-payload" || error.kind === "relay-grant-required") return {
			status: 400,
			error: error.kind,
			message: error.message
		};
		return {
			status: 502,
			error: error.kind,
			message: error.message
		};
	}
	return {
		status: 502,
		error: "pairing-failed",
		message: error instanceof Error ? error.message : String(error)
	};
}
/**
* Resolves the deployment's `trustedHosts` across the host GENERATIONS this
* plugin runs on, in preference order:
*
*  1. `ctx.get('webRuntime').trustedHosts` — DSH 0.2.0's bind-dependent values
*     (the `webRuntime` service; removed again in 0.2.1, issue #7);
*  2. `ctx.get('webStartup')` — DSH 0.2.1. Its `trustedHosts` are the
*     `--trusted-host` CLI values, and its `host` is the explicit `--host`
*     bind. The `host` is appended as a BARE hostname entry, mirroring the
*     host's own `/api` fence, which admits its listener bind implicitly —
*     otherwise a LAN-bound deployment that never passed `--trusted-host`
*     would 403 its own origin. 0.2.0's list already carried the LAN bind
*     literal (see the module header), so this keeps the generations aligned;
*  3. `[]` — neither service: the fence stays loopback-only.
*
* **Why every step is `ctx.get` and NOT a property read on the injected ctx.**
* cordis hands the inject callback a strict reflection proxy
* (`ReflectService.handler.get`): reading a property that is not in the
* callback's `inject` list THROWS synchronously — `cannot get property
* "<name>" without inject` — and `?.` does not help, because the getter itself
* throws. That is exactly how issue #7 shipped broken and then regressed
* 0.2.0: the first cut read `wctx.webRuntime` from a `['webServer']` callback,
* so on a real host it threw, `mountRoutes` never ran and NOTHING was mounted.
* `ctx.get(name)` is the unGATED lookup: absent ⇒ `undefined`, never a throw.
* The callback may therefore only read the keys it injected
* ({@link registerHttpApi}); every other source is resolved here.
*
* `inject` is an AND gate over its list — the root cause of issue #7 — so no
* source here may become another injection key. Each step is optional and
* narrowed structurally ({@link asWebRuntime}), so an old host (no
* `webStartup`), a new host (no `webRuntime`) and a bare fake all resolve to a
* list rather than throwing.
*/
function resolveTrustedHosts(ctx) {
	const runtime = asWebRuntime(ctx.get?.("webRuntime"));
	if (runtime?.trustedHosts !== void 0) return runtime.trustedHosts;
	const startup = asWebRuntime(ctx.get?.("webStartup"));
	if (startup?.trustedHosts !== void 0) return startup.host === void 0 ? [...startup.trustedHosts] : [...startup.trustedHosts, asTrustedEntry(startup.host)];
	return [];
}
/**
* The listener bind as a `trustedHosts` ENTRY, i.e. an authority the fence can
* parse.
*
* `webStartup.host` is a BARE hostname (`--host fe80::1`), while every entry is
* an authority: {@link parseAuthority} prefixes `http://` and hands it to WHATWG
* URL. An IPv6 literal MUST be bracketed in an authority — `new URL('http://fe80::1')`
* throws — so a folded bare literal was silently unusable, and an IPv6 LAN bind
* kept only loopback (fail-closed: an availability gap, not a security hole;
* issue #9). Bracketing is the whole normalization: IPv4 addresses and DNS
* names already parse as-is, and a value that is already bracketed is left
* alone, so a hand-written `[fe80::2]` cannot become `[[fe80::2]]` and parse to
* nothing — re-creating the very gap this closes.
*
* A zone-scoped literal (`fe80::1%eth0`, or the `%25` spelling WHATWG URL uses
* for `%`) still parses to nothing: this runtime's URL rejects zone ids in an
* IPv6 literal outright, and a browser sends none at all, so it is left to the
* parser rather than guessed at. A value carrying a PORT (`example.com:8080`)
* is out of contract — `WebRuntimeLike.host` is a bare hostname — and is
* bracketed like any other colon-bearing value, which parses to nothing: the
* entry is dropped rather than trusted, which is the fail-closed direction for
* a shape the host promises not to produce.
*/
function asTrustedEntry(host) {
	if (host.startsWith("[") || !host.includes(":")) return host;
	return `[${host}]`;
}
/**
* Narrows an untyped `ctx.get` answer; anything without a list yields
* undefined. A 0.2.1 `webStartup` also carries the listener bind as `host`
* (string, only when `--host` was given explicitly): it is kept for the
* caller to fold in, and a non-string or empty value is simply dropped.
*/
function asWebRuntime(service) {
	if (typeof service !== "object" || service === null) return void 0;
	const { trustedHosts, host } = service;
	if (!Array.isArray(trustedHosts)) return void 0;
	if (!trustedHosts.every((entry) => typeof entry === "string")) return void 0;
	const bound = typeof host === "string" && host.length > 0 ? host : void 0;
	return bound === void 0 ? { trustedHosts } : {
		trustedHosts,
		host: bound
	};
}
/**
* Registers the plugin's same-origin HTTP face on the host's web server.
*
* The web service arrives by dynamic injection (the `dsh-mcp-connector`
* pattern): a headless deployment simply has no `webServer`, so the call warns
* and skips registration instead of failing the plugin — the tool face stays
* usable. The returned disposer unregisters the route seat (the host throws on
* a duplicate `(kind, path)`, so a second `apply` would otherwise fail).
*
* **Injection shape (issue #7).** The list is `['webServer']` ALONE. It used to
* be `['webServer', 'webRuntime']`, which cordis reads as an AND: the callback
* waited for BOTH services. DSH 0.2.1-rc.2 REMOVED `webRuntime` (`trustedHosts`
* moved to the `webStartup` service config), so the callback never ran — the
* route was never mounted and the three degradation warnings inside it never
* printed, leaving a silent, zero-log outage. `webRuntime` is therefore read
* through the optional {@link resolveTrustedHosts} chain instead of being
* demanded.
*
* The remaining silent failure is `webServer` itself never arriving (a truly
* headless host, or a future host that renames it). That is NOT distinguishable
* here from a healthy apply — the callback may legitimately fire later than the
* call returns — so no "callback did not run" probe is installed: a log that
* needs a timer would race the host, and console output is suppressed by the
* very failure modes it would report. The `webServer === undefined` warning
* inside the callback stays as the one honest signal available.
*
* **The callback reads ONLY injected keys.** cordis' injected ctx is a strict
* reflection proxy whose get trap throws `cannot get property "<name>" without
* inject` for anything outside the list, so `wctx` here is typed with
* `webServer` alone and every `trustedHosts` source goes through
* {@link resolveTrustedHosts} (which uses the unGATED `ctx.get`).
*
* The route handler is a SINGLE prefix registration that dispatches the five
* endpoints internally: one disposer, one fence site, no route-table churn.
*/
function registerHttpApi(ctx, deps) {
	if (typeof ctx.inject !== "function") {
		console.warn("[cherry-remote] webServer unavailable (no dynamic injection); http api not mounted");
		return () => {};
	}
	let disposeRoutes;
	try {
		ctx.inject(["webServer"], (wctx) => {
			const webServer = wctx.webServer;
			if (webServer === void 0) {
				console.warn("[cherry-remote] webServer unavailable; http api not mounted");
				return;
			}
			disposeRoutes = mountRoutes(webServer, resolveTrustedHosts(ctx), deps);
			console.info(`[cherry-remote] http api mounted at ${HTTP_API_PREFIX}`);
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[cherry-remote] http api not mounted (webServer unavailable): ${message}`);
	}
	return () => {
		disposeRoutes?.();
		disposeRoutes = void 0;
	};
}
/** Owns one route seat and its SSE hub; returns the teardown for both. */
function mountRoutes(webServer, trustedHosts, deps) {
	const hub = new SseHub(deps);
	const fence = (req) => isTrustedWebRequest(req, trustedHosts);
	const unregister = webServer.register({
		kind: "prefix",
		path: HTTP_API_PREFIX,
		handler: (req, res) => handleRequest(req, res, {
			deps,
			hub,
			fence
		})
	});
	hub.start();
	return () => {
		unregister?.();
		hub.dispose();
	};
}
/**
* The single dispatcher behind the prefix. It owns the full response lifecycle
* for every outcome, including the fence verdict and every error path — a
* handler that throws here would leave the browser waiting on a socket nobody
* will ever answer.
*/
async function handleRequest(req, res, route) {
	try {
		if (!route.fence(req)) {
			writeError(res, 403, "forbidden", "request is not from a trusted same-origin browser");
			return;
		}
		const match = matchPath(req);
		if (match === void 0) {
			writeError(res, 404, "not-found", "unknown route");
			return;
		}
		const method = (req.method ?? "GET").toUpperCase();
		const [first, second] = match.segments;
		if (match.segments.length === 0) {
			writeError(res, 404, "not-found", `unknown route (try ${HTTP_API_PREFIX}/devices)`);
			return;
		}
		if (first === "devices" && second === void 0) {
			if (method === "GET") return listDevices(res, route);
			writeError(res, 405, "method-not-allowed", "GET only");
			return;
		}
		if (first === "devices" && match.segments.length === 2 && second !== void 0) {
			const deviceId = decodeSegment(second);
			if (deviceId === void 0) {
				writeError(res, 400, "invalid-request", "device id is not valid URL encoding");
				return;
			}
			if (method === "DELETE") return await deleteDevice(res, route, deviceId);
			if (method === "PATCH") return patchDevice(req, res, route, deviceId);
			writeError(res, 405, "method-not-allowed", "DELETE or PATCH only");
			return;
		}
		if (first === "devices" && match.segments.length === 3 && second !== void 0) {
			const deviceId = decodeSegment(second);
			if (deviceId === void 0) {
				writeError(res, 400, "invalid-request", "device id is not valid URL encoding");
				return;
			}
			const action = match.segments[2];
			if (action !== "forget" && action !== "remember") {
				writeError(res, 404, "not-found", "unknown route");
				return;
			}
			if (method !== "POST") {
				writeError(res, 405, "method-not-allowed", "POST only");
				return;
			}
			return await changeEndpoints(req, res, route, deviceId, action);
		}
		if (first === "pair" && match.segments.length === 1) {
			if (method !== "POST") {
				writeError(res, 405, "method-not-allowed", "POST only");
				return;
			}
			return startPairing(req, res, route);
		}
		if (first === "events" && match.segments.length === 1) {
			if (method !== "GET") {
				writeError(res, 405, "method-not-allowed", "GET only");
				return;
			}
			return openEvents(req, res, route);
		}
		if (first === "diagnostics" && match.segments.length === 1) {
			if (method !== "GET") {
				writeError(res, 405, "method-not-allowed", "GET only");
				return;
			}
			return writeJson(res, 200, diagnosticsReport(route));
		}
		if (first === "scope" && match.segments.length === 1) {
			if (method === "GET") return scopeSnapshot(res, route);
			if (method === "PUT") return await saveScopeDocument(req, res, route);
			writeError(res, 405, "method-not-allowed", "GET/PUT only");
			return;
		}
		if (first === "subagent" && match.segments.length === 1) {
			if (method === "GET") return subagentSnapshot(res, route);
			if (method === "PUT") return await saveSubagentDocument(req, res, route);
			writeError(res, 405, "method-not-allowed", "GET/PUT only");
			return;
		}
		if (first === "subagent" && second === "targets" && match.segments.length === 2) {
			if (method === "GET") return await subagentTargets(match.query, res, route);
		}
		if (first === "subagent" && second === "models" && match.segments.length === 2) {
			if (method === "GET") return await subagentModels(match.query, res, route);
		}
		writeError(res, 404, "not-found", "unknown route");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[cherry-remote] http api request failed: ${message}`);
		try {
			writeError(res, 500, "internal-error", message);
		} catch {}
	}
}
function listDevices(res, route) {
	writeJson(res, 200, route.deps.store.list().map((device) => deviceSummary(route, device)));
}
/**
* One device as the browser sees it: the public archive projection, never a
* credential.
*
* ONE builder, because FOUR faces answer this shape — `GET /devices`, the
* `PATCH`, and the two endpoint actions of issue #204 — and a hand-written copy
* per face is how a field ends up on one and not the others.
*/
function deviceSummary(route, device) {
	const relayProblem = relayProblemOf(device, route.deps.connect);
	return {
		deviceId: device.deviceId,
		displayName: device.displayName,
		state: projectState(device, route.deps.connect),
		enabled: device.enabled,
		hosts: [...device.hosts],
		port: device.port,
		security: { ...device.security },
		ports: { ...device.ports },
		forgottenHosts: [...device.forgottenHosts ?? []],
		...device.relay === void 0 ? {} : { relay: {
			origin: device.relay.origin,
			targetId: device.relay.targetId
		} },
		...relayProblem === void 0 ? {} : { relayProblem }
	};
}
/**
* The `GET /diagnostics` body (spec §5).
*
* The aggregator in `src/diagnostics.ts` owns the redaction whitelist; this
* function only supplies it with the live pool surfaces, as a state projection
* (not the connection object) so nothing but a state string and four numbers
* can escape into the report — a caller cannot accidentally serialize a
* connection holding a live token.
*
* THE SEAM HANDED TO THE AGGREGATOR NEVER BUILDS A CONNECTION. The aggregator's
* `connect` is named for the pool's resolver, but here it resolves an EXISTING
* entry only (see {@link deviceProjection}): a GET must be a read, and a
* report that dials is both a surprise socket and a fabricated `limits`.
*
* The six contract differences ride along so an operator reads the fake-vs-real
* caveats in the same place they read the health of the deployment.
*/
function diagnosticsReport(route) {
	const deps = route.deps;
	const config = safely(() => deps.diagnosticsConfig?.(), void 0);
	return {
		...buildDiagnostics({
			store: deps.store,
			connect: (deviceId) => deviceProjection(deps, deviceId),
			stats: () => safely(() => deps.diagnosticsStats?.(), {}),
			sessions: () => safely(() => deps.diagnosticsSessions?.(), []),
			recentErrors: () => safely(() => deps.diagnosticsErrors?.(), []),
			scope: () => readScopeSegment(deps.scope)
		}),
		...config === void 0 ? {} : { config },
		contractDifferences: CONTRACT_DIFFERENCES.map((entry) => ({
			id: entry.id,
			title: entry.title
		}))
	};
}
/**
* `GET /cherry-remote/api/scope`: the whole scope state in ONE body.
*
* The workspace list is read from the registry by the PLUGIN and projected DOWN
* (id/title/path only) because the browser cannot reach the registry at all;
* `sessionIds` is judgement input, not page state, and stays behind.
*
* `staleWorkspaceIds` and `pathUnmatched` are two SEPARATE channels beside
* `host`, on purpose (§6.1): "an id the registry no longer has" and "this
* session's cwd belongs to no registered workspace" are different answers, and
* neither may be derived from the other. `degraded` is an ARRAY inside `host` —
* same source deduplicated (latest reason), different sources coexisting — and
* an empty array is the honest "no degradation".
*
* `host` and `pathUnmatched` come out of {@link readScopeSegment} — the very
* call the diagnostics report reads its `scope` segment through, so the two
* faces serve ONE read of ONE scope state and cannot drift apart (Task 9 ②).
*/
function scopeSnapshot(res, route) {
	const scope = route.deps.scope;
	const read = readScopeSegment(scope);
	writeJson(res, 200, {
		scope: scopeProjection(scope.doc()),
		workspaces: scope.workspaces().map((workspace) => ({
			id: workspace.id,
			title: workspace.title,
			path: workspace.path
		})),
		staleWorkspaceIds: [...scope.staleWorkspaceIds()],
		pathUnmatched: read.pathUnmatched,
		host: read.host
	});
}
/**
* The three fields the write side accepts back, as every response carries them.
*
* Projected field by field rather than spread: `version`/`updatedAt` are the
* persistence layer's business, and the settings page's read-modify-write cycle
* needs exactly the document it can PUT back beside a base `revision`.
*/
function scopeProjection(doc) {
	return {
		mode: doc.mode,
		workspaceIds: [...doc.workspaceIds],
		revision: doc.revision
	};
}
/**
* `PUT /cherry-remote/api/scope`: validate and commit, then recompute.
*
* The shape exists for the ONE await-free critical section at its end. `save()`
* validates the base revision, prunes, bumps the revision by exactly one, writes
* the file and swaps the in-memory authority — all synchronously — and
* `recomputeScope()` is called in the very next statement. An `await` anywhere
* between the two would let two concurrent saves both pass the revision check,
* after which the later write silently overwrites the earlier one.
*
* The recompute is NOT awaited and its summary is NOT published (R24): that
* summary describes the synchronous pass the call itself ran, while convergence
* — the recompute round it triggers plus the catch-up pass the coalescing gate
* owes it — rides behind the response. What the caller gets back is the
* authoritative new state: the normalized document (with the pruned ids gone)
* and the new revision its next write must base itself on.
*/
async function saveScopeDocument(req, res, route) {
	let body;
	try {
		body = await readJsonBody(req);
	} catch (error) {
		writeError(res, 400, "invalid-request", error instanceof Error ? error.message : String(error));
		return;
	}
	const result = route.deps.scope.save(body, body.expectedRevision);
	if (!result.ok) {
		writeError(res, result.status, result.error, result.message);
		return;
	}
	route.deps.recomputeScope();
	writeJson(res, 200, {
		scope: scopeProjection(result.doc),
		pruned: [...result.pruned]
	});
}
/**
* `GET /cherry-remote/api/subagent`: the stored document, the RUNNING verdict,
* and whether the two disagree (#233).
*
* THREE channels, deliberately not merged. `subagent` is what the page edits,
* `status` is what the assembly decided — so a saved-but-not-applied document is
* visible instead of looking applied — and `pendingRestart` is the one-bit answer
* to "must the operator restart". That last one is computed HERE because both
* sides are at hand; a page cannot compare them without a second copy of the
* resolver.
*/
function subagentSnapshot(res, route) {
	const deps = route.deps.subagent;
	if (deps === void 0) {
		writeError(res, 404, "not-found", "this assembly wires no subagent document");
		return;
	}
	writeJson(res, 200, subagentBody(deps, deps.document.read()));
}
/** The ONE body the GET and the PUT answer, so a save cannot leave the page's form and its status describing different documents. */
function subagentBody(deps, stored) {
	const running = deps.running();
	const document = stored.document;
	return {
		subagent: {
			...typeof document === "object" && document !== null && !Array.isArray(document) ? document : {},
			revision: stored.revision
		},
		source: stored.source,
		status: deps.status(),
		pendingRestart: running !== void 0 && !sameSubagentResolution(resolveSubagentConfig(document), running)
	};
}
/**
* `GET /cherry-remote/api/subagent/models?device=<selector>&agentId=<id>` (#426).
*
* EVERY ANSWER IS `200` for the same reason {@link subagentTargets} is: an
* offline device, an ambiguous selector or a desktop too old to choose a model
* are all "fill this in another way", never "the plugin is broken". An OLD
* desktop is the third kind — `{unsupported}` — because the page must keep
* showing the value the operator saved while saying it cannot be picked here.
*
* TWO 400s: no `device` (nothing to ask about) and no `agentId` (a model list
* belongs to an agent, and answering for none would answer about nothing).
*/
async function subagentModels(query, res, route) {
	const deps = route.deps.subagent;
	if (deps === void 0) {
		writeError(res, 404, "not-found", "this assembly wires no subagent document");
		return;
	}
	const device = query.get("device") ?? "";
	if (device === "") {
		writeError(res, 400, "invalid-request", "a `device` query parameter is required");
		return;
	}
	const agentId = query.get("agentId") ?? "";
	if (agentId === "") {
		writeError(res, 400, "invalid-request", "an `agentId` query parameter is required");
		return;
	}
	let outcome;
	try {
		outcome = await deps.models(device, agentId);
	} catch (error) {
		writeJson(res, 200, { problem: wireProblem(error) });
		return;
	}
	if ("kind" in outcome && outcome.kind === "models") {
		writeJson(res, 200, {
			models: outcome.models,
			...outcome.truncated === true ? { truncated: true } : {}
		});
		return;
	}
	if ("kind" in outcome && outcome.kind === "unsupported") {
		writeJson(res, 200, { unsupported: "model-selection-unsupported" });
		return;
	}
	writeJson(res, 200, { problem: deviceProblem(outcome) });
}
/**
* `PUT /cherry-remote/api/subagent`: read-modify-write, locked on the document's
* own revision.
*
* The answer is the GET's body, deliberately: the page replaces its state with
* it, so a save cannot leave the form describing one document and the status
* another.
*
* Note what this does NOT do — re-register the provider. The subsystem mounts
* once per apply (#231), so a save takes effect at the next one and
* `pendingRestart` says whether that is still owed. Hot-reloading an
* assembly-time registration would mean tearing a live provider down under
* running delegations, which is its own decision, not a side effect of a save.
*/
async function saveSubagentDocument(req, res, route) {
	const deps = route.deps.subagent;
	if (deps === void 0) {
		writeError(res, 404, "not-found", "this assembly wires no subagent document");
		return;
	}
	let body;
	try {
		body = await readJsonBody(req);
	} catch (error) {
		writeError(res, 400, "invalid-request", error instanceof Error ? error.message : String(error));
		return;
	}
	const result = deps.document.save(body, body["expectedRevision"]);
	if (!result.ok) {
		writeError(res, result.status, result.error, result.message);
		return;
	}
	writeJson(res, 200, subagentBody(deps, result.stored));
}
/**
* `GET /cherry-remote/api/subagent/targets?device=<selector>[&agentId=<id>]`
* (#260): the candidates the settings page's three dropdowns offer.
*
* EVERY ANSWER IS `200`. A device that is offline, unpaired, quarantined or
* merely unable to name itself is not a malformed request — it is a form that
* has to be filled in by hand this time, and a 4xx/5xx would turn "type the id"
* into "the plugin is broken". The ONE 400 is the request-shape refusal: a call
* with no `device` names nothing, and letting it through would resolve to a miss
* and report `not-found` about a selector nobody sent.
*
* The body is built FIELD BY FIELD from a whitelist, like `/diagnostics`: this
* route adds nothing to what the seam answered, so a field the seam never names
* cannot ride out, and a credential reaching the seam through a future change is
* still not served here.
*/
async function subagentTargets(query, res, route) {
	const deps = route.deps.subagent;
	if (deps === void 0) {
		writeError(res, 404, "not-found", "this assembly wires no subagent document");
		return;
	}
	const device = query.get("device") ?? "";
	if (device === "") {
		writeError(res, 400, "invalid-request", "a `device` query parameter is required");
		return;
	}
	const agentId = query.get("agentId") ?? "";
	let outcome;
	try {
		outcome = await deps.targets(device, agentId === "" ? void 0 : agentId);
	} catch (error) {
		writeJson(res, 200, { problem: wireProblem(error) });
		return;
	}
	if ("error" in outcome) {
		writeJson(res, 200, { problem: deviceProblem(outcome) });
		return;
	}
	writeJson(res, 200, listingBody(outcome));
}
/** The success body: exactly the four keys the page renders, nothing else. */
function listingBody(listing) {
	return {
		agents: listing.agents.map((agent) => ({
			agentId: agent.agentId,
			...agent.name === void 0 ? {} : { name: agent.name },
			...agent.emoji === void 0 ? {} : { emoji: agent.emoji }
		})),
		...listing.workspaces === void 0 ? {} : { workspaces: listing.workspaces.map((workspace) => ({
			workspaceId: workspace.workspaceId,
			...workspace.name === void 0 ? {} : { name: workspace.name }
		})) },
		...listing.systemWorkspace === void 0 ? {} : { systemWorkspace: listing.systemWorkspace },
		...listing.truncated === void 0 ? {} : { truncated: {
			lists: [...listing.truncated.lists],
			reason: listing.truncated.reason
		} }
	};
}
/**
* A device verdict as the page's `problem`.
*
* The four codes are the TOOL face's own discriminants, verbatim: the settings
* page and a model reading a tool result should not have to learn two
* vocabularies for "this device is not there". The message is ours (the page
* renders it); the peer's own text is never in here — see {@link wireProblem}.
*/
function deviceProblem(verdict) {
	switch (verdict.error) {
		case "not-found": return {
			code: "not-found",
			message: `no paired device matches "${verdict.device}"`,
			device: verdict.device,
			known: [...verdict.known]
		};
		case "ambiguous-device": return {
			code: "ambiguous-device",
			message: `the device selector matches ${verdict.candidates.length} paired device(s); use an exact device id`,
			device: verdict.device,
			candidates: [...verdict.candidates]
		};
		case "archive-quarantined": return {
			code: "archive-quarantined",
			message: verdict.guidance,
			archive: verdict.archive,
			...verdict.preservedAs === void 0 ? {} : { preservedAs: verdict.preservedAs }
		};
		case "device-unavailable": return {
			code: "device-unavailable",
			message: `device "${verdict.device}" is ${verdict.state}, not connected`,
			device: verdict.device,
			state: verdict.state
		};
	}
}
/**
* A thrown wire failure as the page's `problem`.
*
* FIVE arms, because the operator's next move differs — and because the first
* draft of this face had three and mislabelled two real classes (review finding,
* #260):
*
*  - `peer-refused` — the peer said no. `message` is its own text, untranslated:
*    this is the one place the peer's words reach the page.
*  - `peer-timeout` — the bound ran out; retrying is reasonable.
*  - `device-unavailable` — the device left `connected` while a page was in
*    flight. `Connection.#businessRequest` THROWS `DeviceUnavailableError` for
*    that (`src/connection.ts`), so this arm is the one place the ticket's
*    "catch it and map it" actually applies: `listTargets` answers the verdict
*    in band when the device is already down, but a link that drops BETWEEN the
*    resolution and a page arrives here as a throw.
*  - `transport` — the link died and the read was already replayed once
*    (`TransportLostError`); reconnecting is the move.
*  - `peer-protocol` — the peer answered something this plugin REFUSES: a page
*    whose `items` is not an array, a cursor that never advances, a walk that
*    keeps answering empty pages. Reported as `transport` in the first draft,
*    which told the operator to check their network about a broken peer. A
*    local wiring fault lands here too (the assembly's engine is missing), and
*    the message — never the code — is what distinguishes them.
*
* `message` is BOUNDED by `failureText`: it is peer-controlled text rendered in
* a browser.
*/
function wireProblem(error) {
	if (error instanceof JsonRpcRequestError) {
		const reason = failureReason(error);
		return {
			code: "peer-refused",
			message: failureText(error),
			...reason === void 0 ? {} : { reason }
		};
	}
	if (error instanceof RequestTimeoutError) return {
		code: "peer-timeout",
		message: failureText(error),
		timeoutMs: error.timeoutMs
	};
	if (error instanceof DeviceUnavailableError) return {
		code: "device-unavailable",
		message: `device "${error.device}" is ${error.state}, not connected`,
		device: error.device,
		state: error.state
	};
	if (error instanceof TransportLostError) return {
		code: "transport",
		message: failureText(error),
		device: error.device
	};
	return {
		code: "peer-protocol",
		message: failureText(error)
	};
}
/**
* One device's diagnostics projection: the live state plus, when a connection
* actually EXISTS, the limits the peer's hello negotiated.
*
* A DIAGNOSTICS ENDPOINT MUST NOT HAVE SIDE EFFECTS, and `connect` is a
* side-effecting seam: it RESOLVES *and* CREATES on miss, so probing it here
* would auto-dial every offline device in the archive — an operator asking for a
* health report would be the thing that opens sockets — and would then publish
* the freshly built connection's conservative client FALLBACKS as if the peer
* had negotiated them.
*
* So `limits` is read through `detach` (resolve-EXISTING-only) and only through
* it. Consequences, both intended:
*  - a device with no pooled connection reports its state from the store/enabled
*    projection and carries NO `limits` field at all (absent means "not
*    reported", which is the truth — nothing has been negotiated);
*  - `detach` is optional on the deps contract, so a rig that supplies only
*    `connect` gets the no-limits shape rather than a fabricated one. Falling
*    back to `connect` would reinstate the dial.
*/
function deviceProjection(deps, deviceId) {
	const record = deviceById(deps, deviceId);
	const existing = safely(() => deps.detach?.(deviceId));
	const state = existing === void 0 ? projectState(record, noDial) : safeState(existing, record);
	const limits = existing?.limits;
	return limits === void 0 ? { state } : {
		state,
		limits
	};
}
/** A resolver that never builds anything: the honest "no connection" report. */
function noDial(deviceId) {
	throw new Error(`diagnostics does not build a connection for ${deviceId}`);
}
/** One already-existing connection's state, or the record's projection. */
function safeState(connection, record) {
	if (!record.enabled) return "disabled";
	try {
		return connection.state;
	} catch {
		return "offline";
	}
}
/** Resolves one record for the state projection, or a disabled stand-in. */
function deviceById(deps, deviceId) {
	const found = deps.store.list().find((device) => device.deviceId === deviceId);
	if (found !== void 0) return found;
	return {
		schemaVersion: 4,
		deviceId,
		displayName: "",
		hosts: [],
		port: 0,
		security: {},
		ports: {},
		desktopIdentity: "",
		grants: [],
		enabled: false
	};
}
function safely(read, fallback) {
	try {
		return read() ?? fallback;
	} catch {
		return fallback;
	}
}
async function deleteDevice(res, route, deviceId) {
	if (!route.deps.store.list().some((device) => device.deviceId === deviceId)) {
		writeError(res, 404, "not-found", `no device ${deviceId}`);
		return;
	}
	try {
		await route.deps.evict?.(deviceId);
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} teardown failed before removal`, error);
	}
	try {
		route.deps.store.remove(deviceId);
	} catch (error) {
		if (writeQuarantineRefusal(res, route, error)) return;
		console.warn(`[cherry-remote] device ${deviceId} could not be removed`, error);
		writeError(res, 500, "internal-error", error instanceof Error ? error.message : String(error));
		return;
	}
	res.writeHead(204, { "cache-control": "no-store" });
	res.end();
}
async function patchDevice(req, res, route, deviceId) {
	const existing = route.deps.store.list().find((device) => device.deviceId === deviceId);
	if (existing === void 0) {
		writeError(res, 404, "not-found", `no device ${deviceId}`);
		return;
	}
	let patch;
	try {
		patch = parsePatch(await readJsonBody(req));
	} catch (error) {
		writeError(res, 400, "invalid-request", error instanceof Error ? error.message : String(error));
		return;
	}
	if (patch.hosts !== void 0 && patch.hosts.length === 0 && existing.relay === void 0) {
		writeError(res, 400, "invalid-request", "hosts must not be empty: this device has no relay, so it would have nothing to dial");
		return;
	}
	if (existing.hosts.length === 0 && existing.relay !== void 0 && existing.port === 0 && patch.hosts !== void 0 && patch.port === void 0) {
		writeError(res, 400, "invalid-request", "this device is reached only through the relay: a PATCH that adds `hosts` must also name `port`");
		return;
	}
	const previousEnabled = existing.enabled;
	const previousHosts = existing.hosts;
	const previousPort = existing.port;
	const previousSecurity = existing.security;
	const previousPorts = existing.ports;
	const nextPorts = patch.port !== void 0 && patch.port !== previousPort ? portsFor(patch.hosts ?? previousHosts, {}, patch.port) : patch.hosts === void 0 ? previousPorts : portsFor(patch.hosts, previousPorts, previousPort);
	const nextForgotten = patch.hosts === void 0 || existing.forgottenHosts === void 0 ? void 0 : existing.forgottenHosts.filter((host) => !patch.hosts.some((nextHost) => nextHost.toLowerCase() === host.toLowerCase()));
	const next = {
		...existing,
		...nextForgotten === void 0 ? {} : { forgottenHosts: nextForgotten },
		...patch.displayName === void 0 ? {} : { displayName: patch.displayName },
		...patch.enabled === void 0 ? {} : { enabled: patch.enabled },
		...patch.hosts === void 0 ? {} : {
			hosts: patch.hosts,
			security: securityFor(patch.hosts, previousSecurity)
		},
		...patch.port === void 0 ? {} : { port: patch.port },
		ports: nextPorts
	};
	try {
		route.deps.store.upsert(next);
	} catch (error) {
		if (writeQuarantineRefusal(res, route, error)) return;
		writeError(res, 400, "invalid-device", error instanceof Error ? error.message : String(error));
		return;
	}
	const addressChanged = patch.hosts !== void 0 && !sameHosts(patch.hosts, previousHosts) || patch.port !== void 0 && patch.port !== previousPort || !sameSecurity(next.security, previousSecurity);
	const enabledChanged = patch.enabled !== void 0 && patch.enabled !== previousEnabled;
	if (addressChanged) evict(route, deviceId);
	if (enabledChanged) hibernate(route, deviceId);
	if (enabledChanged && patch.enabled) try {
		track(route.deps.connect(deviceId).connect(), warnConnect(deviceId));
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} reconnect failed`, error);
	}
	const summary = deviceSummary(route, next);
	if (patch.enabled !== void 0 && patch.enabled !== previousEnabled) route.hub.publish("device-state", {
		deviceId,
		state: summary.state,
		...summary.relayProblem === void 0 ? {} : { relayProblem: summary.relayProblem }
	});
	writeJson(res, 200, summary);
}
function warnConnect(deviceId) {
	return (error) => {
		console.warn(`[cherry-remote] device ${deviceId} lifecycle change failed: ${failureText(error)}`);
	};
}
/** Order-sensitive host comparison: `hosts` is an ordered candidate list. */
function sameHosts(a, b) {
	return a.length === b.length && a.every((host, index) => host === b[index]);
}
/**
* `POST /devices/:id/forget` and `POST /devices/:id/remember` (issue #204): the
* settings page's door onto #185's endpoint maintenance, which until now only
* the `cherry_devices` tool could open.
*
* One action per request, and the action IS the request: there is no composite
* "patch the record AND forget a host" body whose ordering would have to be
* defined. Every judgement is the store's — the last-candidate refusal, the
* case-insensitive matching, the disjointness of `hosts`/`forgottenHosts` — so
* the two doors share ONE set of STORE rules; this route only maps the verdicts
* onto HTTP and answers the projection the PATCH answers. (The BODY PARSERS do
* differ on purpose — see `parseEndpointHosts`.)
*
* EVICTION on a change, exactly like the tool's own arm and a PATCH's address
* maintenance, and for a DIFFERENT reason on each action — which is why both
* are stated here rather than waved through as "parity":
*
*  - FORGET: a pooled connection CAPTURES its record at construction, so the
*    socket built before this write would keep dialing the host we just forgot.
*    (The mark itself is honoured by the store's learn merge, so a reconnect is
*    about the DIAL LIST, not about suppressing the address.)
*  - REMEMBER: learning happens only INSIDE a handshake, against a clone of the
*    stored record. Without the eviction a desktop that stays connected would
*    not re-handshake for as long as the link holds, so the restored address
*    would come back only after some later flap — the button would look inert.
*
* The cost is real and inherited from the tool's arm: an eviction disposes the
* subscription layer and closes a healthy socket, so a write can drop an
* in-flight command's link. One operator click now reaches that churn; that is
* the price of "the archive is the truth" for a live connection.
*/
async function changeEndpoints(req, res, route, deviceId, action) {
	const existing = route.deps.store.list().find((device) => device.deviceId === deviceId);
	if (existing === void 0) {
		writeError(res, 404, "not-found", `no device ${deviceId}`);
		return;
	}
	let hosts;
	try {
		hosts = parseEndpointHosts(await readJsonBody(req));
	} catch (error) {
		writeError(res, 400, "invalid-request", error instanceof Error ? error.message : String(error));
		return;
	}
	try {
		if (action === "forget") {
			const { removed, marked } = route.deps.store.forgetEndpoints(deviceId, hosts);
			if (removed.length > 0 || marked.length > 0) evict(route, deviceId);
		} else {
			const { restored } = route.deps.store.rememberEndpoints(deviceId, hosts);
			if (restored.length > 0) evict(route, deviceId);
		}
	} catch (error) {
		if (writeQuarantineRefusal(res, route, error)) return;
		if (error instanceof LastCandidateHostError) {
			writeError(res, 400, "last-address", error.message);
			return;
		}
		writeError(res, 400, "invalid-device", error instanceof Error ? error.message : String(error));
		return;
	}
	writeJson(res, 200, deviceSummary(route, route.deps.store.list().find((device) => device.deviceId === deviceId) ?? existing));
}
/**
* The body of an endpoint action: `{hosts: [...]}`, non-empty, every entry
* normalized the same way the PATCH normalizes an address.
*
* The normalization is not cosmetic: an IPv6 literal is stored bare but a
* browser copy-pastes it bracketed, and the store matches by host spelling —
* so `[::1]` would be treated as an address the record does not dial and merely
* marked, leaving the real `::1` in `hosts`. The PATCH's rule is reused for the
* spelling (same `normalizeHost`), and deliberately NOT for its duplicate
* refusal: a repeated host in an action body names one host twice, which the
* store's own sets collapse, while the PATCH's duplicates would build an
* ambiguous record (`hosts`, `security` and `ports` are keyed by host).
*/
function parseEndpointHosts(body) {
	const hosts = body["hosts"];
	if (!Array.isArray(hosts) || hosts.length === 0) throw new PatchError("hosts must be a non-empty array");
	return hosts.map((entry) => {
		if (typeof entry !== "string") throw new PatchError("hosts entries must be strings");
		return normalizeHost(entry);
	});
}
/**
* The scheme map for a WHOLE-REPLACE host list (issue #126): each named host
* keeps the scheme it was dialed with, a host the list just gained defaults to
* `ws`, and hosts the list dropped leave no entry behind. An edit is an
* address edit, not a scheme edit — re-typing the same host must not silently
* demote a TLS-proxied desktop to a plain dial.
*
* "The same host" is CASE-INSENSITIVE (issue #189), the same comparison the
* learn merge, the forget/remember actions and the mark clearing already use:
* `NAS.example` and `nas.example` are one address, so a PATCH that re-types
* the case keeps the remembered scheme instead of resetting it to `ws`.
* `sameHosts`/`sameSecurity` stay EXACT on purpose — they decide whether an
* address edit happened at all, and a new spelling IS a change to persist.
*/
function securityFor(hosts, previous) {
	const remembered = indexByHost(previous);
	return Object.fromEntries(hosts.map((host) => [host, exactOrRemembered(previous, remembered, host) ?? "ws"]));
}
/**
* A case-insensitive index over a per-host map (issue #189).
*
* FIRST spelling wins on a collision. A hand-edited archive CAN hold two
* spellings of one host (the store does not reject it, and this face does not
* touch `previous`), so callers look their exact spelling up FIRST and consult
* this index only as the fallback: a surviving spelling therefore keeps its
* OWN entry, and the collision rule only decides what a THIRD spelling
* inherits.
*/
function indexByHost(previous) {
	const index = /* @__PURE__ */ new Map();
	for (const [host, value] of Object.entries(previous)) {
		const key = host.toLowerCase();
		if (!index.has(key)) index.set(key, value);
	}
	return index;
}
/** The exact spelling's entry, else the case-insensitive one, else nothing. */
function exactOrRemembered(previous, remembered, host) {
	return Object.hasOwn(previous, host) ? previous[host] : remembered.get(host.toLowerCase());
}
/**
* The port map for a host list (issue #135): each named host keeps the port it
* was dialed with, a host the list just gained defaults to `fallback` (the
* record-level port), and hosts the list dropped leave no entry behind.
*
* `previous` is empty when the caller is re-pointing EVERY host (a CHANGED
* `port` patch): there is no remembered entry to keep, by design — one port
* field on this face must move the whole list. Same `Object.hasOwn`/
* case-insensitive rules as `securityFor` (issue #189): a re-typed spelling
* keeps its own port, and an inherited function is never a remembered port.
*/
function portsFor(hosts, previous, fallback) {
	const remembered = indexByHost(previous);
	return Object.fromEntries(hosts.map((host) => [host, exactOrRemembered(previous, remembered, host) ?? fallback]));
}
/** Order-insensitive comparison for two scheme maps. */
function sameSecurity(a, b) {
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => a[key] === b[key]);
}
/** Drops the pooled connection, closing any live socket first. */
function evict(route, deviceId) {
	try {
		route.deps.evict?.(deviceId);
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} eviction failed`, error);
	}
}
/**
* Puts one device to sleep: drop its pooled connection and close the live
* socket, resolving an EXISTING instance only.
*
* The `detach` seam (never `connect`) is what makes this safe — `connect`
* creates on miss, so a disable would otherwise leave a fresh connection
* holding `enabled:false` in the pool.
*/
function hibernate(route, deviceId) {
	evict(route, deviceId);
	try {
		track(route.deps.detach?.(deviceId)?.close(), warnConnect(deviceId));
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} disconnect failed`, error);
	}
}
/** Attaches a rejection handler to a lifecycle promise, when one was returned. */
function track(result, onRejected) {
	if (result !== null && typeof result?.then === "function") result.then(void 0, onRejected);
}
/**
* Starts a pairing run and returns IMMEDIATELY (ruling 2).
*
* The wire contract is 202 + `{claimId}`, with the 6-digit verification code
* and the terminal state delivered as `pairing-progress` frames — a browser
* fetch must not sit open for the whole 120s invitation window, and the card
* the user is comparing the code against is already rendered.
*
* The pairing session is scoped to THIS request's callbacks, so a second
* concurrent pairing (a second tab) cannot INVOKE the first run's callbacks.
* That alone is not enough for the browser side, though: the SSE stream is
* shared, so every frame this run publishes also carries `claimId` — the same
* handle the 202 returned — and the wizard filters by its own. Callback
* scoping keeps the runs apart on the server; the id keeps them apart on the
* client.
*/
async function startPairing(req, res, route) {
	let body;
	try {
		body = await readJsonBody(req);
	} catch (error) {
		writeError(res, 400, "invalid-request", error instanceof Error ? error.message : String(error));
		return;
	}
	const payload = body["payload"];
	if (typeof payload !== "string" || payload.length === 0) {
		writeError(res, 400, "invalid-request", "payload must be a non-empty string");
		return;
	}
	const name = body["name"];
	if (name !== void 0 && typeof name !== "string") {
		writeError(res, 400, "invalid-request", "name must be a string");
		return;
	}
	if (route.hub.disposed) {
		writeError(res, 503, "unavailable", "the plugin http api is shutting down");
		return;
	}
	const claimId = randomUUID();
	const publish = (stage, detail) => {
		route.hub.publish("pairing-progress", {
			stage,
			...detail === void 0 ? {} : { detail },
			claimId
		});
	};
	(async () => {
		try {
			await route.deps.pair({
				identity: route.deps.identity(),
				payload,
				store: route.deps.store,
				...name === void 0 ? {} : { name },
				onStatus: (stage) => publish(stage),
				onVerificationCode: (code) => publish("verification-code", code)
			});
			publish("approved");
		} catch (error) {
			if (error instanceof QuarantinedArchiveError) {
				console.warn(`[cherry-remote] pairing ${claimId} could not persist: the archive is quarantined`);
				try {
					route.deps.onArchiveQuarantined?.(error);
				} catch (reportError) {
					console.warn("[cherry-remote] reporting the quarantined archive failed", reportError);
				}
				publish("archive-quarantined", `${QUARANTINE_RECOVERY} (archive: ${error.file}; preserved as ${error.corruptPath ?? `${error.file}.corrupt`})`);
				return;
			}
			const verdict = pairingVerdict(error);
			console.warn(`[cherry-remote] pairing ${claimId} failed (${verdict.error}): ${verdict.message}`);
			publish(verdict.error, verdict.message);
		}
	})();
	writeJson(res, 202, { claimId });
}
function openEvents(req, res, route) {
	if (route.hub.disposed) {
		writeError(res, 503, "unavailable", "the plugin http api is shutting down");
		return;
	}
	route.hub.subscribe(req, res);
}
//#endregion
//#region src/index.ts
const name = "cherry-remote";
const inject = ["tools"];
/** Applies the documented fallbacks and validates the plugin config's keys. */
function resolveBridgeConfig(config = {}) {
	return {
		rateBudgetPerSecond: positive("rateBudgetPerSecond", config.rateBudgetPerSecond, 32),
		perSessionCacheBytes: positive("perSessionCacheBytes", config.perSessionCacheBytes, DEFAULT_PER_SESSION_CACHE_BYTES),
		wsTls: dialOptions(config.wsTls)
	};
}
/**
* A configured positive number, or the fallback when absent/unusable.
*
* An ABSENT key is the documented default and says nothing; a key that is
* PRESENT but unusable (`null`, `0`, `-1`, `NaN`, a string from a hand-edited
* config) is a deployment mistake that silently changes behaviour, so it is
* warned about by name rather than swallowed — the caller gets the fallback they
* would have got anyway, plus the reason it was not their value.
*
* `null` is warned about rather than treated as absent, and that is a
* correction, not pedantry: a YAML key written as `rateBudgetPerSecond:` parses
* to `null`, and the operator who wrote that line believes they configured
* something. Only `undefined` — the key genuinely not being there — is silent.
*/
function positive(key, value, fallback) {
	if (value === void 0) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		console.warn(`[cherry-remote] config "${key}" must be a positive number (got ${JSON.stringify(value)}); falling back to ${fallback}`);
		return fallback;
	}
	return value;
}
/** The keys {@link WsDialOptions} carries; anything else is a config mistake. */
const WS_TLS_KEYS = /* @__PURE__ */ new Set(["rejectUnauthorized", "ca"]);
/** The shape a non-object config value arrived as, for a value-free warning. */
function shapeOf(value) {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}
/**
* One `ca` entry: PEM CONTENT for a string, non-empty bytes for a Buffer.
*
* A string is the certificate TEXT itself, NEVER a file path: `tls.connect`
* would happily read whatever path it is handed, so accepting `'/etc/ssl/ca.pem'`
* would load bytes the operator never inspected. The header check is a SHAPE
* check only — whether the PEM parses beyond `-----BEGIN` is Node's business,
* and an unparseable body fails the handshake loudly, which is the honest
* verdict. Buffers keep the non-empty test with no header requirement: DER and
* programmatically built PEM bytes are legitimate `ca` values.
*/
function certificateEntry(value) {
	if (typeof value === "string") return value.trimStart().startsWith("-----BEGIN");
	if (Buffer.isBuffer(value)) return value.length > 0;
	return false;
}
/**
* A configured TLS trust bag, or `undefined` when absent/unusable.
*
* ABSENT is the documented default (Node's trust store) and says nothing —
* exactly like {@link positive}. A key that is PRESENT but unusable is a
* deployment mistake that silently changes which peers are reachable, so it is
* warned about by name rather than swallowed — but NEVER by value: a `ca` is
* PEM CONTENT, and a certificate must not reach a log.
*
* FAIL CLOSED, WHOLE OBJECT. One unknown or malformed entry discards the WHOLE
* bag rather than forwarding the parts that happen to look right. Trust must be
* applied AS WRITTEN: a partially applied bag would reach some peers and not
* others with nothing telling the operator which half took effect, and their
* `ca` intention would be silently replaced by Node's default store. The
* fallback is "no override" — the same state as absent.
*/
function dialOptions(value) {
	if (value === void 0) return void 0;
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		console.warn(`[cherry-remote] config "wsTls" must be a plain object of flat tls.connect options (got ${shapeOf(value)}); ignoring it`);
		return;
	}
	const record = value;
	const unknownKeys = Object.keys(record).filter((key) => !WS_TLS_KEYS.has(key));
	if (unknownKeys.length > 0) {
		console.warn(`[cherry-remote] config "wsTls" carries unsupported key(s) ${unknownKeys.join(", ")}; only flat rejectUnauthorized / ca are accepted — ignoring the whole object`);
		return;
	}
	const rejectUnauthorized = record["rejectUnauthorized"];
	if (rejectUnauthorized !== void 0 && typeof rejectUnauthorized !== "boolean") {
		console.warn("[cherry-remote] config \"wsTls.rejectUnauthorized\" must be a boolean; ignoring the whole object");
		return;
	}
	const ca = record["ca"];
	if (ca !== void 0) {
		if (!(Array.isArray(ca) ? ca.length > 0 && ca.every((entry) => certificateEntry(entry)) : certificateEntry(ca))) {
			console.warn("[cherry-remote] config \"wsTls.ca\" must be PEM CONTENT (the certificate text itself, not a file path) — a \"-----BEGIN\" string, a non-empty Buffer, or a non-empty array of those; ignoring the whole object");
			return;
		}
	}
	if (rejectUnauthorized === void 0 && ca === void 0) return void 0;
	return {
		...rejectUnauthorized === void 0 ? {} : { rejectUnauthorized },
		...ca === void 0 ? {} : { ca }
	};
}
/** The data directory convention every DSH plugin follows. */
function resolveDataDir(config = {}, env = process.env) {
	if (config.dataDir !== void 0 && config.dataDir !== "") return config.dataDir;
	const home = env["DSH_HOME"];
	if (home !== void 0 && home !== "") return join(home, "cherry-remote");
	return join(homedir(), ".dsh", "cherry-remote");
}
/** How many recent errors the diagnostics ring holds. */
const RECENT_ERROR_LIMIT = 20;
/**
* Records one error summary for the diagnostics endpoint.
*
* TWO bounds, both real:
*
*  - the ring keeps at most {@link RECENT_ERROR_LIMIT} entries, and
*  - the `message` is truncated to {@link ERROR_MESSAGE_MAX} characters here
*    too, so an over-long string never enters memory in the first place. The
*    HTTP boundary applies the same cap again (`sanitizeDiagnostics`), which is
*    the one that actually protects the endpoint — this one is cheap
*    defense in depth.
*
* PRODUCER DISCIPLINE (not enforced by types): pass pre-redacted static context
* — a device id, a state name, a protocol reason. NEVER a peer-echoed payload:
* `message` is the only free-text field that reaches the report, and the
* truncation bounds its LENGTH, not its sensitivity.
*/
function noteError(entry) {
	state.recentErrors.unshift({
		...entry,
		message: truncateErrorMessage(entry.message)
	});
	if (state.recentErrors.length > RECENT_ERROR_LIMIT) state.recentErrors.length = RECENT_ERROR_LIMIT;
}
const state = {
	store: new DeviceStore(join(tmpdirFallback(), "devices.json")),
	scope: new ToolScopeState({ file: join(tmpdirFallback(), "scope.json") }),
	recomputeScope: () => void 0,
	subagentConfig: createSubagentConfigDocument({
		file: join(tmpdirFallback(), "subagent.json"),
		seed: void 0
	}),
	identity: void 0,
	identityError: void 0,
	identityReady: Promise.resolve(),
	rateBudgetPerSecond: 32,
	perSessionCacheBytes: DEFAULT_PER_SESSION_CACHE_BYTES,
	wsTls: void 0,
	connections: /* @__PURE__ */ new Map(),
	subscriptions: /* @__PURE__ */ new Map(),
	deviceStateListeners: /* @__PURE__ */ new Set(),
	pairingProgressListeners: /* @__PURE__ */ new Set(),
	disposers: [],
	connectionsBuilt: 0,
	recentErrors: []
};
/** A placeholder archive path; `apply` always replaces it before any use. */
function tmpdirFallback() {
	return join(homedir(), ".dsh", "cherry-remote");
}
/** Fans one device's state transition out to every observer (SSE, later tools). */
function publishDeviceState(event) {
	for (const listener of [...state.deviceStateListeners]) try {
		listener(event);
	} catch (error) {
		console.warn(`[cherry-remote] device-state listener threw for ${event.deviceId}`, error);
	}
}
function publishPairingProgress(event) {
	for (const listener of [...state.pairingProgressListeners]) try {
		listener(event);
	} catch (error) {
		console.warn("[cherry-remote] pairing-progress listener threw", error);
	}
}
function requireIdentity() {
	if (state.identity === void 0) {
		if (state.identityError !== void 0) {
			const reason = state.identityError instanceof Error ? state.identityError.message : String(state.identityError);
			throw new Error(`cherry-remote: the device identity FAILED to load (${reason}); fix the plugin data directory (see the logs) and re-apply the plugin`);
		}
		throw new Error("cherry-remote: the device identity is still loading; retry in a moment");
	}
	return state.identity;
}
/**
* The per-device connection pool: one lazily created {@link DeviceConnection}
* per record, kept so a device's state survives repeated reads by either face.
*
* Three rules make the pool safe, and each one guards a real defect:
*
*  - **Never await `connect()` across a cycle.** `DeviceConnection.connect()`
*    rejects on the FIRST attempt while its backoff loop keeps retrying in the
*    background, and its `#cycle` is settled without cycle-identity guarding —
*    so holding a `connect()` promise across a close-then-reconnect window can
*    surface a spurious rejection belonging to the previous cycle. The
*    assembly's flows (upsert-then-connect, evict-then-connect) therefore never
*    do; the state channel is how progress is observed, not the promise.
*  - **A terminal state is final for that INSTANCE.** `identity-mismatch`,
*    revoked grants, an incompatible protocol version and `UNAUTHENTICATED` all
*    stop the retry loop. The only repair is eviction, so the next `connect()`
*    builds a fresh instance — a terminal connection is never resurrected.
*  - **Eviction is the only way a record edit is observed.** See
*    {@link evictConnection}.
*/
function connectionFor(deviceId) {
	const existing = state.connections.get(deviceId);
	if (existing !== void 0) return existing;
	const record = state.store.list().find((device) => device.deviceId === deviceId);
	if (record === void 0) throw new Error(`cherry-remote: no device ${deviceId}`);
	const connection = new DeviceConnection({
		identity: requireIdentity(),
		record,
		rateBudgetPerSecond: state.rateBudgetPerSecond,
		...state.wsTls === void 0 ? {} : { wsOptions: state.wsTls },
		onAdvertisedEndpoints: (endpoints) => {
			state.store.learnEndpoints(deviceId, endpoints, record.desktopIdentity);
		},
		onAdvertisedRelay: (relay) => {
			state.store.learnRelay(deviceId, relay, record.desktopIdentity);
		}
	});
	state.connectionsBuilt += 1;
	connection.onState((deviceState) => {
		console.info(`[cherry-remote] device ${deviceId} state -> ${deviceState}`);
		publishDeviceState({
			deviceId,
			state: deviceState,
			...connection.relayGrantRequired ? { relayProblem: "grant-required" } : {}
		});
		if (deviceState === "offline" || deviceState === "identity-mismatch") noteError({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			deviceId,
			reason: deviceState === "identity-mismatch" ? "IDENTITY_MISMATCH" : "CONNECTION_OFFLINE",
			message: `device transitioned to ${deviceState}`
		});
		if (deviceState === "connected") recoverSubscriptions(deviceId);
	});
	connection.rpc.onNotification((method, params) => {
		try {
			subsFor(deviceId).handleNotification(method, params);
		} catch (error) {
			console.warn(`[cherry-remote] notification "${method}" for ${deviceId} failed: ${failureText(error)}`);
		}
	});
	state.connections.set(deviceId, connection);
	connection.connect().catch(() => {});
	return connection;
}
/**
* Drops one pooled connection, closing it first so a stale socket cannot
* outlive its record. The next `connect()` builds a fresh instance from the
* current store record — the only way a `DeviceConnection` can observe an
* edited address, a re-enabled flag or a RE-PAIRED record, since it captures
* its `DeviceRecord` at construction and never re-reads it.
*
* The closure is AWAITED, so a caller that has a reason to care can order
* against it: `cherry_unpair` must not delete the archive entry while the
* socket it is holding is still up. Callers that do not care (a re-apply, the
* HTTP face's maintenance paths) simply ignore the returned promise.
*
* The device's subscription layer goes with it: it is bound to the socket's rpc
* facade and its peer-negotiated cap, so keeping it would leave the next
* connection's notifications routed into a stale LRU pool. BOTH entries are
* claimed in the synchronous prefix below, which is what makes that promise
* hold for fire-and-forget callers too.
*/
async function evictConnection(deviceId) {
	const connection = state.connections.get(deviceId);
	if (connection !== void 0) state.connections.delete(deviceId);
	const subscriptions = state.subscriptions.get(deviceId);
	if (subscriptions !== void 0) state.subscriptions.delete(deviceId);
	if (subscriptions !== void 0) try {
		await subscriptions.dispose();
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} subscription dispose failed`, error);
	}
	if (connection !== void 0) try {
		await connection.close();
	} catch (error) {
		console.warn(`[cherry-remote] device ${deviceId} close failed during eviction`, error);
	}
}
/**
* Evicts EVERY pooled device, as one awaited group.
*
* The key snapshot is taken synchronously and each eviction claims its own map
* entries in the same turn, so no entry can be missed and the maps are empty by
* the time the first `await` yields — there is deliberately no `clear()` here.
* That matters for both bulk callers:
*
*  - the re-apply path (a reload with a different data dir) drops the previous
*    archive's pool, and
*  - the `ctx.effect` teardown releases it on plugin disable/unload.
*
* Both used to fire-and-forget the evictions and then `clear()` the maps, which
* raced each eviction's subscription phase: `dispose()` never ran and parked
* `cherry_wait` waiters were left to hang out their full timeout.
*
* A failure on one device never blocks the rest — each eviction already isolates
* its own errors.
*/
async function evictAllConnections() {
	const deviceIds = [...state.connections.keys()];
	for (const deviceId of [...state.subscriptions.keys()]) if (!deviceIds.includes(deviceId)) deviceIds.push(deviceId);
	await Promise.all(deviceIds.map((deviceId) => evictConnection(deviceId)));
}
/**
* The subs factory (ruling 5): the device's subscription layer, created on
* first use.
*
* `subscriptionsLimit` comes from THAT connection's hello-effective limits —
* never a constant, because the peer's advertised cap is what the local LRU has
* to stay inside (local eviction must happen BEFORE the peer can answer
* RESOURCE_EXHAUSTED). Every caller reaches this only once its device is
* `connected` (the tools refuse a non-connected device, and notifications only
* arrive on a live link), which is exactly when the hello limits are real. The
* constructor's own fallback covers the one exception: a `connected` event
* whose recovery line finds no pool yet, where nothing can be subscribed anyway.
*/
function subsFor(deviceId) {
	const existing = state.subscriptions.get(deviceId);
	if (existing !== void 0) return existing;
	const connection = connectionFor(deviceId);
	const created = new SessionSubscriptions(connection.rpc, {
		subscriptionsLimit: connection.limits.subscriptions,
		perSessionCacheBytes: state.perSessionCacheBytes,
		unackedBytes: () => connection.limits.unackedBytes
	});
	state.subscriptions.set(deviceId, created);
	console.info(`[cherry-remote] subscription layer established for ${deviceId} (peer limit ${connection.limits.subscriptions})`);
	return created;
}
/**
* Bounds the link-recovery line's session-id list (issue #155).
*
* The number of ENTRIES is bounded only by the peer-advertised hello
* `subscriptions` — a number the peer chooses, not one this assembly can size —
* and a session id is the protocol's `opaqueId` (≤ 256 characters). The old
* `sessions.join(', ')` therefore emitted `entries × 258` characters into one
* info line: the protocol's own `remoteLimits.subscriptions` = 8 still allows
* ~2 KB, and a peer advertising more grows the line with no ceiling at all. The
* text is peer-controlled (the ids are echoed back from what the peer accepted
* as subscriptions), so it needs a LOCAL bound like every other such log.
*
* `RECOVERY_SESSIONS_MAX` = 320 is the joined ids' budget: eight normal
* 36-char UUIDs render as 8 × 36 + 7 × 2 = 302 characters, so the protocol's
* own subscription cap fits WHOLE — the bound bites only on a peer that
* advertises more room, or on a malformed over-long id.
* `RECOVERY_SESSION_ID_MAX` = 256 is that `opaqueId` cap, so a schema-valid id
* is never clipped; only a malformed one is. A list that stops early names the
* count (`(+K more)`) and rides ON TOP of the budget; entries are never dropped
* silently. The bound is on the LOG only — the loop still re-ensures every
* session.
*/
const RECOVERY_SESSIONS_MAX = 320;
const RECOVERY_SESSION_ID_MAX = 256;
/**
* The reconnect recovery line (ruling 8): every session this device had
* subscribed is re-ensured at its LAST cursor, so the peer replays only what
* this harness has not yet consumed.
*
* A failure is per-session and never aborts the rest: one session the peer
* refuses to replay must not cost the others their subscription. Nothing is
* escalated to the caller because there is no caller — the state transition
* that triggered this has already been published.
*/
async function recoverSubscriptions(deviceId) {
	const subscriptions = state.subscriptions.get(deviceId);
	if (subscriptions === void 0) return;
	const sessions = subscriptions.activeSessions();
	if (sessions.length > 0) console.info(`[cherry-remote] recovering ${sessions.length} subscription(s) for ${deviceId}: ${boundedJoin(sessions, {
		max: RECOVERY_SESSIONS_MAX,
		itemMax: RECOVERY_SESSION_ID_MAX
	})}`);
	for (const sessionId of sessions) try {
		const result = subscriptions.read(sessionId);
		const cursor = "events" in result ? result.nextCursor : void 0;
		await subscriptions.ensure(sessionId, cursor);
		console.info(`[cherry-remote] subscription recovered for ${deviceId} session ${sessionId}` + (cursor === void 0 ? "" : ` at seq ${cursor.seq}`));
	} catch (error) {
		console.warn(`[cherry-remote] re-subscribing session ${sessionId} of ${deviceId} failed: ${failureText(error)}`);
	}
}
/** One dep object, shared by both faces, so there is exactly ONE pool. */
/** Looks up an OPTIONAL host service without making it an injection gate. */
function hostService(ctx, name) {
	return ctx.get?.call(ctx, name);
}
function assemblyDeps(ctx) {
	return {
		store: state.store,
		scope: state.scope,
		recomputeScope: () => state.recomputeScope(),
		/**
		* The experiment's two faces (#233) — the document the settings page edits
		* and the verdict the assembly reached from it.
		*
		* Every member is LAZY: this deps object is built before the subsystem is
		* mounted, so a captured `state.subagents` would be the one from before the
		* mount. `status()`'s fallback is what the host itself answers before its
		* mount (`pending` + `awaiting-injection`), not an invented state — and a
		* served request cannot observe that window, since `apply` finishes before
		* the web server can dispatch.
		*/
		subagent: {
			document: {
				read: () => state.subagentConfig.read(),
				save: (body, expectedRevision) => state.subagentConfig.save(body, expectedRevision)
			},
			status: () => state.subagents?.status() ?? {
				state: "pending",
				reason: { code: "awaiting-injection" }
			},
			running: () => state.subagentResolution,
			/**
			* The candidate seam behind `GET /subagent/targets` (#260).
			*
			* Resolved through the state on every CALL, not captured: `assemblyDeps()`
			* runs before `apply` builds the engine, and a re-apply must move this face
			* onto the new engine (whose pool, caches and store are the new ones).
			*
			* The engine is always built by `apply` before any request can be
			* dispatched, so the throw below is a wiring fault rather than a state a
			* served request can observe — and it is a THROW rather than an empty
			* candidate list on purpose: an empty list is a claim ("this device has no
			* agents"), which is the one answer that would make an operator save a
			* broken configuration believing the dropdown had been read.
			*/
			targets: (device, agentId) => {
				const engine = state.engine;
				if (engine === void 0) throw new Error("cherry-remote: the candidate seam is not wired yet");
				return engine.listTargets(device, agentId);
			},
			/**
			* The picker seam behind `GET /subagent/models` (#426). Lazily resolved for
			* the same reason {@link targets} is, and a throw here is the same wiring
			* fault rather than a state a served request can reach.
			*/
			models: (device, agentId) => {
				const engine = state.engine;
				if (engine === void 0) throw new Error("cherry-remote: the candidate seam is not wired yet");
				return engine.listModels(device, agentId);
			}
		},
		/**
		* The host filesystem / working directory, used ONLY by `cherry_send`'s
		* attachment upload (issue #306). Resolved lazily: this object is built
		* before every host service has mounted, and a test rig that never uploads
		* never touches either service.
		*/
		fs: () => hostService(ctx, "fs"),
		workingDirectory: () => hostService(ctx, "workingDirectory"),
		/**
		* The pairing seam, shared by `cherry_pair` and `POST /pair`.
		*
		* The HTTP face's `pair` signature is `PairWithPayloadOptions` — it names
		* `identity` and `store` because that is what `pairWithPayload` takes — but
		* THIS closure deliberately ignores both request fields and supplies the
		* assembly's own state instead. That is the whole point of the seam: the
		* local Ed25519 key and the device archive belong to the assembly, not to
		* whoever invoked pairing, so a caller cannot pair with a different key or
		* land the record in a different store. The fields are accepted (the type
		* is the shared one) and overridden here, in one visible place, rather
		* than being silently passed through.
		*/
		pair: async (request) => {
			const record = await pairWithPayload({
				identity: requireIdentity(),
				payload: request.payload,
				store: state.store,
				...request.name === void 0 ? {} : { name: request.name },
				...state.wsTls === void 0 ? {} : { wsOptions: state.wsTls },
				onVerificationCode: request.onVerificationCode,
				onStatus: (stage) => publishPairingProgress({ stage })
			});
			await evictConnection(record.deviceId);
			return record;
		},
		identity: requireIdentity,
		connect: connectionFor,
		detach: (deviceId) => state.connections.get(deviceId),
		evict: evictConnection,
		subs: subsFor,
		/**
		* The per-device state channel the tool engine's session caches are
		* invalidated from (v0.1.3 UltraReview P3-2). It joins the SAME
		* `connection.onState` fan-out that `onDeviceState` below feeds the SSE hub
		* with and that subscription recovery rides — no second channel, no
		* polling. Two different questions, hence two deps: `onDeviceState` is the
		* assembly-wide feed for observers, this one is a per-device subscription
		* the engine's caches need. A device with no pooled connection has no
		* states to report yet; the engine joins when it first resolves one.
		*/
		watchDeviceState: (deviceId, cb) => state.connections.get(deviceId)?.onState(cb),
		attachments: () => ctx.get?.("attachments"),
		llm: () => ctx.get?.("llm"),
		onDeviceState: (cb) => {
			state.deviceStateListeners.add(cb);
			return () => {
				state.deviceStateListeners.delete(cb);
			};
		},
		onPairingProgress: (cb) => {
			state.pairingProgressListeners.add(cb);
			return () => {
				state.pairingProgressListeners.delete(cb);
			};
		},
		diagnosticsStats: () => ({
			connections: state.connections.size,
			sockets: [...state.connections.values()].filter((connection) => connection.state === "connected").length,
			connectionsBuilt: state.connectionsBuilt,
			subscriptions: [...state.subscriptions.values()].reduce((total, layer) => total + layer.activeSessions().length, 0)
		}),
		diagnosticsSessions: () => [...state.subscriptions.entries()].flatMap(([deviceId, layer]) => layer.activeSessions().map((sessionId) => {
			const cursor = layer.cursorOf(sessionId);
			const delivery = layer.deliveryOf(sessionId);
			return {
				deviceId,
				sessionId,
				subscriptions: 1,
				...cursor === void 0 ? {} : { cursor },
				...delivery === void 0 ? {} : delivery
			};
		})),
		diagnosticsErrors: () => [...state.recentErrors],
		diagnosticsConfig: () => ({
			rateBudgetPerSecond: state.rateBudgetPerSecond,
			perSessionCacheBytes: state.perSessionCacheBytes
		}),
		onArchiveQuarantined: (error) => {
			noteError({
				at: (/* @__PURE__ */ new Date()).toISOString(),
				reason: "ARCHIVE_QUARANTINED",
				message: `device archive ${error.file} is unreadable; it was preserved as ${error.corruptPath ?? `${error.file}.corrupt`} and the archive is READ-ONLY until that file is moved aside`
			});
		}
	};
}
function apply(ctx, config = {}) {
	const dataDir = resolveDataDir(config);
	const bridgeConfig = resolveBridgeConfig(config);
	state.rateBudgetPerSecond = bridgeConfig.rateBudgetPerSecond;
	state.perSessionCacheBytes = bridgeConfig.perSessionCacheBytes;
	state.wsTls = bridgeConfig.wsTls;
	state.store = new DeviceStore(join(dataDir, "devices.json"));
	state.recentErrors.length = 0;
	state.connectionsBuilt = 0;
	for (const dispose of state.disposers.splice(0)) try {
		dispose();
	} catch (error) {
		console.warn("[cherry-remote] releasing the previous assembly failed", error);
	}
	evictAllConnections();
	const scope = new ToolScopeState({ file: join(dataDir, "scope.json") });
	scope.load();
	state.scope = scope;
	state.recomputeScope = () => host.recompute();
	state.subagentConfig = createSubagentConfigDocument({
		file: join(dataDir, "subagent.json"),
		seed: config.subagent,
		log: (message) => console.warn(message)
	});
	const deps = assemblyDeps(ctx);
	state.disposers.push(registerHttpApi(ctx, deps));
	ctx.effect?.(() => () => {
		for (const dispose of state.disposers.splice(0)) try {
			dispose();
		} catch (error) {
			console.warn("[cherry-remote] releasing the assembly failed", error);
		}
		state.deviceStateListeners.clear();
		state.pairingProgressListeners.clear();
		return evictAllConnections();
	});
	const engine = new CherryToolEngine(deps);
	state.engine = engine;
	const registry = new CherryToolRegistry();
	const include = ctx.tools?.include;
	if (include !== void 0) {
		const releaseInclude = include.call(ctx.tools, registry);
		ctx.effect?.(() => releaseInclude);
	}
	const subagentResolution = resolveSubagentConfig(state.subagentConfig.read().document);
	state.subagentResolution = subagentResolution;
	const governedNames = cherryScopeToolNames(subagentResolution.kind === "ready" ? subagentResolution.config.toolName : CHERRY_SUBAGENT_TOOL_DEFAULT);
	const host = createToolScopeHost({
		scope,
		names: governedNames,
		registerTools: () => {
			return registerCherryToolsWithEngine(ctx, deps, {}, engine, registry).dispose;
		},
		applyToAgents: (agents, visibleFor) => {
			for (const agent of agents) {
				if (typeof agent !== "object" || agent === null) continue;
				registry.set(agent, visibleFor(agent) ? governedNames : []);
			}
		}
	});
	state.disposers.push(host.mount(ctx));
	const subagents = createSubagentHost({
		resolution: subagentResolution,
		registry: include === void 0 ? void 0 : registry,
		run: (input) => {
			if (subagentResolution.kind !== "ready") throw new Error("cherry subagent: the subsystem is not configured");
			const resolved = subagentResolution.config;
			return engine.runSubagentDelegation({
				target: resolved.target,
				routes: resolved.routes,
				cwd: input.cwd,
				label: input.label,
				text: input.text,
				timeoutMs: resolved.timeoutMs,
				maxInteractionAbandons: resolved.maxInteractionAbandons,
				signal: input.signal,
				...resolved.defaultModel === void 0 ? {} : { defaultModel: resolved.defaultModel }
			});
		}
	});
	state.subagents = subagents;
	state.disposers.push(subagents.mount(ctx));
	state.identityReady = loadOrCreateIdentity(dataDir).then((identity) => {
		state.identity = identity.key;
		state.identityError = void 0;
	}, (error) => {
		state.identityError = error;
		console.error("[cherry-remote] failed to load the device identity", error);
		noteError({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			reason: "IDENTITY_LOAD_FAILED",
			message: error instanceof Error ? error.message : String(error)
		});
	});
}
/**
* Settles when the CURRENT apply's identity bootstrap has finished, whatever the
* outcome — a failure is reported through `state.identityError` and through the
* diagnostics entry `apply` already records, never as a rejection here.
*
* Prefer this to watching for `identity.key` on disk. The file is written by
* `persistIdentity` BEFORE `state.identity` is assigned, so a watcher can wake
* on the file and still be told "the device identity is still loading; retry in
* a moment" by the next tool call — the race that made `toolsManage` ③k flake
* (#269). This promise settles after the assignment.
*/
function whenIdentityReady() {
	return state.identityReady;
}
//#endregion
export { DEFAULT_CONTENT_READ_BUDGET_PER_SECOND, DEFAULT_PER_SESSION_CACHE_BYTES, DEFAULT_RATE_BUDGET_PER_SECOND, apply, inject, name, noteError, resolveBridgeConfig, resolveDataDir, whenIdentityReady };
