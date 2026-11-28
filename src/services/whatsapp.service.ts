import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  WASocket,
  ConnectionState
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import path from 'path';
import fs from 'fs';

export type WhatsAppStatus = 'disconnected' | 'connecting' | 'qr_ready' | 'connected';

export interface WhatsAppServiceState {
  status: WhatsAppStatus;
  qrCodeDataUrl: string | null;
  connectedPhone: string | null;
  connectedName: string | null;
  lastError: string | null;
  updatedAt: string;
}

class WhatsAppService {
  private sock: WASocket | null = null;
  private status: WhatsAppStatus = 'disconnected';
  private qrCodeDataUrl: string | null = null;
  private connectedPhone: string | null = null;
  private connectedName: string | null = null;
  private lastError: string | null = null;
  private sessionDir: string;
  private isConnecting: boolean = false;

  constructor() {
    this.sessionDir = path.join(process.cwd(), 'data', 'whatsapp_session');
    if (!fs.existsSync(this.sessionDir)) {
      fs.mkdirSync(this.sessionDir, { recursive: true });
    }
  }

  public hasSavedCredentials(): boolean {
    try {
      const credsFile = path.join(this.sessionDir, 'creds.json');
      if (!fs.existsSync(credsFile)) return false;
      const data = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
      return !!(data && data.me && data.me.id);
    } catch {
      return false;
    }
  }

  public getState(): WhatsAppServiceState {
    return {
      status: this.status,
      qrCodeDataUrl: this.qrCodeDataUrl,
      connectedPhone: this.connectedPhone,
      connectedName: this.connectedName,
      lastError: this.lastError,
      updatedAt: new Date().toISOString()
    };
  }

  public async connectOrGetQr(): Promise<WhatsAppServiceState> {
    if (this.status === 'connected') {
      return this.getState();
    }

    // If QR is already ready and available, return it immediately
    if (this.status === 'qr_ready' && this.qrCodeDataUrl) {
      return this.getState();
    }

    // If not currently connecting, initiate fresh connection
    if (!this.isConnecting || !this.sock) {
      await this.startSocket(true);
    }

    // Wait up to 10 seconds for QR code generation
    return new Promise<WhatsAppServiceState>((resolve) => {
      const timeout = setTimeout(() => {
        resolve(this.getState());
      }, 10000);

      const checkInterval = setInterval(() => {
        if (this.qrCodeDataUrl || this.status === 'connected' || this.status === 'qr_ready') {
          clearInterval(checkInterval);
          clearTimeout(timeout);
          resolve(this.getState());
        }
      }, 200);
    });
  }

  public async startSocket(forceFresh: boolean = false): Promise<void> {
    if (!forceFresh && this.sock && this.status === 'connected') {
      return;
    }

    // Clean up any dead or hanging previous socket
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch (_) {}
      this.sock = null;
    }

    // If requesting fresh QR code and not currently connected, ensure clean session
    if (forceFresh && !this.hasSavedCredentials()) {
      this.cleanupSession();
    }

