import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../models/User.js';
import Wallet from '../models/Wallet.js';

const createToken = (user) =>
  jwt.sign({ userId: user._id.toString() }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

export const register = async (req, res, next) => {
  const session = await mongoose.startSession();
  let started = false;

  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Name, email, and password are required' });
    }

    session.startTransaction();
    started = true;

    const [user] = await User.create([{ name, email, password }], { session });
    const [wallet] = await Wallet.create([{ userId: user._id }], { session });

    await session.commitTransaction();
    started = false;

    const token = createToken(user);

    return res.status(201).json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
      },
      wallet,
    });
  } catch (err) {
    if (started) {
      await session.abortTransaction().catch(() => {});
    }
    if (err.code === 11000) {
      return res.status(409).json({ message: 'Email already exists' });
    }
    return next(err);
  } finally {
    await session.endSession();
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password');
    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({ message: 'Invalid email or password' });
    }

    const token = createToken(user);

    return res.status(200).json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (err) {
    return next(err);
  }
};
