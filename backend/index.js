const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const cron = require('node-cron');
const fs = require('fs-extra');
const path = require('path');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const updater = require('./updater');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;

const SESSION_COOKIE = 'backupper_session';
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 giorni
const MIN_PASSWORD_LENGTH = 8;
const BCRYPT_ROUNDS = 12;

const APP_ROUTE_SEGMENTS = new Set([
  'api',
  'static',
  'favicon.ico',
  'logo.svg',
  'asset-manifest.json',
  'manifest.json',
  'robots.txt',
  'connections',
  'scheduled-backups',
  'backup-files',
  'security'
]);

function normalizeBasePath(value) {
  if (!value || typeof value !== 'string') {
    return '';
  }
  let base = value.trim();
  if (!base || base === '/') {
    return '';
  }
  if (!base.startsWith('/')) {
    base = `/${base}`;
  }
  return base.replace(/\/+$/, '');
}

const CONFIGURED_BASE_PATH = normalizeBasePath(process.env.BASE_PATH || '');

function detectBasePath(req) {
  if (CONFIGURED_BASE_PATH) {
    return CONFIGURED_BASE_PATH;
  }

  const forwarded = normalizeBasePath(req.headers['x-forwarded-prefix']);
  if (forwarded) {
    return forwarded;
  }

  const pathname = String(req.originalUrl || req.url || '/').split('?')[0];
  const first = pathname.split('/').filter(Boolean)[0];
  if (!first || APP_ROUTE_SEGMENTS.has(first) || first.includes('.')) {
    return '';
  }
  return `/${first}`;
}

