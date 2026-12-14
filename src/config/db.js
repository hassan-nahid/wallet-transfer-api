import mongoose from 'mongoose';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';
import Transaction from '../models/Transaction.js';

export const connectDB = async (uri = process.env.MONGODB_URI) => {
  if (!uri) {
    throw new Error('MONGODB_URI is required');
  }
  await mongoose.connect(uri);
  await Promise.all([
    User.createCollection().catch(() => {}),
    Wallet.createCollection().catch(() => {}),
    Transaction.createCollection().catch(() => {}),
  ]);
  await Promise.all([User.init(), Wallet.init(), Transaction.init()]);
};

export const disconnectDB = async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
};
