import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// `node:fs` is mocked so the fsync requirement is observable at all. Spying on
// the module's *default export* does not work: the ESM named bindings that
// `src/deviceStore.ts` imports keep pointing at the original functions even
// after `vi.spyOn(fsDefault, 'fsyncSync')`. Every mocked member delegates to the
// real implementation before recording, so the store still does real file I/O
// and the remaining tests exercise real temp files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    default: actual,
    fsyncSync: vi.fn((fd: number) => actual.fsyncSync(fd)),
    closeSync: vi.fn((fd: number) => actual.closeSync(fd)),
    openSync: vi.fn((...args: Parameters<typeof actual.openSync>) => actual.openSync(...args)),
    renameSync: vi.fn((...args: Parameters<typeof actual.renameSync>) => actual.renameSync(...args)),
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) =>
      actual.readFileSync(...args),
    ),
  }
})

import * as fs from 'node:fs'
import {
  CURRENT_SCHEMA_VERSION,
  DeviceStore,
  LastCandidateHostError,
  MAX_CANDIDATE_HOSTS,
  mergeAdvertisedEndpoints,
  type DeviceRecord,
} from '../../src/deviceStore.js'

const SCHEMA_VERSION = 4
const DEVICES_FILENAME = 'devices.json'

const tempDirs: string[] = []

beforeEach(() => {
  // The store legitimately logs on every unreadable archive — including the
  // first-run ENOENT that most tests trigger just by pointing at a fresh
  // directory. Silence both channels globally so the suite output stays
  // pristine; the tests that ASSERT on a log re-spy inside themselves.
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true })
})

async function makeStoreFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-device-store-'))
  tempDirs.push(dir)
  return join(dir, DEVICES_FILENAME)
}

function makeRecord(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    deviceId: 'dev-alpha',
    displayName: 'Alpha Workstation',
    hosts: ['10.0.0.5', '10.0.0.6'],
    port: 8765,
    security: { '10.0.0.5': 'ws', '10.0.0.6': 'ws' },
    ports: { '10.0.0.5': 8765, '10.0.0.6': 8765 },
    desktopIdentity: 'desktop-identity-alpha',
    grants: ['agent'],
    accessToken: 'token-alpha',
    tokenExpiresAt: 1_800_000_000_000,
    enabled: true,
    ...overrides,
  }
}

function permissions(mode: number): number {
  return mode & 0o777
}

/** Writes an archive fixture whose per-entry shape the test controls. */
async function writeArchive(
  file: string,
  entries: unknown[],
  schemaVersion: number = SCHEMA_VERSION,
): Promise<void> {
  await writeFile(file, JSON.stringify({ schemaVersion, devices: entries }), 'utf8')
}

async function readArchive(file: string): Promise<{ schemaVersion: number; devices: DeviceRecord[] }> {
  return JSON.parse(await readFile(file, 'utf8')) as {
    schemaVersion: number
    devices: DeviceRecord[]
  }
}

/** Raw text check, so a broken fs mock cannot hide whether the write landed. */
async function storeContains(file: string, record: DeviceRecord): Promise<boolean> {
  return (await readFile(file, 'utf8')).includes(`"${record.deviceId}"`)
}

describe('DeviceStore persistence', () => {
  it('persists upsert/remove round-trips in a 0600 JSON file (①)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)

    expect(store.list()).toEqual([])
    await expect(readFile(file, 'utf8')).rejects.toThrow()

    const alpha = makeRecord()
    const beta = makeRecord({
      deviceId: 'dev-beta',
      displayName: 'Beta Laptop',
      hosts: ['10.0.0.9'],
      port: 9000,
      security: { '10.0.0.9': 'ws' },
      ports: { '10.0.0.9': 9000 },
      desktopIdentity: 'desktop-identity-beta',
      accessToken: undefined,
      tokenExpiresAt: undefined,
      enabled: false,
    })

    store.upsert(alpha)
    store.upsert(beta)

    expect(store.list()).toEqual([alpha, beta])
    const { mode } = await stat(file)
    expect(permissions(mode)).toBe(0o600)
    expect((await readArchive(file)).devices).toEqual([alpha, beta])

    store.remove('dev-alpha')

    expect(store.list()).toEqual([beta])
    expect(await readArchive(file)).toEqual({ schemaVersion: SCHEMA_VERSION, devices: [beta] })

    // Reloading from disk (a fresh store) yields the same records.
    expect(new DeviceStore(file).list()).toEqual([beta])

    store.remove('dev-beta')
    expect(store.list()).toEqual([])
    expect(new DeviceStore(file).list()).toEqual([])
  })

  it('re-tightens permissions to 0600 when persisting over a looser pre-existing file', async () => {
    const file = await makeStoreFile()
    await writeFile(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, devices: [] }), {
      mode: 0o644,
    })
    await chmod(file, 0o644)
    expect(permissions((await stat(file)).mode)).toBe(0o644)

    new DeviceStore(file).upsert(makeRecord())

    expect(permissions((await stat(file)).mode)).toBe(0o600)
  })

  it('fsyncs the file before acknowledging a write (S1)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())

    // The archived descriptor was flushed...
    expect(fs.fsyncSync).toHaveBeenCalled()
    const fsyncedFds = new Set(
      (fs.fsyncSync as unknown as MockInstance).mock.calls.map(([fd]) => fd as number),
    )
    expect(fsyncedFds.size).toBeGreaterThan(0)

    // ...while it was still open, i.e. after the bytes were written and before
    // the close, and the archive really did land on disk.
    const closedFds = (fs.closeSync as unknown as MockInstance).mock.calls.map(
      ([fd]) => fd as number,
    )
    expect(closedFds.some((fd) => fsyncedFds.has(fd))).toBe(true)
    expect(await storeContains(file, makeRecord())).toBe(true)
  })

  it('flushes an older archive it migrates, but not one it merely reads (S1/④)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeV1Record()], 1)

    vi.mocked(fs.fsyncSync).mockClear()
    new DeviceStore(file).list()
    expect(fs.fsyncSync).toHaveBeenCalled()

    // A current-version archive is read without any write, hence no flush.
    vi.mocked(fs.fsyncSync).mockClear()
    new DeviceStore(file).list()
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })
})