    this.isConnecting = true;
    this.status = 'connecting';
    this.qrCodeDataUrl = null;
    this.lastError = null;

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir);

      this.sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['IPC Horeb Church Accounts', 'Chrome', '120.0.0']
      });

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrCodeDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
            this.status = 'qr_ready';
            this.isConnecting = false;
            console.log('📱 WhatsApp QR code ready for scanning');
          } catch (qrErr: any) {
            console.error('Failed to generate QR Data URL:', qrErr);
          }
        }

        if (connection === 'close') {
          this.isConnecting = false;
          const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;
          const isQrTimeout = statusCode === 408;

          console.log(`🔌 WhatsApp connection closed. StatusCode: ${statusCode}. LoggedOut: ${isLoggedOut}`);

          if (isLoggedOut || isQrTimeout) {
            this.status = 'disconnected';
            this.connectedPhone = null;
            this.connectedName = null;
            this.qrCodeDataUrl = null;
            this.cleanupSession();
          } else {
            this.status = 'disconnected';
            this.lastError = lastDisconnect?.error ? String(lastDisconnect.error) : 'Connection closed';
            // Only auto-reconnect if we were previously authenticated with a phone
            if (this.hasSavedCredentials() && !isLoggedOut) {
              setTimeout(() => {
                this.startSocket(false).catch((err) => console.error('Auto-reconnect error:', err));
              }, 4000);
            }
          }
        } else if (connection === 'open') {
          this.isConnecting = false;
          this.status = 'connected';
          this.qrCodeDataUrl = null;
          this.lastError = null;

          const rawUser = this.sock?.user;
          if (rawUser && rawUser.id) {
            const rawDigits = rawUser.id.split(':')[0].split('@')[0];
            this.connectedPhone = rawDigits.startsWith('91') && rawDigits.length === 12
              ? `+91 ${rawDigits.slice(2)}`
              : `+${rawDigits}`;
            this.connectedName = rawUser.name || 'Connected WhatsApp Account';
          }
          console.log(`✅ WhatsApp successfully connected as ${this.connectedPhone}`);
        }
      });
    } catch (err: any) {
      this.isConnecting = false;
      this.status = 'disconnected';
      this.lastError = err?.message || String(err);
      console.error('Error starting WhatsApp client:', err);
    }
  }

  public async initialize(): Promise<void> {
    await this.startSocket(false);
  }

  public async logout(): Promise<void> {
    try {
      if (this.sock) {
        try {
          await this.sock.logout();
        } catch (e) {
          // ignore if already disconnected
        }
        this.sock = null;
      }
    } finally {
      this.status = 'disconnected';
      this.qrCodeDataUrl = null;
      this.connectedPhone = null;
      this.connectedName = null;
      this.lastError = null;
      this.isConnecting = false;
      this.cleanupSession();
    }
  }

  private cleanupSession(): void {
    try {
      if (fs.existsSync(this.sessionDir)) {
        fs.rmSync(this.sessionDir, { recursive: true, force: true });
        fs.mkdirSync(this.sessionDir, { recursive: true });
      }
    } catch (e) {
      console.error('Error cleaning up WhatsApp session directory:', e);
    }
  }

  public formatJid(phone: string): string {
    let digits = String(phone).replace(/\D/g, '');
    if (digits.length === 10) {
      digits = '91' + digits;
    } else if (digits.length === 11 && digits.startsWith('0')) {
      digits = '91' + digits.substring(1);
    }
    return `${digits}@s.whatsapp.net`;
  }

  public async sendImage(
    targetPhone: string,
    imageInput: Buffer | string,
    caption: string = '',
    fileName: string = 'Receipt.png'
  ): Promise<{ success: boolean; messageId?: string }> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected. Please connect WhatsApp in Settings -> WhatsApp Automation first.');
    }

    const jid = this.formatJid(targetPhone);
    let imageBuffer: Buffer;

    if (Buffer.isBuffer(imageInput)) {
      imageBuffer = imageInput;
    } else if (typeof imageInput === 'string') {
      // Could be data:image/png;base64,... or raw base64
      const base64Data = imageInput.includes('base64,')
        ? imageInput.split('base64,')[1]
        : imageInput;
      imageBuffer = Buffer.from(base64Data, 'base64');
    } else {
      throw new Error('Invalid image input format');
    }

    const messageResult = await this.sock.sendMessage(jid, {
      image: imageBuffer,
      caption: caption,
      mimetype: 'image/png',
      fileName: fileName
    });

    return {
      success: true,
      messageId: messageResult?.key?.id || undefined
    };
  }

  public async sendTextMessage(
    targetPhone: string,
    text: string
  ): Promise<{ success: boolean; messageId?: string }> {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected. Please connect WhatsApp in Settings -> WhatsApp Automation first.');
    }

    const jid = this.formatJid(targetPhone);
    const messageResult = await this.sock.sendMessage(jid, { text });

    return {
      success: true,
      messageId: messageResult?.key?.id || undefined
    };
  }
}

export const whatsappService = new WhatsAppService();
