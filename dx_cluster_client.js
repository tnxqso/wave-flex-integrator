'use strict';

const net = require('net');
const events = require('events');
const util = require('util');
const sleep = util.promisify(setTimeout);

// WFI mostly just listens to the cluster, so without keepalive a connection that
// died silently (typically while the computer was suspended) looks open forever.
const KEEPALIVE_IDLE_MS = 60000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const PRIMARY_RETRY_MS = 5000;

/**
 * DXClusterClient class responsible for connecting to a DX Cluster server,
 * handling login, parsing incoming data, and emitting events for spots and messages.
 */
class DXClusterClient extends events.EventEmitter {
  constructor(config = {}, logger) {
    super();

    this.config = config;
    this.logger = logger;

    this.socket = null;
    this.call = config.dxCluster.callsign || null;
    this.status = {
      connected: false,
      awaiting_login: false,
      logged_in: false,
    };
    this.buffer = ''; 
    this.regex = {
      deline: /^(DX de) +([A-Z0-9/\\\-#]{3,}):? *(\d*\.\d{1,3}) *([A-Z0-9/\\\-#]{3,}) +(.*\S)? +(\d{4})Z *(\w{2}\d{2})?/g,
    };
    
    this.ct = '\r\n'; 
    this.dxId = config.dxCluster.dxId || 'DX de';

    this.loginPrompt = config.dxCluster.loginPrompt || 'login:';
    this.loginSuccessMessages = config.dxCluster.loginSuccessMessages || ['Welcome', 'de '];
    this.loginTimeout = config.dxCluster.loginTimeout || 10000;
    this.connectTimeout = config.dxCluster.connectTimeout || DEFAULT_CONNECT_TIMEOUT_MS;

    // Server Configs
    this.primaryHost = config.dxCluster.host || '127.0.0.1';
    this.primaryPort = config.dxCluster.port || 23;
    this.backupHost = config.dxCluster.backupHost || null;
    this.backupPort = config.dxCluster.backupPort || null;

    // State Tracking
    this.currentHost = this.primaryHost;
    this.currentPort = this.primaryPort;
    this.usingBackup = false;

    this.loginTimer = null;
    this.shouldReconnect = true;
    this.started = false;
    // One extra try on the primary after reconnect(), before the backup is used
    this.retryPrimary = false;
    // The only pending connection attempt, if any (failover, retry or resume)
    this.reconnectTimer = null;
    this.reconnectDelay = config.dxCluster.reconnect.maxDelay || 5000;
    this.commandsSent = false;
  }

  /**
   * Connects to the DXCluster server.
   */
  connect() {
    if (!this.call) {
      return Promise.reject(new Error('You must specify a callsign'));
    }

    if (!this.shouldReconnect) {
      this.logger.debug('DX Cluster client is closed. Not connecting.');
      return Promise.resolve();
    }

    // this.socket is set for the whole life of an attempt, also before TCP is up
    if (this.socket || this.reconnectTimer) {
      this.logger.warn('A DX Cluster connection or reconnection attempt is already in progress.');
      return Promise.resolve();
    }

    this.started = true;
    this.commandsSent = false;
    // A partial line from the previous session must not be read as login text
    this.buffer = '';

    return new Promise((resolve, reject) => {
      // Determine which server label to use for logging
      const serverType = this.usingBackup ? 'BACKUP' : 'PRIMARY';
      const serverInfo = `${this.currentHost}:${this.currentPort}`;

      const onLoggedIn = () => {
        this._stopLoginTimer();
        this.retryPrimary = false;
        this.logger.info(`Login successful on ${serverType} DX Cluster server [${serverInfo}]`);
        this.removeListener('logintimeout', onLoginTimeout);
        resolve();
      };

      const onLoginTimeout = (err) => {
        this.logger.error(`Login timeout on ${serverType} DX Cluster server [${serverInfo}].`);
        // IMPORTANT: Clean up the success listener so it doesn't fire later for the wrong server
        this.removeListener('loggedin', onLoggedIn);
        reject(err);
        this.destroy();
      };

      // Attach specific listeners for this connection attempt. Do NOT use
      // removeAllListeners('loggedin') to clean up: main.js listens to it for the UI.
      this.once('loggedin', onLoggedIn);
      this.once('logintimeout', onLoginTimeout);

      const socket = net.createConnection({ host: this.currentHost, port: this.currentPort });
      this.socket = socket;

      // The login timer starts first when TCP is up. Without this limit an
      // unreachable server blocks the failover for about two minutes.
      const connectTimer = setTimeout(() => {
        socket.destroy(new Error('Connect timeout'));
      }, this.connectTimeout);

      // Every handler ignores events from a socket that has been replaced, so a
      // late 'close' cannot reset the state of, or fail over from, a newer session.
      socket.on('connect', () => {
        clearTimeout(connectTimer);
        if (this.socket !== socket) return;
        socket.setKeepAlive(true, KEEPALIVE_IDLE_MS);
        this.status.connected = true;
        this.status.awaiting_login = true;
        this.logger.info(`Connected to ${serverType} DX Cluster server at ${serverInfo}`);
        this._startLoginTimer();
      });

      socket.on('data', (data) => {
        if (this.socket !== socket || !this.shouldReconnect) return; // Replaced or closed
        try {
          this._handleData(data);
        } catch (error) {
          this.logger.error(`Error handling DX Cluster data from ${serverType}: ${error.message}`);
        }
      });

      socket.on('close', () => {
        // Clean up this attempt even if the socket has been replaced
        clearTimeout(connectTimer);
        this.removeListener('loggedin', onLoggedIn);
        this.removeListener('logintimeout', onLoginTimeout);
        reject(new Error('Connection closed before login')); // No effect after login

        if (this.socket !== socket) return;
        this.socket = null;
        this._handleSocketClose(serverType);
        if (this.shouldReconnect) {
          this.handleFailoverOrReconnect();
        }
      });

      socket.on('error', (err) => {
        if (this.socket !== socket) return;
        this.logger.error(`DX Cluster socket error on ${serverType} (${serverInfo}): ${err.message}`);
        this._handleSocketError(err);
      });
    });
  }

  _startLoginTimer() {
    this._stopLoginTimer(); 
    this.loginTimer = setTimeout(() => {
      this.emit('logintimeout', new Error('Login timeout'));
    }, this.loginTimeout);
  }

  _stopLoginTimer() {
    if (this.loginTimer) {
      clearTimeout(this.loginTimer);
      this.loginTimer = null;
    }
  }

  _handleData(data) {
    this.buffer += data.toString('utf8');

    if (this.status.awaiting_login && this.buffer.includes(this.loginPrompt)) {
      this.logger.info('DX Cluster login prompt detected. Sending callsign.');
      this.write(this.call);
      this.status.awaiting_login = false;
      this.buffer = ''; 
    }

    // The welcome banner may contain the success text, so it only counts once the
    // callsign has been sent
    if (
      !this.status.logged_in &&
      !this.status.awaiting_login &&
      this.loginSuccessMessages.some((msg) => this.buffer.includes(msg))
    ) {
      this.status.logged_in = true;
      this.emit('loggedin');
      this.buffer = ''; 
    } else if (this.status.logged_in) {
      this._parseBuffer();
    }
  }

  _handleSocketClose(serverType = 'Unknown') {
    this.logger.info(`Connection to ${serverType} DX Cluster server closed.`);
    this.status.connected = false;
    this.status.awaiting_login = false;
    this.status.logged_in = false;
    this._stopLoginTimer();
    this.emit('close');
  }

  _handleSocketError(err) {
    this._stopLoginTimer();
  }

  write(data) {
    if (this.socket && !this.socket.destroyed && this.socket.writable) {
      this.socket.write(data + this.ct);
    } else {
      this.logger.warn('Cannot write to DX Cluster socket; not connected.');
    }
  }

  close() {
    this.shouldReconnect = false;
    this._cancelReconnectTimer();
    if (this.socket) {
      this.socket.end();
    }
    this._resetState();
  }

  /**
   * Drops the current connection. The socket's 'close' event then starts the
   * normal failover, unless close() has been called.
   */
  destroy() {
    if (this.socket) {
      this.socket.destroy();
    }
    this._resetState();
  }

  /**
   * Abandons the current connection or attempt and connects to the primary
   * server after a delay. Used after system resume, when the old connection is
   * most likely dead without the operating system having noticed.
   * @param {number} delayMs - Time to let the network come up first.
   */
  reconnect(delayMs = 0) {
    if (!this.started || !this.shouldReconnect) return;

    const oldSocket = this.socket;
    this.socket = null; // Makes the old socket's remaining events stale
    if (oldSocket) {
      oldSocket.destroy();
      this._resetState();
      this.emit('close');
    }

    this._usePrimary();
    this.retryPrimary = true;
    this.logger.info(`Reconnecting to PRIMARY DX Cluster server (${this.primaryHost}) in ${delayMs / 1000} seconds...`);
    this._scheduleConnect(delayMs, 'DX Cluster reconnection attempt failed');
  }

  _usePrimary() {
    this.usingBackup = false;
    this.currentHost = this.primaryHost;
    this.currentPort = this.primaryPort;
  }

  _cancelReconnectTimer() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /**
   * Schedules the next connection attempt, replacing any pending one.
   */
  _scheduleConnect(delayMs, failureText) {
    this._cancelReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => this.logger.error(`${failureText}: ${err.message}`));
    }, delayMs);
  }

  _resetState() {
      this.status.connected = false;
      this.status.awaiting_login = false;
      this.status.logged_in = false;
      this._stopLoginTimer();
  }

  _parseBuffer() {
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop(); 

    lines.forEach((line) => {
      line = line.trim();
      if (line.length > 0) {
        this._parseDX(line);
      }
    });
  }

  _parseDX(dxString) {
    if (dxString.startsWith(this.dxId)) {
      const match = this.regex.deline.exec(dxString);
      this.regex.deline.lastIndex = 0; 

      if (match) {
        const dxSpot = {
          spotter: match[2],
          spotted: match[4],
          frequency: parseFloat(match[3]),
          message: match[5],
          timestamp: new Date(),
        };
        this.emit('spot', dxSpot);
      }
    } else {
      this.emit('message', dxString);
    }
  }

  /**
   * Smart logic to handle failover or standard reconnect.
   */
  handleFailoverOrReconnect() {
      // The network may come up late after a resume. Without this the client would
      // move to the backup, and stay there, because of a few seconds' delay.
      if (this.retryPrimary) {
          this.retryPrimary = false;
          this.logger.info(`Trying the PRIMARY DX Cluster server once more in ${PRIMARY_RETRY_MS / 1000} seconds...`);
          this._scheduleConnect(PRIMARY_RETRY_MS, 'DX Cluster reconnection attempt failed');
          return;
      }

      // If we are currently on Primary, and we have a Backup configured...
      if (!this.usingBackup && this.backupHost && this.backupPort) {
          this.logger.warn(`Primary DX Cluster connection (${this.primaryHost}) failed. Switching to BACKUP DX Cluster server...`);
          this.usingBackup = true;
          this.currentHost = this.backupHost;
          this.currentPort = this.backupPort;
          
          this._scheduleConnect(1000, 'Backup DX Cluster connection failed');
          
      } else {
          if (this.usingBackup) {
              this.logger.warn('Backup DX Cluster connection failed. Reverting to PRIMARY DX Cluster server for next attempt.');
          }
          
          this._usePrimary();
          this.scheduleReconnect();
      }
  }

  scheduleReconnect() {
    if (!this.shouldReconnect) return;

    this.logger.info(`Retrying connection to PRIMARY DX Cluster server (${this.primaryHost}) in ${this.reconnectDelay / 1000} seconds...`);
    this._scheduleConnect(this.reconnectDelay, 'DX Cluster reconnection attempt failed');
  }

  /**
   * Sends the configured commands, stopping if the session they belong to ends.
   * @returns {Promise<boolean>} - False if the session was lost on the way.
   */
  async sendCommandsAfterLogin() {
    const socket = this.socket;
    const sessionAlive = () => this.socket === socket && this.status.logged_in;

    if (this.commandsSent) return sessionAlive();
    this.commandsSent = true;

    const commands = this.config.dxCluster.commandsAfterLogin;
    if (!commands || commands.length === 0) {
      return sessionAlive();
    }

    for (const [index, command] of commands.entries()) {
      if (!sessionAlive()) {
        this.logger.warn('DX Cluster connection lost while sending commands after login.');
        return false;
      }
      try {
        // Never log the command itself: it may be a cluster password
        this.logger.info(`Sending DX Cluster command ${index + 1} of ${commands.length}`);
        this.write(command);
        await sleep(500); 
      } catch (err) {
        this.logger.error(`Error sending DX Cluster command ${index + 1} of ${commands.length}: ${err.message}`);
      }
    }
    return sessionAlive();
  }

  sendDxSpot(freq, callsign, comment) {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      this.logger.warn('Cannot send DX spot: DX Cluster client not connected.');
      return;
    }

    const command = `DX ${freq} ${callsign} ${comment || ''}`;
    this.logger.info(`Sending DX Spot: "${command}"`);

    try {
        this.socket.write(command + '\r\n');
    } catch (e) {
        this.logger.error(`Exception during write to DX Cluster: ${e.message}`);
    }
  }
}

module.exports = DXClusterClient;