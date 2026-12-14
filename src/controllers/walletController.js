import mongoose from 'mongoose';
import Wallet from '../models/Wallet.js';
import Transaction from '../models/Transaction.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sendExistingResult = (res, existingTx, fromUserId) => {
  if (existingTx.from.toString() !== fromUserId.toString()) {
    return res.status(409).json({ message: 'Idempotency key already used' });
  }

  if (existingTx.status === 'failed') {
    return res.status(400).json({
      message: 'Insufficient balance',
      transaction: existingTx,
    });
  }

  return res.status(200).json({
    message: 'Transfer successful',
    transaction: existingTx,
  });
};

export const getWallet = async (req, res, next) => {
  try {
    const wallet = await Wallet.findOne({ userId: req.user._id }).populate('userId', 'name email');
    if (!wallet) {
      return res.status(404).json({ message: 'Wallet not found' });
    }
    return res.status(200).json({ wallet });
  } catch (err) {
    return next(err);
  }
};

export const deposit = async (req, res, next) => {
  try {
    const { amount } = req.body;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Amount must be a positive number' });
    }

    const wallet = await Wallet.findOneAndUpdate(
      { userId: req.user._id },
      { $inc: { balance: amount } },
      { new: true, runValidators: true }
    );

    if (!wallet) {
      return res.status(404).json({ message: 'Wallet not found' });
    }

    return res.status(200).json({ message: 'Deposit successful', wallet });
  } catch (err) {
    return next(err);
  }
};

export const transfer = async (req, res, next) => {
  const fromUserId = req.user._id;
  const { toUserId, amount } = req.body;
  const rawKey = req.get('Idempotency-Key');

  if (!rawKey || !rawKey.trim()) {
    return res.status(400).json({ message: 'Idempotency-Key header is required' });
  }
  const idempotencyKey = rawKey.trim();

  if (!toUserId || !mongoose.Types.ObjectId.isValid(toUserId)) {
    return res.status(400).json({ message: 'Valid toUserId is required' });
  }

  if (fromUserId.toString() === toUserId.toString()) {
    return res.status(400).json({ message: 'Cannot transfer to yourself' });
  }

  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ message: 'Amount must be a positive number' });
  }

  const maxRetries = 8;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const existing = await Transaction.findOne({ idempotencyKey });
    if (existing) {
      return sendExistingResult(res, existing, fromUserId);
    }

    const session = await mongoose.startSession();
    let started = false;

    try {
      session.startTransaction({
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      });
      started = true;

      const senderWallet = await Wallet.findOneAndUpdate(
        { userId: fromUserId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { new: true, session, runValidators: true }
      );

      if (!senderWallet) {
        const currentWallet = await Wallet.findOne({ userId: fromUserId }).session(session);
        await session.abortTransaction();
        started = false;

        if (!currentWallet) {
          return res.status(404).json({ message: 'Sender wallet not found' });
        }

        try {
          const failedTx = await Transaction.create({
            from: fromUserId,
            to: toUserId,
            amount,
            status: 'failed',
            idempotencyKey,
          });
          return res.status(400).json({
            message: 'Insufficient balance',
            transaction: failedTx,
          });
        } catch (saveErr) {
          if (saveErr.code === 11000) {
            const dupTx = await Transaction.findOne({ idempotencyKey });
            if (dupTx) return sendExistingResult(res, dupTx, fromUserId);
          }
          throw saveErr;
        }
      }

      const recipientWallet = await Wallet.findOneAndUpdate(
        { userId: toUserId },
        { $inc: { balance: amount } },
        { new: true, session, runValidators: true }
      );

      if (!recipientWallet) {
        await session.abortTransaction();
        started = false;
        return res.status(404).json({ message: 'Recipient wallet not found' });
      }

      const [transaction] = await Transaction.create(
        [
          {
            from: fromUserId,
            to: toUserId,
            amount,
            status: 'success',
            idempotencyKey,
          },
        ],
        { session }
      );

      await session.commitTransaction();
      started = false;

      return res.status(200).json({
        message: 'Transfer successful',
        transaction,
      });
    } catch (err) {
      if (started) {
        await session.abortTransaction().catch(() => {});
        started = false;
      }

      if (err?.code === 11000) {
        const dupTx = await Transaction.findOne({ idempotencyKey });
        if (dupTx) return sendExistingResult(res, dupTx, fromUserId);
        if (attempt < maxRetries) {
          await wait(25 * attempt);
          continue;
        }
      }

      const isTransient =
        typeof err?.hasErrorLabel === 'function' &&
        (err.hasErrorLabel('TransientTransactionError') ||
          err.hasErrorLabel('UnknownTransactionCommitResult'));

      if (isTransient && attempt < maxRetries) {
        await wait(25 * attempt + Math.floor(Math.random() * 25));
        continue;
      }

      return next(err);
    } finally {
      await session.endSession();
    }
  }

  return res.status(503).json({ message: 'Please retry the transfer' });
};

export const getTransactions = async (req, res, next) => {
  try {
    const transactions = await Transaction.find({
      $or: [{ from: req.user._id }, { to: req.user._id }],
    })
      .sort({ createdAt: -1 })
      .populate('from', 'name email')
      .populate('to', 'name email');

    return res.status(200).json({ transactions });
  } catch (err) {
    return next(err);
  }
};