describe('DeviceStore.resolve', () => {
  it('matches deviceId exactly first, then a unique display-name prefix, else candidates (②)', async () => {
    const store = new DeviceStore(await makeStoreFile())

    store.upsert(
      makeRecord({ deviceId: 'dev-alpha', displayName: 'Alpha Workstation' }),
    )
    store.upsert(makeRecord({ deviceId: 'dev-alp', displayName: 'Alpine Box' }))
    store.upsert(
      makeRecord({ deviceId: 'dev-gamma', displayName: 'Gamma Rig', enabled: false }),
    )

    // Exact deviceId wins, even when it is also a prefix of other names.
    expect(store.resolve('dev-alpha')).toEqual(
      expect.objectContaining({ deviceId: 'dev-alpha' }),
    )
    expect(store.resolve('dev-gamma')).toEqual(
      expect.objectContaining({ deviceId: 'dev-gamma', enabled: false }),
    )

    // Unique display-name prefix is effective.
    expect(store.resolve('Gamma')).toEqual(
      expect.objectContaining({ deviceId: 'dev-gamma' }),
    )
    // Nothing matches → a MISS, not ambiguity with no candidates (issue #13).
    expect(store.resolve('Beta')).toEqual({ notFound: true })

    // An id prefix that exactly names a device is that device, even though it
    // is also a display-name prefix of another one.
    expect(store.resolve('dev-alp')).toEqual(
      expect.objectContaining({ deviceId: 'dev-alp' }),
    )

    // Ambiguous prefix returns the candidate display names, in store order.
    store.upsert(makeRecord({ deviceId: 'dev-alp2', displayName: 'Alpaca Box' }))
    expect(store.resolve('Alp')).toEqual({
      ambiguous: ['Alpha Workstation', 'Alpine Box', 'Alpaca Box'],
    })

    // Exact display-name match is itself unique.
    expect(store.resolve('Alpine Box')).toEqual(
      expect.objectContaining({ deviceId: 'dev-alp' }),
    )
  })

  it('resolves an abbreviated deviceId (issue #13 field report)', async () => {
    const store = new DeviceStore(await makeStoreFile())
    // A realistic id: the first 8 characters are what a caller abbreviates to.
    store.upsert(makeRecord({ deviceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', displayName: 'Desk Alpha' }))

    expect(store.resolve('a1b2c3d4')).toEqual(
      expect.objectContaining({ deviceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' }),
    )
    // The exact id still wins outright.
    expect(store.resolve('a1b2c3d4-e5f6-7890-abcd-ef1234567890')).toEqual(
      expect.objectContaining({ deviceId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' }),
    )
  })

  it('unions deviceId and display-name prefixes, deduplicated by deviceId', async () => {
    const store = new DeviceStore(await makeStoreFile())
    // The SAME device matches on both faces; it must be one candidate, not two.
    store.upsert(makeRecord({ deviceId: 'dev-alpha', displayName: 'dev-alpha workstation' }))
    expect(store.resolve('dev-al')).toEqual(
      expect.objectContaining({ deviceId: 'dev-alpha' }),
    )

    // Two different devices, one matched by id and one by name.
    store.upsert(makeRecord({ deviceId: 'dev-beta', displayName: 'Desk Beta' }))
    expect(store.resolve('dev-')).toEqual({ ambiguous: ['dev-alpha workstation', 'Desk Beta'] })
    expect(store.resolve('a1b2c3d4')).toEqual({ notFound: true })
  })

  it('treats the EMPTY selector as a miss, not as a prefix of everything (v0.1.3 P3-B1)', async () => {
    // `''.startsWith('')` is true, so an empty selector used to match EVERY
    // record: a one-device archive silently resolved to that device and a
    // multi-device one answered `ambiguous` for a selector that names nothing.
    // "Resolve ''" is not a request for a device at all, so it is a MISS.
    const store = new DeviceStore(await makeStoreFile())
    expect(store.resolve('')).toEqual({ notFound: true })

    store.upsert(makeRecord({ deviceId: 'dev-alpha', displayName: 'Alpha Workstation' }))
    expect(store.resolve('')).toEqual({ notFound: true })

    store.upsert(makeRecord({ deviceId: 'dev-beta', displayName: 'Beta Box' }))
    expect(store.resolve('')).toEqual({ notFound: true })

    // A record whose OWN deviceId is the empty string is still reachable: the
    // exact branch comes first and is untouched by the empty-selector guard.
    store.upsert(makeRecord({ deviceId: '', displayName: 'Odd Box' }))
    expect(store.resolve('')).toEqual(expect.objectContaining({ deviceId: '', displayName: 'Odd Box' }))
  })
})

/**
 * The v2 shape this store wrote before issue #126: `hosts` + ONE `port`, and
 * neither a `security` nor a `ports` map. It is the fixture the v2→… migration
 * tests start from — a real archive shape, not a synthesised one — because what
 * must not change is how an archive already on disk behaves.
 */
function makeV2Record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = makeRecord()
  const { security: _security, ports: _ports, ...v2Base } = base
  // `security` and `ports` are re-attached LAST: a half-migrated fixture supplies
  // its own partial map, and a v2 default must not overwrite it.
  return { ...v2Base, ...overrides, schemaVersion: 2 }
}

/**
 * The v3 shape this store wrote before issue #135: `hosts` + `security` + ONE
 * shared `port`, and no `ports` map. It is the fixture the v3→v4 tests start
 * from — a real archive shape, not a synthesised one.
 */
function makeV3Record(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = makeRecord()
  const { ports: _ports, ...v3Base } = base
  // `ports` is re-attached LAST: the half-migrated fixture supplies its own
  // partial map, and the v3 backfill must not overwrite it.
  return { ...v3Base, ...overrides, schemaVersion: 3 }
}

/**
 * A REAL v1 entry: no `schemaVersion`, and — this is the point — no
 * `security` or `ports` either. Built by stripping today's record rather than
 * spreading it, so a future field added to `makeRecord()` cannot quietly leak
 * into a v1 fixture (a fixture that follows the implementation cannot catch the
 * implementation demanding a field v1 never had).
 */
function makeV1Record(): Record<string, unknown> {
  const { schemaVersion: _version, security: _security, ports: _ports, ...v1 } = makeRecord()
  return v1
}

describe('DeviceStore v2 → v4 migration (issue #126)', () => {
  it('backfills security ws for every v2 host, and LOAD → SAVE → LOAD leaves a v4 archive with security explicit', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeV2Record()], 2)

    const store = new DeviceStore(file)
    // The v2 record migrates all the way through v3 to v4: `security` is
    // backfilled `ws`, and the third step adds the per-host `ports`.
    expect(store.list()).toEqual([makeRecord()])

    // A FRESH store reads what was written: same record, and the file itself is
    // v4 with `security` explicit. A v4 record that merely imputed `ws` on read
    // would re-default on every load — which is the bug this keeps dead.
    expect(new DeviceStore(file).list()).toEqual([makeRecord()])
    const onDisk = await readArchive(file)
    expect(onDisk.schemaVersion).toBe(4)
    expect(onDisk.devices[0]!.security).toEqual({ '10.0.0.5': 'ws', '10.0.0.6': 'ws' })
    expect(onDisk.devices[0]!.ports).toEqual({ '10.0.0.5': 8765, '10.0.0.6': 8765 })
  })

  it('fills only the hosts a v2 record has no entry for, never overwriting one it does', async () => {
    const file = await makeStoreFile()
    // A half-migrated archive: one host remembers `wss`, the other has no
    // entry (the v2 shape). The remembered scheme must survive.
    await writeArchive(file, [makeV2Record({ security: { '10.0.0.5': 'wss' } })], 2)

    expect(new DeviceStore(file).list()[0]!.security).toEqual({
      '10.0.0.5': 'wss',
      '10.0.0.6': 'ws',
    })
  })

  it('backfills a v2 host named `constructor` with ws, never Object.prototype.constructor', async () => {
    const file = await makeStoreFile()
    // `existing['constructor']` is an inherited FUNCTION on an empty map; only
    // an own-property lookup may default a scheme.
    await writeArchive(file, [makeV2Record({ hosts: ['constructor'] })], 2)

    expect(new DeviceStore(file).list()[0]!.security).toEqual({ constructor: 'ws' })
  })

  it('reads a REAL v1 archive (no schemaVersion, no security, no ports) and migrates it all the way to v4, never quarantining it', async () => {
    const file = await makeStoreFile()
    // The fixture is built from the record shape the store actually wrote at
    // v1 — explicitly WITHOUT `security`/`ports`, rather than by deriving it
    // from today's `makeRecord()`. A fixture that follows the current field set
    // is what hides a regression like "v1 completeness now demands a v4 field".
    const v1 = makeV1Record()
    expect(v1).not.toHaveProperty('security')
    expect(v1).not.toHaveProperty('ports')
    await writeArchive(file, [v1], 1)

    const store = new DeviceStore(file)

    // Loaded, not quarantined: the legacy completeness gate is v1's own field
    // set, and `security`/`ports` are the migrations' business.
    expect(store.quarantined).toBe(false)
    expect(store.list()).toEqual([makeRecord()])
    await expect(readFile(`${file}.corrupt`, 'utf8')).rejects.toThrow()
    // ...and it was rewritten through the ordinary persist as an explicit v4.
    const onDisk = await readArchive(file)
    expect(onDisk.schemaVersion).toBe(4)
    expect(onDisk.devices[0]!.security).toEqual({ '10.0.0.5': 'ws', '10.0.0.6': 'ws' })
    expect(onDisk.devices[0]!.ports).toEqual({ '10.0.0.5': 8765, '10.0.0.6': 8765 })
  })

  it('rejects a security value that is not a known scheme', async () => {
    const file = await makeStoreFile()
    // A complete map whose VALUE is junk: keying and coverage are fine, so only
    // the per-host value check can catch it.
    await writeArchive(file, [
      makeRecord({ security: { '10.0.0.5': 'wss!' as never, '10.0.0.6': 'ws' } }),
    ])

    expect(() => new DeviceStore(file).list()).toThrow(/"ws" or "wss"/)
  })

  it('rejects a security field that is not an object at all', async () => {
    const file = await makeStoreFile()
    // Present but the wrong SHAPE (a bare string, the value someone writes when
    // they think `security` is the scheme itself): rejected by the container
    // check, before any per-host judgement.
    await writeArchive(file, [makeRecord({ security: 'wss' as never })])

    expect(() => new DeviceStore(file).list()).toThrow(/must be an object keyed by host/)
  })

  it('rejects a security entry naming a host the record does not list', async () => {
    const file = await makeStoreFile()
    // A COMPLETE map (every listed host, so the missing-host rule is satisfied)
    // plus one stale entry: keyed-by-host means that entry would never be
    // consulted, and keeping it would re-arm a scheme the operator replaced.
    // The read path rejects rather than "cleaning it up" in memory, so the
    // archive a human edits is the archive the store judges.
    await writeArchive(file, [
      makeRecord({ security: { '10.0.0.5': 'ws', '10.0.0.6': 'ws', '10.9.9.9': 'wss' } }),
    ])

    expect(() => new DeviceStore(file).list()).toThrow(/10\.9\.9\.9/)
  })
})

describe('DeviceStore v3 → v4 migration (issue #135)', () => {
  it('backfills ports[host] = port for every v3 host, and LOAD → SAVE → LOAD leaves a v4 archive with ports explicit', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeV3Record()], 3)

    const store = new DeviceStore(file)
    expect(store.list()).toEqual([makeRecord()])

    // A FRESH store reads what was written: same record, and the file itself is
    // v4 with `ports` explicit. A v4 record that merely imputed the port on
    // read would re-default on every load — the record-level `port` is the
    // winner's, and a non-winner host must keep its OWN.
    expect(new DeviceStore(file).list()).toEqual([makeRecord()])
    const onDisk = await readArchive(file)
    expect(onDisk.schemaVersion).toBe(4)
    expect(onDisk.devices[0]!.ports).toEqual({ '10.0.0.5': 8765, '10.0.0.6': 8765 })
  })

  it('fills only the hosts a v3 record has no entry for, never overwriting one it does', async () => {
    const file = await makeStoreFile()
    // A half-migrated archive: one host remembers its own port, the other has
    // no entry (the v3 shape). The remembered port must survive.
    await writeArchive(file, [makeV3Record({ ports: { '10.0.0.5': 1234 } })], 3)

    expect(new DeviceStore(file).list()[0]!.ports).toEqual({
      '10.0.0.5': 1234,
      '10.0.0.6': 8765,
    })
  })

  it('degrades a non-object ports field to every current host at the record-level port', async () => {
    const file = await makeStoreFile()
    // v3 is a SUPPORTED legacy shape: a file whose `ports` is not a map (the
    // value someone writes when they think `ports` is the port itself) reads
    // as "every host at `port`" rather than being rejected, exactly like the
    // v2 step's non-object `security`.
    await writeArchive(file, [makeV3Record({ ports: 'nonsense' })], 3)

    expect(new DeviceStore(file).list()[0]!.ports).toEqual({
      '10.0.0.5': 8765,
      '10.0.0.6': 8765,
    })
  })

  it.each([
    ['a string', '8765'],
    ['null', null],
  ])('does NOT repair a junk ports VALUE (%s): the v4 validator rejects the migrated record', async (_label, value) => {
    const file = await makeStoreFile()
    // A junk value is not a legacy SHAPE the migration normalises: a v4 file is
    // this build's own output, so any deviation is a hand edit worth failing
    // loudly on. A remembered entry is looked up with `Object.hasOwn`, so even
    // `null` is kept as-is (an `??` fallback would have silently repaired it)
    // and `assertValidPorts` rejects the whole archive.
    await writeArchive(file, [makeV3Record({ ports: { '10.0.0.5': value } })], 3)

    expect(() => new DeviceStore(file).list()).toThrow(
      /ports\["10\.0\.0\.5"\] must be an integer in 1\.\.65535/,
    )
  })

  it('backfills a host named `constructor` from the record port, never from Object.prototype', async () => {
    const file = await makeStoreFile()
    // `existing['constructor']` is `Object.prototype.constructor` on an empty
    // map: an inherited FUNCTION, which `??` would keep as the port. Only an
    // own-property lookup may remember a port.
    await writeArchive(
      file,
      [makeV3Record({ hosts: ['constructor'], security: { constructor: 'ws' }, port: 8765 })],
      3,
    )

    expect(new DeviceStore(file).list()[0]!.ports).toEqual({ constructor: 8765 })
  })

  it('reports a non-array hosts field from a v3 archive as a bad record, not a TypeError', async () => {
    const file = await makeStoreFile()
    // A hand-edited file can carry `hosts: "nope"`. The migration must not call
    // `.map` on it: it reads an empty host list, and `assertValidRecord` names
    // the real rule ("hosts must be an array").
    await writeArchive(file, [makeV3Record({ hosts: 'nope' })], 3)

    expect(() => new DeviceStore(file).list()).toThrow(/field hosts must be an array/)
  })
})

