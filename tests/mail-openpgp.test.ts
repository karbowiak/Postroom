import { readFileSync } from 'node:fs'
import { defineEventHandler } from 'h3'
import { createMessage, generateKey, sign, type PrivateKey, type PublicKey } from 'openpgp'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestAccount, testMailAccountId } from './helpers/accounts'
import { requestEvent } from './helpers/http'
import { db, hash } from '../server/lib/db'
import { createMailAccount } from '../server/lib/mail-accounts'
import { openPgpSourceLimit, readMime } from '../server/lib/mail-openpgp/mime'
import { parsePublicKey } from '../server/lib/mail-openpgp/public-key'
import { importMailKeyAttachment, inspectMailSignatures } from '../server/lib/mail-openpgp/service'
import {
  importPublicKey,
  listPublicKeys,
  readPublicKeys,
  removePublicKey,
  setPublicKeyEmails,
} from '../server/lib/mail-openpgp/store'
import { keyOffers, verifyMailMime, type BoundKey } from '../server/lib/mail-openpgp/verify'
import { positiveIntegerParam } from '../server/utils/validation'

const network = vi.hoisted(() => ({ make: vi.fn() }))
vi.mock('../server/lib/mail', () => ({ imapClient: network.make }))

const crlf = '\r\n'
const alice = 'alice@example.invalid'
const bob = 'bob@example.invalid'
const body = ['Content-Type: text/plain', '', 'Synthetic signed body'].join(crlf)
const certificate = readFileSync(new URL('./fixtures/openpgp/gnupg-public.asc', import.meta.url), 'utf8')
const gpgSignature = readFileSync(new URL('./fixtures/openpgp/gnupg-signature.asc', import.meta.url), 'utf8')
let pgpKey: { privateKey: PrivateKey; publicKey: PublicKey }
let known: BoundKey

afterEach(() => {
  vi.unstubAllGlobals()
  network.make.mockReset()
})

beforeAll(async () => {
  pgpKey = await generateKey({ userIDs: [{ email: alice }], format: 'object' })
  known = { ...(await parsePublicKey(pgpKey.publicKey.armor())), emails: [alice] }
})

function wrapper(entity: string, signature: string, transfer = '7bit') {
  return [
    'Content-Type: multipart/signed; boundary=example; protocol="application/pgp-signature"',
    '',
    '--example',
    entity,
    '--example',
    'Content-Type: application/pgp-signature',
    `Content-Transfer-Encoding: ${transfer}`,
    '',
    signature,
    '--example--',
  ].join(crlf)
}

function message(content: string, from = alice) {
  return Buffer.from(`From: ${from}${crlf}${content}`, 'latin1')
}

async function detached(entity: string, signers = [pgpKey.privateKey]) {
  return await sign({
    signingKeys: signers,
    message: await createMessage({ binary: Buffer.from(entity, 'latin1') }),
    detached: true,
    format: 'binary',
  })
}

async function evidence(raw: Buffer, keys: BoundKey[] = [known]) {
  const mime = readMime(raw)
  return await verifyMailMime(mime, keys, await keyOffers(mime))
}

function mixed(...parts: string[]) {
  return [
    'Content-Type: multipart/mixed; boundary=outer',
    '',
    ...parts.flatMap(part => ['--outer', part]),
    '--outer--',
  ].join(crlf)
}

