import 'dotenv/config';
import { connectDB, disconnectDB } from './config/db.js';
import User from './models/User.js';
import Wallet from './models/Wallet.js';

const users = [
  { name: 'Alice', email: 'alice@example.com', password: 'password123', balance: 1000 },
  { name: 'Bob', email: 'bob@example.com', password: 'password123', balance: 500 },
];

const seed = async () => {
  try {
    await connectDB(process.env.MONGODB_URI);

    for (const item of users) {
      let user = await User.findOne({ email: item.email });
      if (!user) {
        user = await User.create({
          name: item.name,
          email: item.email,
          password: item.password,
        });
      }

      const wallet = await Wallet.findOneAndUpdate(
        { userId: user._id },
        { $set: { balance: item.balance } },
        { upsert: true, new: true }
      );

      console.log(`${user.name}: userId=${user._id}, balance=${wallet.balance}`);
    }
  } finally {
    await disconnectDB();
  }
};

seed().catch((err) => {
  console.error(err);
  process.exit(1);
});
