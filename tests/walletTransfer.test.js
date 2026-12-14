import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import request from 'supertest';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import User from '../src/models/User.js';
import Wallet from '../src/models/Wallet.js';
import Transaction from '../src/models/Transaction.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let mongodProc = null;
let tempDir = null;

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForPort = async (port, proc, timeoutMs = 15000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`mongod exited with code ${proc.exitCode}`);
    }
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port }, () => {
          socket.end();
          resolve();
        });
        socket.on('error', reject);
      });
      return;
    } catch {
      await sleep(150);
    }
  }
  throw new Error(`Timed out waiting for MongoDB on port ${port}`);
};

const startReplicaSet = async () => {
  const port = await getFreePort();
  tempDir = path.join(__dirname, '..', '.tmp-mongo', `rs-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });

  mongodProc = spawn(
    'mongod',
    ['--replSet', 'rs0', '--port', String(port), '--bind_ip', '127.0.0.1', '--dbpath', tempDir, '--quiet'],
    { stdio: 'ignore' }
  );

  await waitForPort(port, mongodProc);

  const directUri = `mongodb://127.0.0.1:${port}/wallet_transfer_test?directConnection=true`;
  await mongoose.connect(directUri);

  const admin = mongoose.connection.db.admin();
  await admin.command({
    replSetInitiate: {
      _id: 'rs0',
      members: [{ _id: 0, host: `127.0.0.1:${port}` }],
    },
  });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const status = await admin.command({ hello: 1 });
    if (status.isWritablePrimary) break;
    await sleep(150);
  }

  await mongoose.disconnect();
  return `mongodb://127.0.0.1:${port}/wallet_transfer_test?replicaSet=rs0&directConnection=true`;
};

const stopReplicaSet = async () => {
  if (mongodProc) {
    mongodProc.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (mongodProc) mongodProc.kill('SIGKILL');
        resolve();
      }, 5000);
      mongodProc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    mongodProc = null;
  }

  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    tempDir = null;
  }
};

const registerUser = async ({ name, email, password = 'password123', balance = 0 }) => {
  const res = await request(app)
    .post('/api/auth/register')
    .send({ name, email, password })
    .expect(201);

  if (balance > 0) {
    await request(app)
      .post('/api/wallet/deposit')
      .set('Authorization', `Bearer ${res.body.token}`)
      .send({ amount: balance })
      .expect(200);
  }

  return { token: res.body.token, userId: res.body.user.id };
};