describe('OpenPGP verification of received MIME', () => {
  it('verifies a GnuPG 2.2.40 text signature over quoted-printable MIME with CRLF restored', async () => {
    // Generated with a disposable ed25519 key and gpg --textmode --armor --detach-sign.
    const signed = [
      'Content-Type: text/plain; charset=iso-8859-1',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Synthetic GnuPG fixture: caf=E9.',
      '',
    ].join(crlf)
    const raw = Buffer.from(
      message(wrapper(signed, gpgSignature), 'gpg@example.invalid').toString().replaceAll(crlf, '\n'),
    )
    const cert = { ...(await parsePublicKey(certificate)), emails: ['gpg@example.invalid'] }
    expect(await evidence(raw, [cert])).toMatchObject({
      problem: null,
      parts: [{ part: '1', signatures: [{ status: 'matching', fingerprint: cert.fingerprint }] }],
    })
  })

  it('checks original headers and encoded bytes and distinguishes changed content from a different From', async () => {
    const entity = ['Content-Type: text/plain', 'Content-Transfer-Encoding: base64', '', 'cXVvdGVk'].join(
      crlf,
    )
    const signature = Buffer.from(await detached(entity)).toString('base64')
    const original = wrapper(entity, signature, 'base64')
    const changed = wrapper(entity.replace('cXVvdGVk', 'Y2hhbmdlZA=='), signature, 'base64')
    for (const [mime, from, status] of [
      [original, alice, 'matching'],
      [original, bob, 'different'],
      [changed, alice, 'bad'],
    ] as const) {
      expect((await evidence(message(mime, from))).parts[0]?.signatures).toMatchObject([{ status }])
    }
    expect((await evidence(message(original, `${alice}, ${bob}`))).parts[0]?.signatures).toMatchObject([
      { status: 'different' },
    ])
  })

  it('keeps an attachment signature separate and offers its attached public key without trusting it', async () => {
    const file = [
      'Content-Type: application/octet-stream; name="invoice.txt"',
      'Content-Disposition: attachment; filename="invoice.txt"',
      '',
      'Synthetic invoice',
    ].join(crlf)
    const signature = Buffer.from(await detached(file)).toString('base64')
    const publicKey = `Content-Type: application/pgp-keys${crlf}${crlf}${pgpKey.publicKey.armor()}`
    const original = message(mixed(body, wrapper(file, signature, 'base64'), publicKey))
    expect(await evidence(original, [])).toEqual({
      problem: null,
      parts: [
        {
          part: '2.1',
          covers: [{ part: '2.1', name: 'invoice.txt', type: 'application/octet-stream' }],
          signatures: [
            {
              status: 'unknown',
              keyId: known.key.getKeyID().toHex(),
              emails: [],
              fingerprint: null,
              importable: [{ part: '3', name: null, fingerprint: known.fingerprint }],
            },
          ],
        },
      ],
    })
  })

  it('deduplicates repeated packets for a signer and preserves a second signer', async () => {
    const other = await parsePublicKey(certificate)
    const otherSigner = await generateKey({ userIDs: [{ email: bob }], format: 'object' })
    const binary = await detached(body, [pgpKey.privateKey, otherSigner.privateKey])
    const repeated = Buffer.concat([binary, binary]).toString('base64')
    const reported = await evidence(message(wrapper(body, repeated, 'base64')), [
      known,
      { ...other, emails: [] },
    ])
    expect(reported.parts[0]?.signatures).toMatchObject([{ status: 'matching' }, { status: 'unknown' }])
  })

  it('bounds source size, nesting, MIME parts and signature packets, and leaves unsigned MIME empty', async () => {
    const unsigned = await evidence(message(body))
    expect(unsigned).toEqual({ parts: [], problem: null })
    expect(() => readMime(Buffer.alloc(openPgpSourceLimit + 1))).toThrow('limit')
    const nested = Array.from({ length: 14 }, (_, level) => `level-${level}`).reduce(
      (inner, boundary) =>
        [
          'Content-Type: multipart/mixed; boundary=' + boundary,
          '',
          '--' + boundary,
          inner,
          '--' + boundary + '--',
        ].join(crlf),
      body,
    )
    expect(() => readMime(message(nested))).toThrow('limit')
    expect(() => readMime(message(mixed(...Array.from({ length: 129 }, () => body))))).toThrow('limit')
    const packet = Buffer.from(await detached(body))
    const oversized = Buffer.concat(Array.from({ length: 9 }, () => packet)).toString('base64')
    expect(await evidence(message(wrapper(body, oversized, 'base64')))).toEqual({
      parts: [],
      problem: 'limit',
    })
  })
})

async function fixtureMessage() {
  const mailAccountId = await testMailAccountId()
  const mailbox = await db()
    .prepare(
      "INSERT INTO mailboxes(mail_account_id,path,name,uid_validity) VALUES(?,'pgp-fixture','PGP','1')",
    )
    .run(mailAccountId)
  const messageRow = await db()
    .prepare(
      'INSERT INTO messages(mailbox_id,uid,date,size,content_hash,indexed_at) VALUES(?,1,now(),100,?,now())',
    )
    .run(mailbox.lastInsertRowid, hash('synthetic OpenPGP original'))
  return { id: messageRow.lastInsertRowid, mailAccountId }
}

