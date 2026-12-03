import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  WASocket,
  ConnectionState,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import path from 'path';
import fs from 'fs';
import { query, isPostgres } from '../db';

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
  private dbSyncTimer: NodeJS.Timeout | null = null;
  private isSyncingDb: boolean = false;
  private dbRestoreAttempted: boolean = false;
  private authTableEnsured: boolean = false;
  private socketSeq: number = 0;

  constructor() {
    this.sessionDir = path.join(process.cwd(), 'data', 'whatsapp_session');
    if (!fs.existsSync(this.sessionDir)) {
      fs.mkdirSync(this.sessionDir, { recursive: true });
    }
  }

  private async ensureAuthTable(): Promise<void> {
    if (!isPostgres() || this.authTableEnsured) return;
    await query(`
      CREATE TABLE IF NOT EXISTS whatsapp_auth_files (
        file_name VARCHAR(255) PRIMARY KEY,
        content TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);
    this.authTableEnsured = true;
  }

  private formatPhoneDisplay(rawId: string | undefined): string | null {
    if (!rawId) return null;
    const rawDigits = rawId.split(':')[0].split('@')[0].replace(/\D/g, '');
    if (!rawDigits) return null;
    return rawDigits.startsWith('91') && rawDigits.length === 12
      ? `+91 ${rawDigits.slice(2)}`
      : `+${rawDigits}`;
  }

  /**
   * Restores Baileys multi-file auth session from PostgreSQL so Render restarts keep the linked number.
   */
  public async restoreSessionFromDb(): Promise<boolean> {
    this.dbRestoreAttempted = true;
    if (!isPostgres()) return this.hasSavedCredentials();

    try {
      await this.ensureAuthTable();
      const res = await query('SELECT file_name, content FROM whatsapp_auth_files');
      if (!res.rows || res.rows.length === 0) {
        return this.hasSavedCredentials();
      }

      if (!fs.existsSync(this.sessionDir)) {
        fs.mkdirSync(this.sessionDir, { recursive: true });
      }

      for (const row of res.rows) {
        const safeName = path.basename(String(row.file_name || ''));
        if (!safeName) continue;
        fs.writeFileSync(path.join(this.sessionDir, safeName), String(row.content || ''), 'utf8');
      }

      // Populate preview phone/name if creds.json exists
      try {
        const credsPath = path.join(this.sessionDir, 'creds.json');
        if (fs.existsSync(credsPath)) {
          const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
          if (creds?.me?.id) {
            this.connectedPhone = this.formatPhoneDisplay(creds.me.id) || this.connectedPhone;
            this.connectedName = creds.me.name || this.connectedName || 'Connected WhatsApp Account';
          }
        }
      } catch (_) {}

      console.log(`✅ Restored ${res.rows.length} WhatsApp session file(s) from PostgreSQL`);
      return this.hasSavedCredentials();
    } catch (err: any) {
      console.warn('⚠️ Could not restore WhatsApp session from DB:', err?.message || err);
      return this.hasSavedCredentials();
    }
  }

  private scheduleDbSync(): void {
    if (!isPostgres()) return;
    if (this.dbSyncTimer) clearTimeout(this.dbSyncTimer);
    this.dbSyncTimer = setTimeout(() => {
      this.syncSessionToDb().catch((err) => {
        console.warn('WhatsApp DB sync warning:', err?.message || err);
      });
    }, 600);
  }

  public async syncSessionToDb(): Promise<void> {
    if (!isPostgres() || this.isSyncingDb) return;
    if (!fs.existsSync(this.sessionDir)) return;

    this.isSyncingDb = true;
    try {
      await this.ensureAuthTable();
      const entries = fs.readdirSync(this.sessionDir);
      const syncedFiles: string[] = [];

      for (const fileName of entries) {
        const full = path.join(this.sessionDir, fileName);
        try {
          if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
          const content = fs.readFileSync(full, 'utf8');
          await query(
            `INSERT INTO whatsapp_auth_files (file_name, content, updated_at)
             VALUES ($1, $2, CURRENT_TIMESTAMP)
             ON CONFLICT (file_name) DO UPDATE
             SET content = EXCLUDED.content, updated_at = CURRENT_TIMESTAMP`,
            [fileName, content]
          );
          syncedFiles.push(fileName);
        } catch (_) {
          // Ignore transient file deletions (e.g. Baileys rotating tctoken files)
        }
      }

      if (syncedFiles.length > 0) {
        await query('DELETE FROM whatsapp_auth_files WHERE NOT (file_name = ANY($1::text[]))', [syncedFiles]);
      }
    } catch (err: any) {
      console.warn('⚠️ Failed syncing WhatsApp session to PostgreSQL:', err?.message || err);
    } finally {
      this.isSyncingDb = false;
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

  public async connectOrGetQr(forceFresh: boolean = false): Promise<WhatsAppServiceState> {
    if (this.status === 'connected') {
      return this.getState();
    }

    if (!this.dbRestoreAttempted && !this.hasSavedCredentials()) {
      await this.restoreSessionFromDb();
    }

    // If QR is already ready and fresh refresh wasn't requested, return it immediately
    if (!forceFresh && this.status === 'qr_ready' && this.qrCodeDataUrl) {
      return this.getState();
    }

    // Initiate connection if requested or not currently connecting
    if (forceFresh || !this.isConnecting || !this.sock) {
      await this.startSocket(forceFresh || !this.hasSavedCredentials());
    }

    // Wait up to 12 seconds for QR code generation, connection open, or failure
    return new Promise<WhatsAppServiceState>((resolve) => {
      const timeout = setTimeout(() => {
        resolve(this.getState());
      }, 12000);

      const checkInterval = setInterval(() => {
        if (
          this.qrCodeDataUrl ||
          this.status === 'connected' ||
          this.status === 'qr_ready' ||
          (!this.isConnecting && this.status === 'disconnected' && this.lastError)
        ) {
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

    if (!this.dbRestoreAttempted && !this.hasSavedCredentials()) {
      await this.restoreSessionFromDb();
    }

    // Clean up any dead or hanging previous socket (invalidate its seq first so its close event cannot clobber the new socket)
    const mySeq = ++this.socketSeq;
    if (this.sock) {
      const oldSock = this.sock;
      this.sock = null;
      try {
        oldSock.end(undefined);
      } catch (_) {}
    }

    // If user explicitly asked for a fresh QR while disconnected, clear any stale/conflicted saved session
    if (forceFresh) {
      this.connectedPhone = null;
      this.connectedName = null;
      await this.cleanupSession();
    }
    if (mySeq !== this.socketSeq) return;

    this.isConnecting = true;
    this.status = 'connecting';
    this.qrCodeDataUrl = null;
    this.lastError = null;

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir);

      // Mirror signal key writes to PostgreSQL as well
      const origKeysSet = state.keys.set.bind(state.keys);
      state.keys.set = async (data) => {
        await origKeysSet(data);
        this.scheduleDbSync();
      };

      // Fetch latest WhatsApp Web protocol version so WA servers do not reject handshake
      let version: [number, number, number] | undefined;
      try {
        const waVer = await fetchLatestWaWebVersion();
        if (waVer?.version && waVer.isLatest) {
          version = waVer.version;
        }
      } catch (_) {}
      if (!version) {
        try {
          const bVer = await fetchLatestBaileysVersion();
          if (bVer?.version) version = bVer.version;
        } catch (_) {}
      }

      if (mySeq !== this.socketSeq) return;

      const sock = makeWASocket({
        auth: state,
        ...(version ? { version } : {}),
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        connectTimeoutMs: 30000
      });
      this.sock = sock;

      sock.ev.on('creds.update', async () => {
        if (mySeq !== this.socketSeq) return;
        await saveCreds();
        this.scheduleDbSync();
      });

      sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
        if (mySeq !== this.socketSeq || this.sock !== sock) return;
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
          const isRestartRequired = statusCode === DisconnectReason.restartRequired;
          const isReplaced = statusCode === DisconnectReason.connectionReplaced;
          const isQrTimeout = statusCode === 408;

          console.log(`🔌 WhatsApp connection closed. StatusCode: ${statusCode}. LoggedOut: ${isLoggedOut}`);

          if (isLoggedOut || (isQrTimeout && !this.hasSavedCredentials())) {
            this.status = 'disconnected';
            this.connectedPhone = null;
            this.connectedName = null;
            this.qrCodeDataUrl = null;
            await this.cleanupSession();
          } else if (isRestartRequired) {
            this.status = 'connecting';
            setTimeout(() => {
              this.startSocket(false).catch((err) => console.error('Restart-required reconnect error:', err));
            }, 500);
          } else {
            this.status = 'disconnected';
            const errStr = lastDisconnect?.error ? String(lastDisconnect.error) : 'Connection closed';
            this.lastError = statusCode ? `${errStr} (code: ${statusCode})` : errStr;
            // Auto-reconnect on transient drops (not on 440 stream conflict or 405 client error)
            if (this.hasSavedCredentials() && !isLoggedOut && !isReplaced && statusCode !== 405) {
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
            this.connectedPhone = this.formatPhoneDisplay(rawUser.id);
            this.connectedName = rawUser.name || 'Connected WhatsApp Account';
          }
          await this.syncSessionToDb();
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
    this.socketSeq++;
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
      await this.cleanupSession();
    }
  }

  private async cleanupSession(): Promise<void> {
    if (this.dbSyncTimer) {
      clearTimeout(this.dbSyncTimer);
      this.dbSyncTimer = null;
    }
    try {
      if (fs.existsSync(this.sessionDir)) {
        fs.rmSync(this.sessionDir, { recursive: true, force: true });
        fs.mkdirSync(this.sessionDir, { recursive: true });
      }
    } catch (e) {
      console.error('Error cleaning up WhatsApp session directory:', e);
    }
    if (isPostgres()) {
      try {
        await this.ensureAuthTable();
        await query('DELETE FROM whatsapp_auth_files');
      } catch (e) {
        console.warn('Error clearing WhatsApp auth files from DB:', e);
      }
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