describe('DeviceStore ports validation (issue #135)', () => {
  it.each([
    ['a string', '8765'],
    ['null', null],
    ['an array', []],
  ])('rejects a ports field that is %s', async (_label, value) => {
    const file = await makeStoreFile()
    // Present but the wrong SHAPE: rejected by the container check, before any
    // per-host judgement.
    await writeArchive(file, [makeRecord({ ports: value as never })])

    expect(() => new DeviceStore(file).list()).toThrow(/must be an object keyed by host/)
  })

  it('rejects a ports entry naming a host the record does not list', async () => {
    const file = await makeStoreFile()
    // A COMPLETE map (every listed host, so the missing-host rule is satisfied)
    // plus one stale entry: keyed-by-host means that entry would never be
    // consulted, and keeping it would re-arm a port the operator replaced.
    await writeArchive(file, [
      makeRecord({ ports: { '10.0.0.5': 8765, '10.0.0.6': 8765, '10.9.9.9': 1234 } }),
    ])

    expect(() => new DeviceStore(file).list()).toThrow(/10\.9\.9\.9/)
  })

  it('rejects a ports map that does not name every host', async () => {
    const file = await makeStoreFile()
    // `hosts` has two entries, the map has one: the missing host would silently
    // fall back to the record-level (winner's) port at dial time.
    await writeArchive(file, [makeRecord({ ports: { '10.0.0.5': 8765 } })])

    expect(() => new DeviceStore(file).list()).toThrow(
      /ports\["10\.0\.0\.6"\] must be an integer in 1\.\.65535/,
    )
  })

  it.each([
    ['a non-integer', 80.5],
    ['zero', 0],
    ['below the port range', -1],
    ['above the port range', 65_536],
    ['a string', '8765'],
  ])('rejects a ports value that is %s', async (_label, value) => {
    const file = await makeStoreFile()
    await writeArchive(file, [
      makeRecord({
        ports: { '10.0.0.5': value, '10.0.0.6': 8765 } as never,
      }),
    ])

    expect(() => new DeviceStore(file).list()).toThrow(
      /ports\["10\.0\.0\.5"\] must be an integer in 1\.\.65535/,
    )
  })
})

