import { Router, Request, Response } from 'express';
import { whatsappService } from '../services/whatsapp.service';
import { optionalAuth } from '../middleware/auth';

const router = Router();

// GET/ALL /api/whatsapp/status
// Check current connection status, QR code if waiting, or connected user details
router.all('/status', optionalAuth, async (req: Request, res: Response) => {
  try {
    const state = whatsappService.getState();
    return res.json({ success: true, ...state });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Error checking WhatsApp status' });
  }
});

// POST/ALL /api/whatsapp/connect
// Initiates WhatsApp connection and generates QR code if needed
router.all('/connect', optionalAuth, async (req: Request, res: Response) => {
  try {
    const forceFresh = req.query.fresh === '1' || req.body?.fresh === true;
    const state = await whatsappService.connectOrGetQr(forceFresh);
    return res.json({ success: true, ...state });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to start WhatsApp connection' });
  }
});

// POST/ALL /api/whatsapp/disconnect
// Logs out and clears the stored session
router.all('/disconnect', optionalAuth, async (req: Request, res: Response) => {
  try {
    await whatsappService.logout();
    const state = whatsappService.getState();
    return res.json({ success: true, message: 'WhatsApp session disconnected successfully', ...state });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: err?.message || 'Failed to disconnect WhatsApp' });
  }
});

// POST /api/whatsapp/send-image
// Direct 1-click send of receipt / voucher image to target phone number
router.post('/send-image', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { phone, imageBase64, caption = '', fileName = 'Receipt.png' } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, message: 'Target phone number is required' });
    }
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Image data (Base64) is required' });
    }

    const state = whatsappService.getState();
    if (state.status !== 'connected') {
      return res.status(400).json({
        success: false,
        code: 'NOT_CONNECTED',
        message: 'WhatsApp Web is not connected. Please go to Settings -> WhatsApp Automation to link your WhatsApp.'
      });
    }

    const result = await whatsappService.sendImage(phone, imageBase64, caption, fileName);
    return res.json({
      success: true,
      message: 'Receipt sent successfully via WhatsApp!',
      messageId: result.messageId
    });
  } catch (err: any) {
    console.error('Error sending WhatsApp image:', err);
    return res.status(500).json({
      success: false,
      message: err?.message || 'Failed to send image via WhatsApp'
    });
  }
});

// POST /api/whatsapp/send-text
router.post('/send-text', optionalAuth, async (req: Request, res: Response) => {
  try {
    const { phone, text } = req.body;
    if (!phone || !text) {
      return res.status(400).json({ success: false, message: 'Phone and text are required' });
    }

    const state = whatsappService.getState();
    if (state.status !== 'connected') {
      return res.status(400).json({
        success: false,
        code: 'NOT_CONNECTED',
        message: 'WhatsApp Web is not connected.'
      });
    }

    const result = await whatsappService.sendTextMessage(phone, text);
    return res.json({
      success: true,
      message: 'Text message sent successfully via WhatsApp!',
      messageId: result.messageId
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      message: err?.message || 'Failed to send text via WhatsApp'
    });
  }
});

export default router;