// Supporta il reverse proxy su sottopercorso, es. /backupper/
app.use((req, res, next) => {
  const base = detectBasePath(req);
  req.backupperBase = base;
  if (base) {
    const url = req.url || '/';
    if (url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`)) {
      req.url = url.slice(base.length) || '/';
    }
  }
  next();
});

// Middleware
app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(cookieParser());

// Storage per connessioni, backup schedulati e impostazioni
let connections = [];
let scheduledBackups = [];
const cronTasks = new Map();
let settings = {
  retentionDays: 0, // giorni di conservazione (0 = disabilitata)
  passwordHash: null,
  sessionSecret: null
};

// Directory per i backup, dati e log
const backupDir = path.join(__dirname, 'backups');
const dataDir = path.join(__dirname, 'data');
const logsDir = path.join(__dirname, '..', 'logs');
const logFile = path.join(logsDir, 'backupper.log');
fs.ensureDirSync(backupDir);
fs.ensureDirSync(dataDir);
fs.ensureDirSync(logsDir);

function log(level, message, details) {
  const ts = new Date().toISOString();
  const detailStr = details !== undefined
    ? ` ${typeof details === 'string' ? details : JSON.stringify(details)}`
    : '';
  const line = `[${ts}] [${level}] ${message}${detailStr}`;
  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }
  try {
    fs.appendFileSync(logFile, line + '\n');
  } catch (err) {
    console.error('Impossibile scrivere sul file di log:', err.message);
  }
}

// File per salvare le connessioni
const connectionsFile = path.join(dataDir, 'connections.json');
const scheduledBackupsFile = path.join(dataDir, 'scheduled_backups.json');
const settingsFile = path.join(dataDir, 'settings.json');

function normalizeRetentionDays(value, fallback = 0) {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 0) {
    return fallback;
  }
  return days;
}

function normalizeRetentionMode(value) {
  return value === 'count' ? 'count' : 'days';
}

// MySQL 8 usa caching_sha2_password: senza TLS il client deve poter recuperare la chiave RSA.
function buildMysqlConfig({ host, port, user, password, database } = {}) {
  const config = {
    host,
    port: parseInt(port, 10) || 3306,
    user,
    password,
    allowPublicKeyRetrieval: true
  };
  if (database) {
    config.database = database;
  }
  return config;
}

function getRetentionPolicy(job) {
  if (!job) {
    return { mode: 'days', value: 0 };
  }
  const mode = normalizeRetentionMode(job.retentionMode);
  const rawValue = job.retentionValue !== undefined
    ? job.retentionValue
    : job.retentionDays;
  return {
    mode,
    value: normalizeRetentionDays(rawValue, 0)
  };
}

function normalizeScheduledRetention(job, fallbackDays = 0) {
  if (job.retentionMode === undefined && job.retentionValue === undefined) {
    return {
      ...job,
      retentionMode: 'days',
      retentionValue: normalizeRetentionDays(job.retentionDays, fallbackDays)
    };
  }
  return {
    ...job,
    retentionMode: normalizeRetentionMode(job.retentionMode),
    retentionValue: normalizeRetentionDays(
      job.retentionValue !== undefined ? job.retentionValue : job.retentionDays,
      0
    )
  };
}

// Carica le connessioni salvate
function loadConnections() {
  try {
    if (fs.existsSync(connectionsFile)) {
      const data = fs.readFileSync(connectionsFile, 'utf8');
      connections = JSON.parse(data);
      console.log(`Caricate ${connections.length} connessioni`);
    }
  } catch (error) {
    console.error('Errore nel caricamento delle connessioni:', error);
  }
}

// Salva le connessioni
function saveConnections() {
  try {
    fs.writeFileSync(connectionsFile, JSON.stringify(connections, null, 2));
    // Rimuoviamo il log per evitare troppi messaggi
  } catch (error) {
    console.error('Errore nel salvataggio delle connessioni:', error);
  }
}

// Carica i backup schedulati salvati
function loadScheduledBackups() {
  try {
    if (fs.existsSync(scheduledBackupsFile)) {
      const data = fs.readFileSync(scheduledBackupsFile, 'utf8');
      scheduledBackups = JSON.parse(data);

      // Migra retention da connessione/globale → per operazione schedulata
      const globalRetention = normalizeRetentionDays(settings.retentionDays, 0);
      let migrated = false;
      scheduledBackups = scheduledBackups.map((job) => {
        if (job.retentionMode === undefined || job.retentionValue === undefined) {
          const connection = connections.find((c) => c.id === job.connectionId);
          migrated = true;
          return normalizeScheduledRetention(
            {
              ...job,
              retentionDays: job.retentionDays !== undefined
                ? job.retentionDays
                : connection?.retentionDays
            },
            globalRetention
          );
        }
        return normalizeScheduledRetention(job, 0);
      });
      if (migrated) {
        saveScheduledBackups();
        console.log('Migrata retention sulle operazioni schedulate');
      }

      console.log(`Caricati ${scheduledBackups.length} backup schedulati`);
      
      // Riattiva i backup schedulati
      scheduledBackups.forEach(backup => {
        if (backup.enabled) {
          scheduleBackup(backup);
        }
      });
    }
  } catch (error) {
    console.error('Errore nel caricamento dei backup schedulati:', error);
  }
}

// Salva i backup schedulati
function saveScheduledBackups() {
  try {
    fs.writeFileSync(scheduledBackupsFile, JSON.stringify(scheduledBackups, null, 2));
    // Rimuoviamo il log per evitare troppi messaggi
  } catch (error) {
    console.error('Errore nel salvataggio dei backup schedulati:', error);
  }
}

// Carica le impostazioni
function loadSettings() {
  try {
    if (fs.existsSync(settingsFile)) {
      const data = fs.readFileSync(settingsFile, 'utf8');
      settings = { ...settings, ...JSON.parse(data) };
      console.log(`Impostazioni caricate (retention: ${settings.retentionDays} giorni)`);
    } else {
      saveSettings();
    }
  } catch (error) {
    console.error('Errore nel caricamento delle impostazioni:', error);
  }
}

// Salva le impostazioni
function saveSettings() {
  try {
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
  } catch (error) {
    console.error('Errore nel salvataggio delle impostazioni:', error);
  }
}

function publicSettings() {
  return {
    retentionDays: settings.retentionDays
  };
}

function ensureSessionSecret() {
  if (settings.sessionSecret && typeof settings.sessionSecret === 'string') {
    return;
  }
  settings.sessionSecret = crypto.randomBytes(32).toString('hex');
  saveSettings();
}

function isSetupRequired() {
  return !settings.passwordHash;
}

function hashPassword(password) {
  return bcrypt.hashSync(password, BCRYPT_ROUNDS);
}

function verifyPassword(password) {
  if (!settings.passwordHash) {
    return false;
  }
  return bcrypt.compareSync(password, settings.passwordHash);
}

function createSessionToken() {
  const expiresAt = Date.now() + SESSION_MAX_AGE_MS;
  const payload = String(expiresAt);
  const signature = crypto
    .createHmac('sha256', settings.sessionSecret)
    .update(payload)
    .digest('hex');
  return `${payload}.${signature}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !settings.sessionSecret) {
    return false;
  }
  const [payload, signature] = token.split('.');
  if (!payload || !signature) {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', settings.sessionSecret)
    .update(payload)
    .digest('hex');
  try {
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return false;
    }
  } catch {
    return false;
  }
  const expiresAt = Number(payload);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    return false;
  }
  return true;
}

function isAuthenticated(req) {
  return verifySessionToken(req.cookies?.[SESSION_COOKIE]);
}

function cookieOptions(req, extra = {}) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE === 'true',
    path: req.backupperBase || '/',
    ...extra
  };
}