describe('DeviceStore record-level port validation (issue #135)', () => {
  it.each([
    ['zero', 0],
    ['a non-integer', 80.5],
    ['above the port range', 65_536],
    ['a string', '8765'],
  ])('rejects a record-level port that is %s', async (_label, port) => {
    const file = await makeStoreFile()
    // The per-host map is VALID here, so only the record-level field can catch
    // this — the value a hosts-only PATCH would derive its new-host fallback
    // from. The message names the field, never the value.
    await writeArchive(file, [makeRecord({ port: port as never })])

    expect(() => new DeviceStore(file).list()).toThrow(
      /field port must be an integer in 1\.\.65535/,
    )
  })
})

describe('DeviceStore schema migration', () => {
  it('lazily migrates a v1 archive (schemaVersion 1) to the current version without losing fields (③)', async () => {
    const file = await makeStoreFile()
    // v1's own field set — NOT the current one minus `schemaVersion` (see
    // makeV1Record: deriving it from today's record is what hid a regression).
    await writeArchive(file, [{ schemaVersion: 1, ...makeV1Record() }], 1)

    const store = new DeviceStore(file)

    expect(store.list()).toEqual([makeRecord()])
    expect(await readArchive(file)).toEqual({ schemaVersion: SCHEMA_VERSION, devices: [makeRecord()] })
  })

  it('treats a complete archive without schemaVersion as v1 (③)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeV1Record()], 1)

    const store = new DeviceStore(file)

    expect(store.list()).toEqual([makeRecord()])
    expect(await readArchive(file)).toEqual({ schemaVersion: SCHEMA_VERSION, devices: [makeRecord()] })
  })

  it('rejects an incomplete version-less entry before migrating it (③)', async () => {
    const file = await makeStoreFile()
    const { schemaVersion: _current, port: _port, grants: _grants, ...partial } = makeRecord()
    // No entry-level schemaVersion, and fields missing: rejected up front.
    await writeArchive(file, [partial], 1)
    const before = await readFile(file, 'utf8')

    // The guard fires — not the post-migration backstop. `不迁移` means the
    // rejection happens BEFORE any migration step runs.
    expect(() => new DeviceStore(file).list()).toThrow(/incomplete field set/)
    // Rejected, so nothing was migrated or written back.
    expect(await readFile(file, 'utf8')).toBe(before)
    expect((await readArchive(file)).schemaVersion).toBe(1)
  })

  it('rejects a version-less entry missing a single field before migrating it (③)', async () => {
    const file = await makeStoreFile()
    const { schemaVersion: _current, port: _port, ...partial } = makeRecord()
    await writeArchive(file, [partial], 1)
    const before = await readFile(file, 'utf8')

    expect(() => new DeviceStore(file).list()).toThrow(/incomplete field set/)
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('rejects a version-less entry missing fields even when the archive is current (③)', async () => {
    const file = await makeStoreFile()
    const { schemaVersion: _current, port: _port, ...partial } = makeRecord()
    // The entry's own completeness is judged regardless of the archive version.
    await writeArchive(file, [partial], SCHEMA_VERSION)
    const before = await readFile(file, 'utf8')

    expect(() => new DeviceStore(file).list()).toThrow(/incomplete field set/)
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('re-reads a current-version archive without re-migrating or altering it (④)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    const before = await readFile(file, 'utf8')

    const reread = new DeviceStore(file)
    expect(reread.list()).toEqual([makeRecord()])
    expect(reread.list()).toEqual([makeRecord()])
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(await readArchive(file)).toEqual({ schemaVersion: SCHEMA_VERSION, devices: [makeRecord()] })
  })

  it('rejects an archive with an unknown higher schemaVersion (⑤)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeRecord({ schemaVersion: 99 })], 99)

    const store = new DeviceStore(file)

    expect(() => store.list()).toThrow(/99/)
    // No downgrade and no parse-as-current: the file is untouched.
    expect((await readArchive(file)).schemaVersion).toBe(99)
  })

  it('rejects an entry whose schemaVersion disagrees with its archive (F2)', async () => {
    const file = await makeStoreFile()
    // Archive is current; the entry claims 99 of its own.
    await writeArchive(file, [makeRecord({ schemaVersion: 99 })])

    const store = new DeviceStore(file)

    // Entry-level versions are inert: they never drive migration or rejection on
    // their own, they are only checked for consistency with the archive.
    expect(() => store.list()).toThrow(
      /entry declares schemaVersion 99 but its archive is schemaVersion 4/,
    )
  })

  it('rejects an entry that trails its own archive version (F2)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeRecord({ schemaVersion: 1 })], SCHEMA_VERSION)

    expect(() => new DeviceStore(file).list()).toThrow(
      /entry declares schemaVersion 1 but its archive is schemaVersion 4/,
    )
  })

  it('rejects a version-less entry inside a current-version archive, accurately (F2-r2)', async () => {
    const file = await makeStoreFile()
    const { schemaVersion: _current, ...fields } = makeRecord()
    // The legacy (version-less) shape is only valid inside a v1 archive; the
    // store's own writes never produce this combination, so reaching it means
    // hand-editing or external corruption. Rejected, not silently migrated up.
    await writeArchive(file, [fields], SCHEMA_VERSION)
    const before = await readFile(file, 'utf8')

    // The message must name what actually went wrong: NOT
    // "unsupported schemaVersion undefined", which names a value the entry
    // never declared.
    expect(() => new DeviceStore(file).list()).toThrow(
      /entry has no schemaVersion but its archive is schemaVersion 4/,
    )
    // Rejected before the migration loop: the archive is left untouched.
    expect(await readFile(file, 'utf8')).toBe(before)
    expect((await readArchive(file)).schemaVersion).toBe(SCHEMA_VERSION)
  })

  it('accepts a version-less entry that agrees with its archive version (F2)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeRecord()], SCHEMA_VERSION)

    expect(new DeviceStore(file).list()).toEqual([makeRecord()])
  })

  it('covers the whole archive-version/entry-version matrix (F2-r2)', async () => {
    // `versionless` is the v1 shape (makeV1Record: historical fields only), so
    // "archive 1 + version-less complete" really is a complete v1 entry.
    const versionless = makeV1Record()
    const { port: _port, ...incomplete } = versionless

    const cases: {
      name: string
      archiveVersion: number
      entry: unknown
      expect: 'migrates' | 'throws'
      message?: RegExp
    }[] = [
      {
        name: 'archive 1 + version-less complete',
        archiveVersion: 1,
        entry: versionless,
        expect: 'migrates',
      },
      {
        name: 'archive 1 + version-less incomplete',
        archiveVersion: 1,
        entry: incomplete,
        expect: 'throws',
        message: /incomplete field set/,
      },
      {
        name: 'archive 4 + declared 4',
        archiveVersion: SCHEMA_VERSION,
        entry: makeRecord(),
        expect: 'migrates',
      },
      {
        name: 'archive 4 + declared other',
        archiveVersion: SCHEMA_VERSION,
        entry: makeRecord({ schemaVersion: 1 }),
        expect: 'throws',
        message: /entry declares schemaVersion 1 but its archive is schemaVersion 4/,
      },
      {
        name: 'archive 4 + version-less',
        archiveVersion: SCHEMA_VERSION,
        entry: versionless,
        expect: 'throws',
        message: /entry has no schemaVersion but its archive is schemaVersion 4/,
      },
      {
        name: 'archive 99',
        archiveVersion: 99,
        entry: makeRecord({ schemaVersion: 99 }),
        expect: 'throws',
        message: /archive declares schemaVersion 99/,
      },
    ]

    for (const testCase of cases) {
      const file = await makeStoreFile()
      await writeArchive(file, [testCase.entry], testCase.archiveVersion)
      const before = await readFile(file, 'utf8')
      const store = new DeviceStore(file)

      if (testCase.expect === 'migrates') {
        expect(store.list(), testCase.name).toEqual([makeRecord()])
      } else {
        expect(() => store.list(), testCase.name).toThrow(testCase.message)
        // Every rejection happens before any migration write-back.
        expect(await readFile(file, 'utf8'), testCase.name).toBe(before)
      }
    }
  })
})

