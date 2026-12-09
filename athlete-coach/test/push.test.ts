import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { Agent, createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import * as webpush from 'web-push';
import { isAllowedPushEndpoint, WebPushSender } from '../src/push.ts';

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, len: number) => {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);
};

test('WebPushSender sends a VAPID-signed, aes128gcm-encrypted message a browser can decrypt', async () => {
  // The browser side of a subscription.
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const authSecret = randomBytes(16);

  let received: { headers: Record<string, unknown>; body: Buffer } | undefined;
  const dir = mkdtempSync(join(tmpdir(), 'push-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', '/CN=localhost', '-days', '1',
    '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
  const tls = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  const server = createServer(tls, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received = { headers: req.headers, body: Buffer.concat(chunks) };
      res.writeHead(201).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, r));
  const endpoint = `https://127.0.0.1:${(server.address() as AddressInfo).port}/push/abc`;
  const vapid = { ...webpush.generateVAPIDKeys(), subject: 'mailto:test@example.com' };
  const sender = new WebPushSender(vapid, new Agent({ ca: tls.cert, checkServerIdentity: () => undefined }));

  const result = await sender.send(
    { endpoint, athleteId: 'a', createdAt: '', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') } },
    JSON.stringify({ title: 'Workout finished' }),
  );
  server.close();
  assert.equal(result, 'ok');
  assert.equal(received!.headers['content-encoding'], 'aes128gcm');
  assert.match(String(received!.headers.authorization), new RegExp(`^vapid t=.+, k=${vapid.publicKey}$`));

  // RFC 8291 decryption, as the browser would do it.
  const body = received!.body;
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const serverPub = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const shared = ua.computeSecret(serverPub);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), serverPub]);
  const ikm = hkdf(authSecret, shared, keyInfo, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  assert.deepEqual(JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString()), { title: 'Workout finished' });
});

test('push endpoint allowlist', () => {
  assert.ok(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/x'));
  assert.ok(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'));
  assert.ok(isAllowedPushEndpoint('https://web.push.apple.com/QG...'));
  assert.ok(!isAllowedPushEndpoint('https://localhost/x'));
  assert.ok(!isAllowedPushEndpoint('https://fcm.googleapis.com.evil.com/x'));
});