function setSessionCookie(req, res, token) {
  res.cookie(SESSION_COOKIE, token, cookieOptions(req, {
    maxAge: SESSION_MAX_AGE_MS
  }));
}

function clearSessionCookie(req, res) {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
}

function validatePasswordStrength(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `La password deve avere almeno ${MIN_PASSWORD_LENGTH} caratteri`;
  }
  return null;
}

function seedPasswordFromEnv() {
  if (settings.passwordHash) {
    return;
  }
  const envPassword = process.env.APP_PASSWORD;
  if (!envPassword || typeof envPassword !== 'string' || !envPassword.trim()) {
    return;
  }
  if (envPassword.length < MIN_PASSWORD_LENGTH) {
    log('WARN', `APP_PASSWORD ignorata: minimo ${MIN_PASSWORD_LENGTH} caratteri`);
    return;
  }
  settings.passwordHash = hashPassword(envPassword);
  saveSettings();
  log('INFO', 'Password inizializzata da APP_PASSWORD');
}

// Estrae la data di creazione di un file di backup
function getBackupCreatedAt(file, stats) {
  const dateMatch = file.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
  let createdAt = stats.birthtime;

  if (dateMatch) {
    const dateStr = dateMatch[1];
    const year = dateStr.substring(0, 4);
    const month = dateStr.substring(5, 7);
    const day = dateStr.substring(8, 10);
    const hour = dateStr.substring(11, 13);
    const minute = dateStr.substring(14, 16);
    const second = dateStr.substring(17, 19);
    const millisecond = dateStr.substring(20, 23);
    createdAt = new Date(year, month - 1, day, hour, minute, second, millisecond);
  } else if (stats.birthtime.getTime() === 0) {
    createdAt = stats.mtime;
  }

  return createdAt;
}