describe('DeviceStore write validation', () => {
  it('requires accessToken and tokenExpiresAt together or not at all (⑤/同生同灭)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)

    expect(() =>
      store.upsert(makeRecord({ accessToken: 'token-only', tokenExpiresAt: undefined })),
    ).toThrow(/together/)
    expect(() =>
      store.upsert(makeRecord({ accessToken: undefined, tokenExpiresAt: 1_800_000_000_000 })),
    ).toThrow(/together/)
    // Rejecting the write leaves the archive untouched.
    await expect(readFile(file, 'utf8')).rejects.toThrow()

    store.upsert(makeRecord({ accessToken: undefined, tokenExpiresAt: undefined }))
    store.upsert(makeRecord())
    expect(store.list()).toEqual([makeRecord()])
  })

  it('rejects a record written with a foreign schemaVersion', async () => {
    const store = new DeviceStore(await makeStoreFile())

    expect(() => store.upsert(makeRecord({ schemaVersion: 1 }))).toThrow(/schemaVersion 1/)
  })

  it('enforces every required key at runtime, not just the token pair (addendum)', async () => {
    // `DeviceRecord`'s required keys are a compile-time contract only; a caller
    // reaching upsert from JS or through a cast can still omit one. Every
    // missing key is rejected before it can reach the archive, which is what
    // keeps the anomalous version-less-inside-a-newer-archive shape out of the
    // store's own writes (only hand-edited files can produce it).
    const requiredKeys = [
      'schemaVersion',
      'deviceId',
      'displayName',
      'hosts',
      'port',
      'security',
      'ports',
      'desktopIdentity',
      'grants',
      'enabled',
    ] as const

    for (const key of requiredKeys) {
      const file = await makeStoreFile()
      const store = new DeviceStore(file)
      const incomplete = makeRecord() as unknown as Record<string, unknown>
      delete incomplete[key]

      expect(() => store.upsert(incomplete as unknown as DeviceRecord), key).toThrow(key)
      // Nothing was persisted: a rejected write never touches the archive.
      await expect(readFile(file, 'utf8'), key).rejects.toThrow()
    }
  })
})

describe('DeviceStore.learnEndpoints (issue #143)', () => {
  // The desktop's `connection.endpoints` answer is an ENRICHMENT: it may only
  // ADD candidate addresses, never re-point or remove one. These cases pin the
  // four rules that make it safe to persist a peer-supplied list — one entry per
  // host (the v4 invariant), existing entries untouched, a candidate ceiling no
  // pairing record can exceed, and no write at all when nothing is new.

  it('⑱a appends an unseen host as ONE unit: its host, its own port and its scheme', () => {
    const record = makeRecord()

    const added = mergeAdvertisedEndpoints(record, [
      { host: '192.168.1.8', port: 9001, security: 'wss' },
    ])

    expect(added).toBe(1)
    expect(record.hosts).toEqual(['10.0.0.5', '10.0.0.6', '192.168.1.8'])
    // The v4 invariant is exact coverage: a host with no port/scheme entry, or a
    // map entry with no host, makes the whole archive unreadable.
    expect(record.ports['192.168.1.8']).toBe(9001)
    expect(record.security['192.168.1.8']).toBe('wss')
    // ...and the entries that were already there keep THEIR port and scheme,
    // which is what "never re-point" means in practice.
    expect(record.ports['10.0.0.5']).toBe(8765)
    expect(record.security['10.0.0.6']).toBe('ws')
  })

  it('⑱b ignores a host the record already dials, whatever port or scheme the peer claims', () => {
    const record = makeRecord()

    const added = mergeAdvertisedEndpoints(record, [
      { host: '10.0.0.5', port: 1, security: 'wss' },
      // A duplicate WITHIN the same answer: the first one is the one that would
      // have been added, so the second must be a no-op rather than a second entry.
      { host: '10.0.0.6', port: 2, security: 'wss' },
      { host: '10.0.0.6', port: 3, security: 'ws' },
    ])

    expect(added).toBe(0)
    expect(record.hosts).toEqual(['10.0.0.5', '10.0.0.6'])
    expect(record.ports).toEqual({ '10.0.0.5': 8765, '10.0.0.6': 8765 })
    expect(record.security).toEqual({ '10.0.0.5': 'ws', '10.0.0.6': 'ws' })

    // A PATCHed record keeps the OPERATOR's spelling while the peer advertises
    // the schema's lowercased form: the same host must not take a second dial
    // slot (each slot is a `connectTimeoutMs` on every reconnect).
    const patched = makeRecord({
      hosts: ['MyNAS.example'],
      security: { 'MyNAS.example': 'ws' },
      ports: { 'MyNAS.example': 8765 },
    })
    expect(mergeAdvertisedEndpoints(patched, [{ host: 'mynas.example', port: 9001, security: 'ws' }])).toBe(0)
    expect(patched.hosts).toEqual(['MyNAS.example'])
    expect(patched.ports).toEqual({ 'MyNAS.example': 8765 })
  })

  it('⑱c stops at the candidate ceiling a pairing record can already reach', () => {
    // Unbounded growth is a DIAL cost, not a disk cost: every reconnect walks
    // `hosts` with one `connectTimeoutMs` per address. A pairing record is
    // bounded by the v3 QR (32 endpoints), so learning may not create a record
    // that no pairing could have produced.
    const record = makeRecord({ hosts: [], security: {}, ports: {} })
    const endpoints = Array.from({ length: MAX_CANDIDATE_HOSTS + 8 }, (_, index) => ({
      host: `10.9.0.${index}`,
      port: 8765,
      security: 'ws' as const,
    }))

    expect(mergeAdvertisedEndpoints(record, endpoints)).toBe(MAX_CANDIDATE_HOSTS)
    expect(record.hosts).toHaveLength(MAX_CANDIDATE_HOSTS)
    expect(record.hosts[0]).toBe('10.9.0.0')
    expect(record.hosts.at(-1)).toBe(`10.9.0.${MAX_CANDIDATE_HOSTS - 1}`)
    expect(Object.keys(record.ports)).toHaveLength(MAX_CANDIDATE_HOSTS)
    expect(Object.keys(record.security)).toHaveLength(MAX_CANDIDATE_HOSTS)
  })

  it('⑱d persists the merged record, and a fresh store reads it back (so the write is archive-valid)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())

    expect(store.learnEndpoints('dev-alpha', [{ host: '192.168.1.8', port: 9001, security: 'wss' }], 'desktop-identity-alpha')).toBe(1)

    // A SECOND store reads the file through the read path's exit validator: a
    // merge that split host from port/scheme would not even answer this — a
    // semantic failure there throws out of `list()` (it is not quarantined).
    const reread = new DeviceStore(file)
    const [record] = reread.list()
    expect(record?.hosts).toEqual(['10.0.0.5', '10.0.0.6', '192.168.1.8'])
    expect(record?.ports['192.168.1.8']).toBe(9001)
    expect(record?.security['192.168.1.8']).toBe('wss')
    expect(reread.quarantined).toBe(false)
  })

  it('⑱e writes nothing when the answer adds nothing (no re-persist of an unchanged archive)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    vi.mocked(fs.fsyncSync).mockClear()

    // Every connect asks again; without this guard a stable desktop would
    // rewrite the archive (and fsync it) on every reconnect.
    expect(store.learnEndpoints('dev-alpha', [{ host: '10.0.0.5', port: 8765, security: 'ws' }], 'desktop-identity-alpha')).toBe(0)
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })

  it('⑱f an unknown device id is a no-op, not a write of a synthetic record', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    vi.mocked(fs.fsyncSync).mockClear()

    // The assembly looks the record up by id: the archive may have been PATCHed
    // or removed between the learn and the write.
    expect(store.learnEndpoints('dev-vanished', [{ host: '192.168.1.8', port: 9001, security: 'ws' }], 'desktop-identity-alpha')).toBe(0)
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })

  it('⑱g refuses an answer learned on a DIFFERENT pairing (the pin is re-checked at the write)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    vi.mocked(fs.fsyncSync).mockClear()

    // The connection validated its answer against ITS pin; the archive may have
    // been re-paired under the same deviceId since then (a regenerated desktop
    // identity). Writing here would add a candidate whose every dial then fails
    // the Noise pin — permanently, because learning never removes.
    expect(
      store.learnEndpoints('dev-alpha', [{ host: '192.168.1.8', port: 9001, security: 'ws' }], 'another-desktop'),
    ).toBe(0)
    expect(fs.fsyncSync).not.toHaveBeenCalled()
    expect(store.list()[0]?.hosts).toEqual(['10.0.0.5', '10.0.0.6'])
  })
})


