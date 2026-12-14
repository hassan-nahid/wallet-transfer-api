import { Router } from 'express';
import { protect } from '../middleware/auth.js';
import {
  getWallet,
  deposit,
  transfer,
  getTransactions,
} from '../controllers/walletController.js';

const router = Router();

router.use(protect);

router.get('/', getWallet);
router.post('/deposit', deposit);
router.post('/transfer', transfer);
router.get('/transactions', getTransactions);

export default router;
