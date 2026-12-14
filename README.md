# Wallet Transfer API

Wallet transfer API built with Node.js, Express, and MongoDB (Mongoose) using MongoDB transactions and `Idempotency-Key` support.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Create a `.env` file in the root directory (or copy `.env.example`).

   **Option A: MongoDB Atlas** (replica set is enabled by default)
   ```env
   PORT=3000
   MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/wallet_transfer_db?retryWrites=true&w=majority
   JWT_SECRET=your_jwt_secret
   JWT_EXPIRES_IN=7d
   ```

   **Option B: Local Single-Node Replica Set**
   ```env
   PORT=3000
   MONGODB_URI=mongodb://127.0.0.1:27017/wallet_transfer_db?replicaSet=rs0&directConnection=true
   JWT_SECRET=your_jwt_secret
   JWT_EXPIRES_IN=7d
   ```

   Start the local replica set with Docker:
   ```bash
   docker compose up -d
   ```

   Or with a local `mongod` installation:
   ```bash
   mongod --replSet rs0 --port 27017 --dbpath ./mongo-rs0
   mongosh --eval "rs.initiate({_id:'rs0', members:[{_id:0, host:'127.0.0.1:27017'}]})"
   ```

3. Start the server:
   ```bash
   npm start
   ```

Optional seed script (creates Alice with 1000 and Bob with 500):
```bash
npm run seed
```

## Endpoints

- `POST /api/auth/register` - create user and wallet (balance 0)
- `POST /api/auth/login` - login and get JWT token
- `GET /api/wallet` - get current user's wallet
- `POST /api/wallet/deposit` - add balance (`{ "amount": 500 }`)
- `POST /api/wallet/transfer` - transfer funds (`{ "toUserId": "...", "amount": 100 }` + `Idempotency-Key` header)
- `GET /api/wallet/transactions` - list user's transactions

## Transfer Example

```bash
curl -X POST http://localhost:3000/api/wallet/transfer \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Idempotency-Key: transfer-001" \
  -d '{"toUserId": "<BOB_USER_ID>", "amount": 100}'
```

Sending the same `Idempotency-Key` again returns the original transaction without debiting twice. If the sender's balance is not enough, the API returns `400` and rolls back the transaction.

## Postman Collection

Import `postman_collection.json` into Postman to test all endpoints. Registering or logging in automatically saves `aliceToken`, `bobToken`, `aliceId`, and `bobId` in the collection variables.

## Tests

```bash
npm test
```

Or against an existing replica set:
```bash
MONGODB_TEST_URI="mongodb://127.0.0.1:27017/wallet_transfer_test?replicaSet=rs0&directConnection=true" npm test
```