describe('DeviceStore.forgetEndpoints / rememberEndpoints (issue #185)', () => {
  // Learning is ADD-ONLY, so the only thing that could ever remove an address was
  // an external edit of the archive — and the next handshake put it straight back
  // (the peer is the source of truth for where it listens). These cases pin the
  // missing half: an operator (through `cherry_devices`) can FORGET a named
  // address, which both drops it from the dial list and stops it being learned,
  // and REMEMBER it again when the peer's story becomes true once more.

  it('⑲a forget drops the host, its scheme and its port as ONE unit, and marks it', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(
      makeRecord({
        hosts: ['10.0.0.5', '10.0.0.6'],
        security: { '10.0.0.5': 'ws', '10.0.0.6': 'wss' },
        ports: { '10.0.0.5': 1111, '10.0.0.6': 2222 },
      }),
    )

    expect(store.forgetEndpoints('dev-alpha', ['10.0.0.6'])).toEqual({
      removed: ['10.0.0.6'],
      marked: ['10.0.0.6'],
    })

    const record = store.list()[0]!
    expect(record.hosts).toEqual(['10.0.0.5'])
    // The v4 invariant is exact coverage in BOTH directions: a scheme or port
    // entry naming a host the record no longer dials is a semantic failure on
    // the next read, not a harmless leftover.
    expect(record.security).toEqual({ '10.0.0.5': 'ws' })
    expect(record.ports).toEqual({ '10.0.0.5': 1111 })
    expect(record.forgottenHosts).toEqual(['10.0.0.6'])

    // A SECOND store reads the archive itself — the mark is persisted, not just
    // remembered by this handle.
    const reread = new DeviceStore(file)
    expect(reread.list()[0]?.forgottenHosts).toEqual(['10.0.0.6'])
    expect(reread.list()[0]?.hosts).toEqual(['10.0.0.5'])
    expect(reread.quarantined).toBe(false)
  })

  it('⑲b forgetting an address the record does NOT dial still marks it, and writes (suppression is the point)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    vi.mocked(fs.fsyncSync).mockClear()

    // A pre-emptive forget: the peer has not advertised it yet (or the operator
    // is removing an address a previous session learned). Nothing to remove, but
    // the mark is real state and must be persisted.
    expect(store.forgetEndpoints('dev-alpha', ['192.168.1.8'])).toEqual({ removed: [], marked: ['192.168.1.8'] })
    expect(fs.fsyncSync).toHaveBeenCalledTimes(1)
    expect(store.list()[0]?.hosts).toEqual(['10.0.0.5', '10.0.0.6'])
    expect(store.list()[0]?.forgottenHosts).toEqual(['192.168.1.8'])
  })

  it('⑲c refuses to remove the LAST dial candidate, and writes nothing at all', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord({ hosts: ['10.0.0.5'], security: { '10.0.0.5': 'ws' }, ports: { '10.0.0.5': 1111 } }))
    vi.mocked(fs.fsyncSync).mockClear()

    // A record with nothing to dial is worse than one stale address: every tool
    // would answer `offline` forever, and only a re-pair would repair it. The
    // refusal is ATOMIC — naming the only host while another host is present in
    // the same call must not remove the other one first.
    expect(() => store.forgetEndpoints('dev-alpha', ['10.0.0.5'])).toThrow(LastCandidateHostError)
    expect(() => store.forgetEndpoints('dev-alpha', ['10.0.0.5', 'nope.example'])).toThrow(LastCandidateHostError)
    expect(fs.fsyncSync).not.toHaveBeenCalled()
    expect(store.list()[0]?.hosts).toEqual(['10.0.0.5'])
    expect(store.list()[0]?.forgottenHosts).toBeUndefined()
  })

  it('⑲c2 a record WITH a relay may forget its last host: the relay is still a path', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    // The refusal above is about a record with NOTHING to dial. A relay-only
    // record still has a path, so emptying its direct list is a legal edit --
    // and the only way to reach that state from a device that was paired over
    // LAN (#438 round 3).
    store.upsert(
      makeRecord({
        hosts: ['10.0.0.5'],
        security: { '10.0.0.5': 'ws' },
        ports: { '10.0.0.5': 1111 },
        relay: { origin: 'https://relay.example.com', targetId: 'ab'.repeat(32) },
      }),
    )

    expect(store.forgetEndpoints('dev-alpha', ['10.0.0.5'])).toEqual({
      removed: ['10.0.0.5'],
      marked: ['10.0.0.5'],
    })
    const record = store.list()[0]!
    expect(record.hosts).toEqual([])
    expect(record.relay).toEqual({ origin: 'https://relay.example.com', targetId: 'ab'.repeat(32) })
  })

  it('⑲d matches the host case-INSENSITIVELY, removes the archive spelling and marks the host that was dialed', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    // A PATCHed record keeps the operator's spelling; the peer advertises the
    // schema's lowercased form. Both name the same host, and the archive must
    // lose the entry it actually held.
    store.upsert(
      makeRecord({
        hosts: ['MyNAS.example', '10.0.0.5'],
        security: { 'MyNAS.example': 'ws', '10.0.0.5': 'ws' },
        ports: { 'MyNAS.example': 9001, '10.0.0.5': 8765 },
      }),
    )

    expect(store.forgetEndpoints('dev-alpha', ['mynas.example'])).toEqual({
      removed: ['MyNAS.example'],
      marked: ['MyNAS.example'],
    })
    expect(store.list()[0]?.hosts).toEqual(['10.0.0.5'])
    expect(store.list()[0]?.forgottenHosts).toEqual(['MyNAS.example'])
  })

  it('⑲e the learn merge SKIPS a forgotten host (in any case) and still adds the rest', () => {
    const record = makeRecord({ forgottenHosts: ['MyNAS.example'] })

    const added = mergeAdvertisedEndpoints(record, [
      // The peer re-advertises the forgotten address in its own lowercased
      // spelling: this is exactly the resurrection the mark exists to stop.
      { host: 'mynas.example', port: 9001, security: 'ws' },
      { host: '192.168.1.8', port: 9002, security: 'ws' },
    ])

    expect(added).toBe(1)
    expect(record.hosts).toEqual(['10.0.0.5', '10.0.0.6', '192.168.1.8'])
    expect(record.ports).toEqual({ '10.0.0.5': 8765, '10.0.0.6': 8765, '192.168.1.8': 9002 })
    expect(record.security).toEqual({ '10.0.0.5': 'ws', '10.0.0.6': 'ws', '192.168.1.8': 'ws' })
  })

  it('⑲f remember clears the mark, and the next advertisement may take the host again', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    store.forgetEndpoints('dev-alpha', ['10.0.0.6'])
    vi.mocked(fs.fsyncSync).mockClear()

    expect(store.rememberEndpoints('dev-alpha', ['10.0.0.6'])).toEqual({ restored: ['10.0.0.6'] })
    expect(fs.fsyncSync).toHaveBeenCalledTimes(1)
    const record = store.list()[0]!
    expect(record.forgottenHosts).toEqual([])
    // Remembering does not dial the host again by itself — it lifts the
    // suppression, and the NEXT handshake's advertisement is what re-adds it.
    expect(mergeAdvertisedEndpoints(record, [{ host: '10.0.0.6', port: 8765, security: 'ws' }])).toBe(1)
    expect(record.hosts).toEqual(['10.0.0.5', '10.0.0.6'])
  })

  it('⑲g a no-op forget/remember writes nothing (the archive is not rewritten for a redundant call)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    store.forgetEndpoints('dev-alpha', ['192.168.1.8'])
    vi.mocked(fs.fsyncSync).mockClear()

    // Forgetting the SAME undialed host twice changes no byte.
    expect(store.forgetEndpoints('dev-alpha', ['192.168.1.8'])).toEqual({ removed: [], marked: [] })
    expect(fs.fsyncSync).not.toHaveBeenCalled()
    // Remembering a host that was never forgotten changes no byte either.
    expect(store.rememberEndpoints('dev-alpha', ['10.0.0.5'])).toEqual({ restored: [] })
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })

  it('⑲h upsert rejects a record that DIALS a host it has forgotten (the two lists are disjoint)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)

    // `hosts` and `forgottenHosts` are the two halves of one decision. A record
    // holding both would make "is this host dialed?" depend on which list the
    // reader consulted, so the invariant is refused where the write happens.
    expect(() => store.upsert(makeRecord({ forgottenHosts: ['10.0.0.5'] }))).toThrow(/forgottenHosts/)
    // A disjoint list — a host the record does not dial — is valid, and it
    // really lands (a refusal that silently swallowed the next call would pass
    // a bare `not.toThrow`).
    expect(() => store.upsert(makeRecord({ forgottenHosts: ['192.168.1.8'] }))).not.toThrow()
    expect(new DeviceStore(file).list()[0]?.forgottenHosts).toEqual(['192.168.1.8'])
  })

  it('⑲i the read path rejects junk in forgottenHosts instead of repairing it silently', async () => {
    // The OVERLAP shape is not in this table on purpose: the read path REPAIRS
    // it instead of refusing it (⑲k) — it is the state a downgrade can produce,
    // and refusing it would brick every tool. What must still be refused is
    // junk no build can produce.
    const cases: Array<[string, unknown, RegExp]> = [
      ['non-string', [42], /forgottenHosts/],
      // Two spellings of one host would let the same address be suppressed and
      // re-learned depending on which entry the comparison hit first.
      ['case-duplicate', ['MyNAS.example', 'mynas.example'], /more than once/],
    ]
    for (const [label, value, matcher] of cases) {
      const file = await makeStoreFile()
      await writeArchive(file, [{ ...makeRecord(), forgottenHosts: value } as unknown as DeviceRecord])
      const store = new DeviceStore(file)
      // A semantic failure is NOT a quarantine (that class is unreadable bytes):
      // it throws out of `list()` so the operator sees the file it must repair
      // — and, unlike a quarantine, it does not preserve a `.corrupt` copy.
      expect(() => store.list(), label).toThrow(matcher)
      expect(existsSync(`${file}.corrupt`), label).toBe(false)
    }
  })

  it('⑲j a v4 archive WITHOUT the field is valid and is not rewritten (the field is optional, no migration)', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [makeRecord()])
    vi.mocked(fs.fsyncSync).mockClear()

    const store = new DeviceStore(file)
    // Absence means "nothing forgotten". Making the field required would have
    // forced a schemaVersion 5 on every existing archive (and on the ~25 test
    // fixtures) for a list whose empty value needs no migration.
    expect(store.list()[0]?.forgottenHosts).toBeUndefined()
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })

  it('⑲k repairs a DOWNGRADE overlap on read: keeps the dial list, drops the mark, and warns', async () => {
    const file = await makeStoreFile()
    // The exact state a downgrade produces: the older build preserves the key
    // but cannot honour it, so a still-advertising desktop appends the host to
    // `hosts` while the mark stays. Refusing would brick every device tool
    // until an operator hand-edited a 0600 file.
    await writeArchive(file, [{ ...makeRecord(), forgottenHosts: ['10.0.0.5'] }])
    vi.mocked(console.warn).mockClear()

    const store = new DeviceStore(file)
    const record = store.list()[0]!
    expect(record.hosts).toEqual(['10.0.0.5', '10.0.0.6'])
    expect(record.forgottenHosts).toEqual([])
    // Repaired LOUDLY, never silently: the operator can see which address and
    // device lost its mark.
    const warned = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))
    expect(
      warned.some((line) => line.includes('dev-alpha') && line.includes('10.0.0.5')),
    ).toBe(true)

    // The repair is carried into the next write, like a migration: the archive
    // no longer contains the overlap.
    store.forgetEndpoints('dev-alpha', ['192.168.1.8'])
    expect(new DeviceStore(file).list()[0]?.forgottenHosts).toEqual(['192.168.1.8'])
  })

  it('⑲l unknown device ids are no-ops for both writers, and remember on a mark-less record writes nothing', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    vi.mocked(fs.fsyncSync).mockClear()

    // The tool resolves first, so these arms are defensive: the record may have
    // been removed (or re-paired) between the selector and the write.
    expect(store.forgetEndpoints('dev-vanished', ['10.0.0.5'])).toEqual({ removed: [], marked: [] })
    expect(store.rememberEndpoints('dev-vanished', ['10.0.0.5'])).toEqual({ restored: [] })
    // A record that never carried a mark: nothing to lift, and no rewrite.
    expect(store.rememberEndpoints('dev-alpha', ['10.0.0.5'])).toEqual({ restored: [] })
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })

  it('⑳a a relay endpoint round-trips, and a record without one stays valid (optional, versionless)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    const relay = { origin: 'https://relay.corp.example', targetId: 'ab'.repeat(32) }
    store.upsert(makeRecord({ relay }))

    // A SECOND read of the archive: the field is persisted, not the handle's.
    const reread = new DeviceStore(file)
    expect(reread.list()[0]?.relay).toEqual(relay)
    expect(reread.quarantined).toBe(false)
    // Absence is the total default — a v4 archive written before #438 must load
    // without a migration, exactly like `forgottenHosts`.
    expect(new DeviceStore(file).list()[0]?.relay).toEqual(relay)
  })

  it('⑳b a relay that is not a canonical HTTPS origin refuses the whole archive', async () => {
    const file = await makeStoreFile()
    await writeArchive(file, [
      makeRecord({
        relay: { origin: 'http://relay.example.com', targetId: 'ab'.repeat(32) },
      }),
    ])

    // Same strictness as the security/ports maps: this is OUR output, so a
    // hand edit is refused by name rather than dialed at an unencrypted origin.
    expect(() => new DeviceStore(file).list()).toThrow(/relay/)
  })

  it('⑳c learnRelay writes on a CHANGE, never on an equal value, and never across a re-pair', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    store.upsert(makeRecord())
    const relay = { origin: 'https://relay.corp.example', targetId: 'cd'.repeat(32) }
    vi.mocked(fs.fsyncSync).mockClear()

    expect(store.learnRelay('dev-alpha', relay, 'desktop-identity-alpha')).toBe(true)
    expect(store.list()[0]?.relay).toEqual(relay)
    expect(fs.fsyncSync).toHaveBeenCalledTimes(1)

    // Same advertisement: nothing to write, so an ordinary reconnect costs no
    // archive write (the same rule `learnEndpoints` follows).
    vi.mocked(fs.fsyncSync).mockClear()
    expect(store.learnRelay('dev-alpha', relay, 'desktop-identity-alpha')).toBe(false)
    expect(fs.fsyncSync).not.toHaveBeenCalled()

    // A pin that no longer matches means the record was re-paired: the relay
    // belongs to the OLD desktop and must not be learned into the new one.
    expect(store.learnRelay('dev-alpha', { origin: 'https://x.example', targetId: 'ef'.repeat(32) }, 'other-pin')).toBe(false)
    // An unknown device is a no-op, like the other writers.
    expect(store.learnRelay('dev-vanished', relay, 'desktop-identity-alpha')).toBe(false)
    expect(store.list()[0]?.relay).toEqual(relay)
  })

  it('⑳d a null advertisement does NOT erase a stored relay (a fallback is not a mirror)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    const relay = { origin: 'https://relay.corp.example', targetId: 'ab'.repeat(32) }
    store.upsert(makeRecord({ relay }))
    vi.mocked(fs.fsyncSync).mockClear()

    // The desktop publishes `relay: null` whenever its listener is not ready —
    // a startup window, not a decision. Erasing here would strip the only path
    // to a relay-only device until its next advertisement.
    expect(store.learnRelay('dev-alpha', null, 'desktop-identity-alpha')).toBe(false)
    expect(store.list()[0]?.relay).toEqual(relay)
    expect(fs.fsyncSync).not.toHaveBeenCalled()
  })
})

