import { Router } from 'express';
import { authenticateAccount } from '../middleware/auth.js';
import {
  checkSubscription,
  createOrder,
  getCheckout,
  verifyCheckout,
} from '../controllers/subscriptionController.js';

const router = Router();
router.post('/order', authenticateAccount, createOrder);
router.post('/check', authenticateAccount, checkSubscription);
router.post('/checkout', getCheckout);
router.post('/verify', verifyCheckout);

export default router;