// Elenca i file di backup ordinati dal più recente
function listBackupFiles() {
  const files = fs.readdirSync(backupDir);
  return files
    .filter(file => file.endsWith('.sql'))
    .map(file => {
      const filePath = path.join(backupDir, file);
      const stats = fs.statSync(filePath);
      return {
        name: file,
        size: stats.size,
        createdAt: getBackupCreatedAt(file, stats)
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const BACKUP_TS_RE = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';

function findScheduledJobForBackup(fileName) {
  const withJobId = fileName.match(
    new RegExp(`^scheduled_backup_(${UUID_RE})_(${UUID_RE})_.+_${BACKUP_TS_RE}\\.sql$`, 'i')
  );
  if (withJobId) {
    const job = scheduledBackups.find((j) => j.id === withJobId[1]);
    if (job) {
      return job;
    }
  }

  const legacyScheduled = fileName.match(
    new RegExp(`^scheduled_backup_(${UUID_RE})_(.+)_(${BACKUP_TS_RE})\\.sql$`, 'i')
  );
  if (legacyScheduled) {
    const connectionId = legacyScheduled[1];
    const database = legacyScheduled[2];
    return scheduledBackups.find(
      (j) => j.connectionId === connectionId && j.database === database
    ) || null;
  }

  return null;
}

function deleteExpiredBackupFile(fileName, reason) {
  try {
    fs.unlinkSync(path.join(backupDir, fileName));
    console.log(`Backup scaduto eliminato: ${fileName} (${reason})`);
    return true;
  } catch (error) {
    console.error(`Errore eliminazione backup scaduto ${fileName}:`, error.message);
    return false;
  }
}

// Elimina i backup schedulati oltre la retention dell'operazione (giorni o numero)
function cleanupExpiredBackups() {
  let deleted = 0;
  const now = new Date();
  const filesByJob = new Map();

  for (const file of listBackupFiles()) {
    const job = findScheduledJobForBackup(file.name);
    if (!job) {
      continue;
    }
    if (!filesByJob.has(job.id)) {
      filesByJob.set(job.id, { job, files: [] });
    }
    filesByJob.get(job.id).files.push(file);
  }

  for (const { job, files } of filesByJob.values()) {
    const { mode, value } = getRetentionPolicy(job);
    if (!value || value <= 0) {
      continue;
    }

    let toDelete = [];
    if (mode === 'count') {
      toDelete = files.slice(value);
    } else {
      const cutoff = new Date(now);
      cutoff.setDate(cutoff.getDate() - value);
      toDelete = files.filter((file) => new Date(file.createdAt) < cutoff);
    }

    const reason = mode === 'count'
      ? `retention ${value} file`
      : `retention ${value}g`;

    for (const file of toDelete) {
      if (deleteExpiredBackupFile(file.name, reason)) {
        deleted += 1;
      }
    }
  }

  if (deleted > 0) {
    console.log(`Cleanup retention: eliminati ${deleted} backup scaduti`);
  }

  return { deleted };
}

// Carica i dati all'avvio (settings e connessioni prima, per migrare retention sui job)
loadSettings();
ensureSessionSecret();
seedPasswordFromEnv();
loadConnections();
loadScheduledBackups();
cleanupExpiredBackups();

// Cleanup automatico ogni giorno a mezzanotte
cron.schedule('0 0 * * *', () => {
  cleanupExpiredBackups();
});

// API Routes — autenticazione (pubbliche)
app.get('/api/auth/status', (req, res) => {
  res.json({
    setupRequired: isSetupRequired(),
    authenticated: !isSetupRequired() && isAuthenticated(req)
  });
});

app.post('/api/auth/setup', (req, res) => {
  try {
    if (!isSetupRequired()) {
      return res.status(400).json({
        success: false,
        message: 'Password già configurata'
      });
    }

    const { password } = req.body || {};
    const error = validatePasswordStrength(password);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    settings.passwordHash = hashPassword(password);
    saveSettings();
    setSessionCookie(req, res, createSessionToken());
    log('INFO', 'Password impostata al primo avvio');

    res.json({ success: true, authenticated: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/login', (req, res) => {
  try {
    if (isSetupRequired()) {
      return res.status(400).json({
        success: false,
        message: 'Imposta prima una password'
      });
    }

    const { password } = req.body || {};
    if (typeof password !== 'string' || !password) {
      return res.status(400).json({
        success: false,
        message: 'Password richiesta'
      });
    }

    if (!verifyPassword(password)) {
      return res.status(401).json({
        success: false,
        message: 'Password non corretta'
      });
    }

    setSessionCookie(req, res, createSessionToken());
    res.json({ success: true, authenticated: true });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

// Tutte le altre API richiedono autenticazione
app.use('/api', (req, res, next) => {
  if (isSetupRequired()) {
    return res.status(401).json({
      success: false,
      message: 'Setup password richiesto',
      setupRequired: true
    });
  }
  if (!isAuthenticated(req)) {
    return res.status(401).json({
      success: false,
      message: 'Non autenticato'
    });
  }
  next();
});

app.put('/api/auth/password', (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};

    if (typeof currentPassword !== 'string' || !currentPassword) {
      return res.status(400).json({
        success: false,
        message: 'Password attuale richiesta'
      });
    }

    if (!verifyPassword(currentPassword)) {
      return res.status(401).json({
        success: false,
        message: 'Password attuale non corretta'
      });
    }

    const error = validatePasswordStrength(newPassword);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    settings.passwordHash = hashPassword(newPassword);
    saveSettings();
    setSessionCookie(req, res, createSessionToken());
    log('INFO', 'Password aggiornata');

    res.json({ success: true, message: 'Password aggiornata' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Test connessione MySQL
app.post('/api/test-connection', async (req, res) => {
  try {
    const { host, port, user, password, database } = req.body;
    
    const connection = await mysql.createConnection(
      buildMysqlConfig({ host, port, user, password, database })
    );
    
    await connection.ping();
    await connection.end();
    
    res.json({ success: true, message: 'Connessione riuscita!' });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Cerca database disponibili
app.post('/api/discover-databases', async (req, res) => {
  try {
    const { host, port, user, password } = req.body;
    
    const connection = await mysql.createConnection(
      buildMysqlConfig({ host, port, user, password })
    );
    
    const [rows] = await connection.execute('SHOW DATABASES');
    await connection.end();
    
    const databases = rows.map(row => row.Database).filter(db => 
      !['information_schema', 'performance_schema', 'mysql', 'sys'].includes(db)
    );
    
    res.json({ success: true, databases });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Salva connessione
app.post('/api/connections', (req, res) => {
  try {
    const { retentionDays: _ignoredRetention, ...connectionFields } = req.body;
    const connection = {
      id: uuidv4(),
      ...connectionFields,
      createdAt: new Date().toISOString()
    };
    
    connections.push(connection);
    saveConnections(); // Salva automaticamente
    res.json({ success: true, connection });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Lista connessioni
app.get('/api/connections', (req, res) => {
  res.json(connections);
});

// Elimina connessione
app.delete('/api/connections/:id', (req, res) => {
  const { id } = req.params;
  connections = connections.filter(conn => conn.id !== id);
  saveConnections(); // Salva automaticamente
  res.json({ success: true });
});

// Aggiorna connessione
app.put('/api/connections/:id', (req, res) => {
  try {
    const { id } = req.params;
    const connectionIndex = connections.findIndex(conn => conn.id === id);
    
    if (connectionIndex === -1) {
      return res.status(404).json({ success: false, message: 'Connessione non trovata' });
    }

    const { retentionDays: _ignoredRetentionUpdate, ...connectionFields } = req.body;

    // Aggiorna la connessione mantenendo l'ID e la data di creazione
    connections[connectionIndex] = {
      ...connections[connectionIndex],
      ...connectionFields,
      updatedAt: new Date().toISOString()
    };
    
    saveConnections(); // Salva automaticamente
    res.json({
      success: true,
      connection: connections[connectionIndex]
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Esegue mysqldump/mariadb-dump senza shell (password con caratteri speciali sicure)
function runDumpCommand(bin, connection, database, backupPath) {
  return new Promise((resolve, reject) => {
    const args = [
      '--skip-ssl',
      '-h', String(connection.host),
      '-P', String(connection.port || 3306),
      '-u', String(connection.user),
      `-p${connection.password || ''}`,
      '--single-transaction',
      '--routines',
      '--triggers',
      String(database)
    ];

    log('INFO', `Avvio dump con ${bin}`, {
      host: connection.host,
      port: connection.port || 3306,
      user: connection.user,
      database,
      backupPath
    });

    const out = fs.createWriteStream(backupPath);
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';

    child.stdout.pipe(out);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      out.destroy();
      reject(new Error(`${bin} non disponibile: ${err.message}`));
    });

    child.on('close', (code) => {
      out.end(() => {
        if (code === 0) {
          const size = fs.existsSync(backupPath) ? fs.statSync(backupPath).size : 0;
          log('INFO', `Dump completato con ${bin}`, { backupPath, size });
          resolve({ bin, stderr: stderr.trim() });
          return;
        }
        try {
          if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
        } catch (_) { /* ignore */ }
        const detail = stderr.trim() || `exit code ${code}`;
        reject(new Error(`${bin} fallito: ${detail}`));
      });
    });
  });
}

async function runDatabaseDump(connection, database, backupPath) {
  const bins = ['mysqldump', 'mariadb-dump'];
  const errors = [];

  for (const bin of bins) {
    try {
      return await runDumpCommand(bin, connection, database, backupPath);
    } catch (err) {
      log('WARN', err.message);
      errors.push(err.message);
    }
  }

  const message = errors.join(' | ');
  log('ERROR', 'Backup fallito', { database, message });
  throw new Error(message);
}

// Backup manuale
app.post('/api/backup', async (req, res) => {
  try {
    const { connectionId, database } = req.body;
    const connection = connections.find(c => c.id === connectionId);

    if (!connection) {
      return res.status(404).json({ success: false, message: 'Connessione non trovata' });
    }

    if (!database) {
      return res.status(400).json({ success: false, message: 'Database non specificato' });
    }

    log('INFO', 'Richiesta backup manuale', {
      connectionId,
      host: connection.host,
      database
    });

    // Verifica connettività prima del dump
    const mysqlConnection = await mysql.createConnection(
      buildMysqlConfig({
        host: connection.host,
        port: connection.port,
        user: connection.user,
        password: connection.password,
        database
      })
    );
    await mysqlConnection.ping();
    await mysqlConnection.end();

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupFileName = `backup_${connectionId}_${database}_${timestamp}.sql`;
    const backupPath = path.join(backupDir, backupFileName);

    const result = await runDatabaseDump(connection, database, backupPath);

    res.json({
      success: true,
      message: 'Backup completato con successo',
      backupFile: backupFileName,
      tool: result.bin
    });
  } catch (error) {
    log('ERROR', 'Errore backup manuale', error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Crea backup schedulato
app.post('/api/scheduled-backups', (req, res) => {
  try {
    const {
      connectionId,
      database,
      schedule,
      enabled = true,
      retentionMode,
      retentionValue,
      retentionDays
    } = req.body;
    
    console.log('Creazione backup schedulato:', {
      connectionId,
      database,
      schedule,
      enabled,
      retentionMode,
      retentionValue
    });
    
    // Verifica che la connessione esista
    const connection = connections.find(c => c.id === connectionId);
    if (!connection) {
      return res.status(400).json({ success: false, message: 'Connessione non trovata' });
    }

    if (retentionMode !== undefined && retentionMode !== 'days' && retentionMode !== 'count') {
      return res.status(400).json({
        success: false,
        message: 'retentionMode deve essere "days" o "count"'
      });
    }

    const incomingRetentionValue = retentionValue !== undefined ? retentionValue : retentionDays;
    if (incomingRetentionValue !== undefined) {
      const amount = Number(incomingRetentionValue);
      if (!Number.isInteger(amount) || amount < 0) {
        return res.status(400).json({
          success: false,
          message: 'Il valore di conservazione deve essere un intero >= 0 (0 = disabilitata)'
        });
      }
    }
    
    const scheduledBackup = {
      id: uuidv4(),
      connectionId,
      database,
      schedule,
      enabled,
      retentionMode: normalizeRetentionMode(retentionMode),
      retentionValue: normalizeRetentionDays(incomingRetentionValue, 0),
      createdAt: new Date().toISOString()
    };
    
    scheduledBackups.push(scheduledBackup);
    
    console.log('Backup schedulato salvato:', scheduledBackup.id);
    
    // Salva solo alla fine per evitare riavvii continui
    try {
      saveScheduledBackups();
    } catch (error) {
      console.error('Errore salvataggio backup schedulati:', error);
    }
    
    // Schedula il backup se abilitato
    if (enabled) {
      scheduleBackup(scheduledBackup);
    }
    
    res.json({ success: true, scheduledBackup });
  } catch (error) {
    console.error('Errore creazione backup schedulato:', error);
    res.status(400).json({ success: false, message: error.message });
  }
});

// Lista backup schedulati
app.get('/api/scheduled-backups', (req, res) => {
  res.json(scheduledBackups);
});

// Aggiorna backup schedulato
app.put('/api/scheduled-backups/:id', (req, res) => {
  try {
    const { id } = req.params;
    const existing = scheduledBackups.find(backup => backup.id === id);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Schedulazione non trovata' });
    }

    const {
      schedule,
      enabled,
      retentionMode,
      retentionValue,
      retentionDays
    } = req.body;

    if (schedule !== undefined) {
      if (typeof schedule !== 'string' || !cron.validate(schedule)) {
        return res.status(400).json({
          success: false,
          message: 'Espressione cron non valida'
        });
      }
    }

    if (retentionMode !== undefined && retentionMode !== 'days' && retentionMode !== 'count') {
      return res.status(400).json({
        success: false,
        message: 'retentionMode deve essere "days" o "count"'
      });
    }

    const incomingRetentionValue = retentionValue !== undefined ? retentionValue : retentionDays;
    if (incomingRetentionValue !== undefined) {
      const amount = Number(incomingRetentionValue);
      if (!Number.isInteger(amount) || amount < 0) {
        return res.status(400).json({
          success: false,
          message: 'Il valore di conservazione deve essere un intero >= 0 (0 = disabilitata)'
        });
      }
    }

    existing.schedule = schedule !== undefined ? schedule : existing.schedule;
    existing.enabled = enabled !== undefined ? Boolean(enabled) : existing.enabled;
    if (retentionMode !== undefined) {
      existing.retentionMode = normalizeRetentionMode(retentionMode);
    }
    if (incomingRetentionValue !== undefined) {
      existing.retentionValue = normalizeRetentionDays(incomingRetentionValue, 0);
    }
    existing.updatedAt = new Date().toISOString();

    unscheduleBackup(id);
    if (existing.enabled) {
      scheduleBackup(existing);
    }

    saveScheduledBackups();
    res.json({ success: true, scheduledBackup: existing });
  } catch (error) {
    console.error('Errore aggiornamento backup schedulato:', error);
    res.status(400).json({ success: false, message: error.message });
  }
});

// Elimina backup schedulato
app.delete('/api/scheduled-backups/:id', (req, res) => {
  const { id } = req.params;
  const exists = scheduledBackups.some(backup => backup.id === id);
  if (!exists) {
    return res.status(404).json({ success: false, message: 'Schedulazione non trovata' });
  }
  unscheduleBackup(id);
  scheduledBackups = scheduledBackups.filter(backup => backup.id !== id);
  saveScheduledBackups();
  res.json({ success: true });
});

app.get('/api/updates', async (req, res) => {
  try {
    res.json(await updater.checkUpdate());
  } catch (error) {
    log('ERROR', 'Controllo aggiornamenti fallito', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

app.get('/api/updates/status', (req, res) => {
  res.json(updater.getUpdateStatus());
});

app.post('/api/updates/apply', async (req, res) => {
  try {
    const result = await updater.applyUpdate();
    res.json(result);
    if (result.restarting) {
      setTimeout(() => process.exit(0), 1500);
    }
  } catch (error) {
    log('ERROR', 'Applicazione aggiornamento fallita', error.message);
    const status = error.code === 'UPDATE_IN_PROGRESS' ? 409 : 500;
    res.status(status).json({ success: false, message: error.message });
  }
});

// Impostazioni applicazione
app.get('/api/settings', (req, res) => {
  res.json(publicSettings());
});

app.put('/api/settings', (req, res) => {
  try {
    const { retentionDays } = req.body;

    if (retentionDays !== undefined) {
      const days = Number(retentionDays);
      if (!Number.isInteger(days) || days < 0) {
        return res.status(400).json({
          success: false,
          message: 'retentionDays deve essere un intero >= 0 (0 = disabilitata)'
        });
      }
      settings.retentionDays = days;
    }

    saveSettings();
    const cleanup = cleanupExpiredBackups();

    res.json({
      success: true,
      settings: publicSettings(),
      deletedOnSave: cleanup.deleted
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
});

// Lista file di backup (dal più recente)
app.get('/api/backups', (req, res) => {
  try {
    res.json(listBackupFiles());
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Download file di backup
app.get('/api/backups/:filename', (req, res) => {
  try {
    const { filename } = req.params;
    const filePath = path.join(backupDir, filename);
    
    // Verifica che il file esista
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, message: 'File non trovato' });
    }
    
    // Imposta gli header per il download
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/sql');
    
    // Invia il file
    res.sendFile(path.resolve(filePath));
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Elimina file di backup
app.delete('/api/backups/:filename', (req, res) => {
  try {
    const { filename } = req.params;
    const filePath = path.join(backupDir, filename);
    
    // Verifica che il file esista
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, message: 'File non trovato' });
    }
    
    // Elimina il file
    fs.unlinkSync(filePath);
    
    res.json({ success: true, message: 'File eliminato con successo' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

function unscheduleBackup(id) {
  const task = cronTasks.get(id);
  if (task) {
    task.stop();
    cronTasks.delete(id);
  }
}

// Funzione per schedulare backup
function scheduleBackup(scheduledBackup) {
  const connection = connections.find(c => c.id === scheduledBackup.connectionId);
  if (!connection) {
    log('WARN', 'Schedule saltato: connessione non trovata', scheduledBackup.connectionId);
    return;
  }

  unscheduleBackup(scheduledBackup.id);

  const task = cron.schedule(scheduledBackup.schedule, async () => {
    try {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupFileName = `scheduled_backup_${scheduledBackup.id}_${scheduledBackup.connectionId}_${scheduledBackup.database}_${timestamp}.sql`;
      const backupPath = path.join(backupDir, backupFileName);

      log('INFO', 'Avvio backup schedulato', {
        id: scheduledBackup.id,
        database: scheduledBackup.database,
        schedule: scheduledBackup.schedule
      });

      await runDatabaseDump(connection, scheduledBackup.database, backupPath);
      log('INFO', `Backup schedulato completato: ${backupFileName}`);
      cleanupExpiredBackups();
    } catch (error) {
      log('ERROR', 'Errore backup schedulato', error.message);
    }
  });

  cronTasks.set(scheduledBackup.id, task);

  log('INFO', 'Backup schedulato attivato', {
    id: scheduledBackup.id,
    schedule: scheduledBackup.schedule,
    database: scheduledBackup.database
  });
}

// Servi i file statici del frontend React (solo se è stata fatta la build)
const frontendBuildDir = path.join(__dirname, '../frontend/build');
const frontendIndex = path.join(frontendBuildDir, 'index.html');

function renderFrontendIndex(basePath) {
  let html = fs.readFileSync(frontendIndex, 'utf8');
  const base = normalizeBasePath(basePath);
  const injection = `<script>window.__BACKUPPER_BASE__=${JSON.stringify(base)};</script>`;
  html = html.replace(/<head>/i, `<head>${injection}`);
  if (base) {
    html = html.replace(/(href|src)="\//g, `$1="${base}/`);
  }
  return html;
}

if (fs.existsSync(frontendIndex)) {
  app.use(express.static(frontendBuildDir, { index: false }));
  app.get('*', (req, res) => {
    if (path.extname(req.path)) {
      return res.status(404).type('text').send('Not found');
    }
    res.type('html').send(renderFrontendIndex(req.backupperBase || ''));
  });
} else {
  app.get('*', (req, res) => {
    res.status(503).type('text').send(
      'Frontend non compilato. In sviluppo apri http://localhost:3000 (npm run dev) ' +
      'oppure genera la build con: cd frontend && npm run build'
    );
  });
}

// Avvia server
app.listen(PORT, () => {
  log('INFO', `Server Backupper avviato sulla porta ${PORT}`);
  log('INFO', `File di log: ${logFile}`);
}); 