describe('DeviceStore corruption handling', () => {
  it('(F1) an atomic persist never opens the target file for in-place truncation', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    const open = vi.mocked(fs.openSync)

    store.upsert(makeRecord())

    // Structural: the archive is built beside the target and renamed over it,
    // so NO path may open the target itself with a truncating 'w'.
    const opensOnTarget = open.mock.calls.filter(
      ([path, flags]) => path === file && (flags === 'w' || flags === 'w+'),
    )
    expect(opensOnTarget).toEqual([])

    // The temp file is the one written, and it is gone once renamed.
    expect(open.mock.calls.some(([path]) => path === `${file}.tmp`)).toBe(true)
    await expect(readFile(`${file}.tmp`, 'utf8')).rejects.toThrow()
    expect(await storeContains(file, makeRecord())).toBe(true)
  })

  it('(F1) quarantines a torn archive: empty view, .corrupt copy, writes REFUSED', async () => {
    const file = await makeStoreFile()
    const torn = '{"schemaVersion": 2, "devices": [{"deviceId": "dev-alpha"'
    await writeFile(file, torn, 'utf8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = new DeviceStore(file)

    // RF4 spirit preserved: the read degrades, it never takes the plugin down.
    expect(store.list()).toEqual([])
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls[0]?.[0]).toContain(file)

    // The bad bytes were preserved verbatim before anything else happened.
    expect(await readFile(`${file}.corrupt`, 'utf8')).toBe(torn)
    // ...and the original is still there: quarantine COPIES, it never moves.
    expect(await readFile(file, 'utf8')).toBe(torn)

    // The poisoned store refuses to overwrite: losing every pairing silently
    // is the failure mode this guard exists to prevent.
    expect(() => store.upsert(makeRecord())).toThrow(/corrupt/i)
    expect(() =>
      store.upsert(makeRecord()),
    ).toThrow(new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.corrupt`))
    expect(() => store.remove('dev-alpha')).toThrow(/corrupt/i)

    // Both the poisoned archive and the quarantine copy are untouched.
    expect(await readFile(file, 'utf8')).toBe(torn)
    expect(await readFile(`${file}.corrupt`, 'utf8')).toBe(torn)
  })

  it('(F1) keeps serving an empty read-only view after quarantine until the file is moved aside', async () => {
    const file = await makeStoreFile()
    const torn = 'not json at all'
    await writeFile(file, torn, 'utf8')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = new DeviceStore(file)
    expect(store.list()).toEqual([])

    // Address maintenance / manual repair: the operator moves the bad file
    // aside and restores a good archive. A NEW store reads it normally.
    await rm(file)
    await writeFile(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, devices: [makeRecord()] }), 'utf8')
    expect(new DeviceStore(file).list()).toEqual([makeRecord()])
  })

  it('(F1) ENOENT keeps the pinned first-run behaviour: empty, no quarantine, writes allowed', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)

    // First run: no archive yet. An absent file is NOT corruption, so it must
    // not be quarantined...
    expect(store.list()).toEqual([])
    await expect(readFile(`${file}.corrupt`, 'utf8')).rejects.toThrow()

    // ...and it must not poison the store either: a first-run store writes.
    store.upsert(makeRecord())
    expect(store.list()).toEqual([makeRecord()])
    expect((await readArchive(file)).devices).toEqual([makeRecord()])
  })

  it('F2-6g first-run ENOENT is INFO-level: a normal path never warns', async () => {
    // A missing archive is the ordinary state of every fresh install (and of a
    // deliberate delete). Logging it at `warn` puts a line in every operator's
    // log for something that needs no action, which is how a log teaches its
    // reader to ignore warnings altogether.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    expect(store.list()).toEqual([])

    expect(warn).not.toHaveBeenCalled()
    expect(info.mock.calls.flat().map(String).join('\n')).toMatch(/does not exist yet|empty archive/i)
  })

  it('F2-6g a first-run store is still writable after the info line (no quarantine was raised)', async () => {
    const file = await makeStoreFile()
    const store = new DeviceStore(file)
    expect(store.quarantined).toBe(false)

    store.upsert(makeRecord())
    expect(store.quarantined).toBe(false)
    expect(store.list()).toEqual([makeRecord()])
  })

  it('returns an empty store, does not throw, and warns when the file is corrupt (⑥ RF4)', async () => {
    const file = await makeStoreFile()
    await writeFile(file, '{ this is not json', 'utf8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = new DeviceStore(file)

    expect(store.list()).toEqual([])
    expect(store.resolve('anything')).toEqual({ notFound: true })
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls[0]?.[0]).toContain(file)
  })

  it('stays usable after a corrupt file is replaced by a good one (⑥ RF4)', async () => {
    const file = await makeStoreFile()
    await writeFile(file, 'not json at all', 'utf8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const store = new DeviceStore(file)
    expect(store.list()).toEqual([])

    // The poisoned instance stays read-only even after the bad bytes are gone:
    // re-checking the disk on every write would race an operator's repair, and
    // a persisted flag is the only thing that cannot be fooled by a file that
    // reappears mid-write. Recovery is a RESTART, not a silent retry.
    await rm(file)
    expect(() => store.upsert(makeRecord())).toThrow(/READ-ONLY/)
    expect(store.list()).toEqual([])

    // A fresh store (the restart) reads the repaired path normally.
    const restarted = new DeviceStore(file)
    restarted.upsert(makeRecord())
    expect(restarted.list()).toEqual([makeRecord()])
    expect(await readArchive(file)).toEqual({
      schemaVersion: SCHEMA_VERSION,
      devices: [makeRecord()],
    })
    expect(warn).toHaveBeenCalled()
  })

  it('logs at info level but does not throw when the archive disappeared (⑥ RF4, F2-6g)', async () => {
    const file = await makeStoreFile()
    // Spied BEFORE the first read: the first-run read is exactly the path under
    // test here, and letting its log line escape would leave stray stderr in the
    // suite output.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    new DeviceStore(file).upsert(makeRecord())

    // Simulates the archive being deleted underneath a running plugin.
    await rm(file)

    const store = new DeviceStore(file)
    expect(store.list()).toEqual([])
    expect(store.resolve('dev-alpha')).toEqual({ notFound: true })
    // The degradation is still ANNOUNCED — just at the level it deserves. A
    // missing archive is not a fault to act on, so warning about it trains the
    // operator to ignore warnings; saying nothing at all would hide a real
    // event (the archive vanishing under a running plugin).
    expect(info).toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })
})