function installOriginal(source: Buffer | undefined) {
  const lock = { release: vi.fn() }
  const transport = {
    connect: vi.fn(),
    close: vi.fn(),
    logout: vi.fn().mockResolvedValue(undefined),
    mailbox: { uidValidity: 1n },
    getMailboxLock: vi.fn().mockResolvedValue(lock),
    fetchOne: vi.fn().mockResolvedValue(source ? { source } : false),
  }
  network.make.mockResolvedValue(transport)
  return transport
}

describe('public keys and on-demand verification', () => {
  it('uses the original read-only, handles missing originals, and rechecks after explicit import/removal', async () => {
    const { id, mailAccountId } = await fixtureMessage()
    const signature = Buffer.from(await detached(body)).toString('base64')
    const keyPart = [
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="alice.asc"',
      '',
      pgpKey.publicKey.armor(),
    ].join(crlf)
    const transport = installOriginal(message(mixed(wrapper(body, signature, 'base64'), keyPart)))
    vi.stubGlobal('defineEventHandler', defineEventHandler)
    vi.stubGlobal('positiveIntegerParam', positiveIntegerParam)
    const route = (await import('../server/api/mail/[id]/openpgp.get')).default
    const event = requestEvent(new Request(`https://test.invalid/api/mail/${id}/openpgp`))
    event.context.params = { id: String(id) }
    expect((await route(event)).parts[0]?.signatures).toMatchObject([{ status: 'unknown' }])
    expect(transport.getMailboxLock).toHaveBeenCalledWith('pgp-fixture', { readOnly: true })
    expect(transport.fetchOne).toHaveBeenCalledWith(
      1,
      { source: { start: 0, maxLength: openPgpSourceLimit + 1 } },
      { uid: true },
    )
    await expect(importMailKeyAttachment(id, '2', 'f'.repeat(40), alice)).rejects.toMatchObject({
      statusCode: 409,
    })
    await importMailKeyAttachment(id, '2', known.fingerprint, alice)
    expect((await inspectMailSignatures(id)).parts[0]?.signatures).toMatchObject([{ status: 'matching' }])
    await setPublicKeyEmails(mailAccountId, known.fingerprint, [bob])
    expect((await inspectMailSignatures(id)).parts[0]?.signatures).toMatchObject([{ status: 'different' }])
    await removePublicKey(mailAccountId, known.fingerprint)
    expect((await inspectMailSignatures(id)).parts[0]?.signatures).toMatchObject([{ status: 'unknown' }])
    transport.fetchOne.mockResolvedValue(false)
    expect(await inspectMailSignatures(id)).toMatchObject({ parts: [], problem: 'unavailable' })
  })

  it('rejects private and mixed armor and isolates key bindings by user and mail account', async () => {
    const first = await testMailAccountId()
    const second = await createMailAccount({
      label: '',
      email: bob,
      host: 'imap.example.invalid',
      user: bob,
      port: 993,
      password: 'synthetic',
      security: 'tls',
    })
    await expect(importPublicKey(first, pgpKey.privateKey.armor(), alice)).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(
      importPublicKey(first, pgpKey.publicKey.armor() + pgpKey.privateKey.armor(), alice),
    ).rejects.toMatchObject({ statusCode: 400 })
    await importPublicKey(first, pgpKey.publicKey.armor(), alice)
    expect((await listPublicKeys(first)).keys).toMatchObject([
      { fingerprint: known.fingerprint, emails: [alice] },
    ])
    expect(await readPublicKeys(second.id)).toEqual([])
    const other = await createTestAccount({
      host: 'imap.example.invalid',
      user: 'other@example.invalid',
      port: 993,
      password: 'synthetic',
    })
    await other.run(async () => {
      expect(await readPublicKeys(first)).toEqual([])
      await expect(removePublicKey(first, known.fingerprint)).rejects.toMatchObject({ statusCode: 404 })
    })
  })
})