describe('Wallet Transfer API', () => {
  before(async () => {
    const uri = process.env.MONGODB_TEST_URI || (await startReplicaSet());
    await connectDB(uri);
  });

  after(async () => {
    await disconnectDB();
    await stopReplicaSet();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Wallet.deleteMany({}),
      Transaction.deleteMany({}),
    ]);
  });

  it('enforces Wallet schema rules', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com' });
    const wallet = await Wallet.findOne({ userId: alice.userId }).populate('userId');

    assert.equal(wallet.balance, 0);
    assert.equal(wallet.userId.email, 'alice@test.com');
    assert.ok(wallet.createdAt instanceof Date);
    assert.ok(wallet.updatedAt instanceof Date);

    await assert.rejects(
      () => Wallet.create({ userId: alice.userId, balance: 10 }),
      (err) => err.code === 11000
    );

    await assert.rejects(
      () => Wallet.findOneAndUpdate({ userId: alice.userId }, { balance: -1 }, { runValidators: true }),
      (err) => err.name === 'ValidationError'
    );
  });

  it('enforces Transaction schema rules', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com' });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com' });

    await assert.rejects(
      () =>
        Transaction.create({
          from: alice.userId,
          to: bob.userId,
          amount: 50,
          status: 'pending',
          idempotencyKey: 'bad-status-1',
        }),
      (err) => err.name === 'ValidationError'
    );

    await Transaction.create({
      from: alice.userId,
      to: bob.userId,
      amount: 50,
      status: 'success',
      idempotencyKey: 'dup-key-1',
    });

    await assert.rejects(
      () =>
        Transaction.create({
          from: alice.userId,
          to: bob.userId,
          amount: 50,
          status: 'success',
          idempotencyKey: 'dup-key-1',
        }),
      (err) => err.code === 11000
    );
  });

  it('transfers funds atomically between wallets', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 500 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 200 });

    const res = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'tx-1')
      .send({ toUserId: bob.userId, amount: 150 })
      .expect(200);

    assert.equal(res.body.transaction.status, 'success');
    assert.equal(res.body.transaction.amount, 150);

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    const bobWallet = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceWallet.balance, 350);
    assert.equal(bobWallet.balance, 350);

    const history = await request(app)
      .get('/api/wallet/transactions')
      .set('Authorization', `Bearer ${bob.token}`)
      .expect(200);
    assert.equal(history.body.transactions.length, 1);
  });

  it('returns 400 if balance is not enough and records failed transaction', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 100 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 50 });

    const res = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'tx-low-bal')
      .send({ toUserId: bob.userId, amount: 250 })
      .expect(400);

    assert.equal(res.body.message, 'Insufficient balance');
    assert.equal(res.body.transaction.status, 'failed');

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    const bobWallet = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceWallet.balance, 100);
    assert.equal(bobWallet.balance, 50);
  });

  it('rolls back sender debit if recipient wallet does not exist', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 500 });
    const missingUserId = new mongoose.Types.ObjectId().toString();

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'tx-no-recipient')
      .send({ toUserId: missingUserId, amount: 200 })
      .expect(404);

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    assert.equal(aliceWallet.balance, 500);
  });

  it('rolls back both debit and credit on error before commit', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 400 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 100 });

    const originalCreate = Transaction.create.bind(Transaction);
    Transaction.create = async () => {
      throw new Error('DB write error');
    };

    try {
      await request(app)
        .post('/api/wallet/transfer')
        .set('Authorization', `Bearer ${alice.token}`)
        .set('Idempotency-Key', 'tx-crash-1')
        .send({ toUserId: bob.userId, amount: 120 })
        .expect(500);
    } finally {
      Transaction.create = originalCreate;
    }

    const aliceAfterCrash = await Wallet.findOne({ userId: alice.userId });
    const bobAfterCrash = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceAfterCrash.balance, 400);
    assert.equal(bobAfterCrash.balance, 100);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'tx-crash-1')
      .send({ toUserId: bob.userId, amount: 120 })
      .expect(200);

    const aliceAfterRetry = await Wallet.findOne({ userId: alice.userId });
    const bobAfterRetry = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceAfterRetry.balance, 280);
    assert.equal(bobAfterRetry.balance, 220);
  });

  it('returns first result without transferring twice for same Idempotency-Key', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 500 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 100 });

    const first = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'idem-1')
      .send({ toUserId: bob.userId, amount: 75 })
      .expect(200);

    const second = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'idem-1')
      .send({ toUserId: bob.userId, amount: 75 })
      .expect(200);

    assert.deepEqual(second.body, first.body);

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    const bobWallet = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceWallet.balance, 425);
    assert.equal(bobWallet.balance, 175);
    assert.equal(await Transaction.countDocuments({ idempotencyKey: 'idem-1' }), 1);
  });

  it('handles concurrent duplicate Idempotency-Key requests once', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 1000 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 0 });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post('/api/wallet/transfer')
          .set('Authorization', `Bearer ${alice.token}`)
          .set('Idempotency-Key', 'idem-race-1')
          .send({ toUserId: bob.userId, amount: 100 })
      )
    );

    const txIds = new Set(responses.map((r) => r.body.transaction._id));
    assert.equal(txIds.size, 1);
    for (const r of responses) {
      assert.equal(r.status, 200);
    }

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    const bobWallet = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceWallet.balance, 900);
    assert.equal(bobWallet.balance, 100);
  });

  it('replays original 400 failed transfer even after depositing later', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 50 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 100 });

    const first = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'idem-fail-1')
      .send({ toUserId: bob.userId, amount: 200 })
      .expect(400);

    await request(app)
      .post('/api/wallet/deposit')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ amount: 500 })
      .expect(200);

    const replay = await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'idem-fail-1')
      .send({ toUserId: bob.userId, amount: 200 })
      .expect(400);

    assert.equal(replay.body.transaction._id, first.body.transaction._id);
    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    assert.equal(aliceWallet.balance, 550);
  });

  it('rejects another user using an existing Idempotency-Key', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 500 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 500 });

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'shared-key')
      .send({ toUserId: bob.userId, amount: 50 })
      .expect(200);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${bob.token}`)
      .set('Idempotency-Key', 'shared-key')
      .send({ toUserId: alice.userId, amount: 50 })
      .expect(409);
  });

  it('prevents double-spend on concurrent transfers with different keys', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 100 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 0 });

    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/wallet/transfer')
        .set('Authorization', `Bearer ${alice.token}`)
        .set('Idempotency-Key', 'ds-1')
        .send({ toUserId: bob.userId, amount: 80 }),
      request(app)
        .post('/api/wallet/transfer')
        .set('Authorization', `Bearer ${alice.token}`)
        .set('Idempotency-Key', 'ds-2')
        .send({ toUserId: bob.userId, amount: 80 }),
    ]);

    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 400]);

    const aliceWallet = await Wallet.findOne({ userId: alice.userId });
    const bobWallet = await Wallet.findOne({ userId: bob.userId });
    assert.equal(aliceWallet.balance, 20);
    assert.equal(bobWallet.balance, 80);
  });

  it('validates auth, headers, and request body', async () => {
    const alice = await registerUser({ name: 'Alice', email: 'alice@test.com', balance: 200 });
    const bob = await registerUser({ name: 'Bob', email: 'bob@test.com', balance: 0 });

    await request(app)
      .post('/api/wallet/transfer')
      .set('Idempotency-Key', 'v-1')
      .send({ toUserId: bob.userId, amount: 10 })
      .expect(401);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ toUserId: bob.userId, amount: 10 })
      .expect(400);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'v-2')
      .send({ toUserId: bob.userId, amount: 0 })
      .expect(400);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'v-3')
      .send({ toUserId: alice.userId, amount: 10 })
      .expect(400);

    await request(app)
      .post('/api/wallet/transfer')
      .set('Authorization', `Bearer ${alice.token}`)
      .set('Idempotency-Key', 'v-4')
      .send({ toUserId: 'invalid-id', amount: 10 })
      .expect(400);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alice@test.com', password: 'password123' })
      .expect(200);

    const walletRes = await request(app)
      .get('/api/wallet')
      .set('Authorization', `Bearer ${loginRes.body.token}`)
      .expect(200);

    assert.equal(walletRes.body.wallet.balance, 200);
  });
});
