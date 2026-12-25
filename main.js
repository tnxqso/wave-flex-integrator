'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, Notification, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const storage = require('electron-json-storage');
const DXClusterClient = require('./dx_cluster_client');
const FlexRadioClient = require('./flexradio_client');
const WSJTClient = require('./wsjt');
const WavelogClient = require('./wavelog_client');
const AugmentedSpotCache = require('./augmented_spot_cache');
const winston = require('winston');
const utils = require('./utils');
const { setUtilLogger } = require('./utils');
const UIManager = require('./ui_manager');
const mergeWith = require('lodash.mergewith');
const QRZClient = require('./qrz_client');
const MqttRotatorClient = require('./mqtt_client');
const HttpCatListener = require('./http_cat_listener');
const WavelogWsServer = require('./wavelog_ws_server');
const { checkForNewRelease } = require('./update_checker');
const StatusServer = require('./status_server');
const CertificateManager = require('./certificate_manager');
const IS_TEST_MODE = false; // Test, when radio is not available.
let lastApiUpdate = 0;
let lastRadioState = { frequency: 0, mode: '' };
let sliceInFlight = false;
let flexWasConnected = false; // Used to log a FlexRadio disconnect only once per connection
let pendingSlice = null;

let certManager;
let httpCatListener;
let wavelogWsServer;
let statusServer;
let mqttRotatorClient;
let qsoWindow = null; // Reference to the QSO Assistant window

let logger;
let mainWindow;
let splashWindow;
let dxClusterClient, flexRadioClient, augmentedSpotCache;
// Spot cache statistics are pushed to the UI after each spot, throttled
const CACHE_HEALTH_MIN_INTERVAL_MS = 1000;
let lastCacheHealthSent = 0;
let cacheHealthTimer = null;
// The network is typically up 3-4 s after resume (measured 2026-12-24)
const RESUME_RECONNECT_DELAY_MS = 5000;
let wsjtClient;
let wavelogClient;
let uiManager;
let isShuttingDown = false;
let tray = null;
let isQuitting = false;
let appConfigured = false;
let stationId = null;
let stationProfileName = null;
let stationGridSquare = null;
let stationCallsign = null;
let config = null;
let qrzClient;
let autoUpdater = null;

const isDebug = process.argv.includes('--app-debug');


// Placeholder values copied from defaultConfig.js.
// Used to detect a fresh, unconfigured install. Keep in sync with defaultConfig.js.
const PLACEHOLDERS = {
  wavelogUrl: 'https://wavelog.example.com/index.php',
  wavelogApiKey: 'YOUR-WAVELOG-API-KEY-HERE',
  dxClusterCallsign: 'YOUR-CALLSIGN-HERE',
};

// We cache the path to ensure consistency throughout the app's lifecycle.
// This prevents the path from changing if called before vs. after app.isReady().
let cachedLogPath = null;

function getDebugLogPath() {
  if (cachedLogPath) {
    return cachedLogPath;
  }

  // 1. Try to use Electron's native API (Main Process only)
  try {
    if (typeof app !== 'undefined' && app.isReady()) {
      cachedLogPath = path.join(app.getPath('logs'), 'debug.log');
      return cachedLogPath;
    }
  } catch (err) {
    // Ignore errors (e.g. running in Renderer process without remote module)
  }

  // 2. Fallback logic (Renderer process or early startup)
  const platform = process.platform;
  const home = os.homedir();
  let baseDir;

  if (platform === 'win32') {
    // Windows: Use LocalAppData (better for logs than Roaming)
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    baseDir = path.join(localAppData, 'wave-flex-integrator', 'logs');
  } else if (platform === 'darwin') {
    // macOS: ~/Library/Logs/wave-flex-integrator/
    baseDir = path.join(home, 'Library', 'Logs', 'wave-flex-integrator');
  } else {
    // Linux: ~/.cache/wave-flex-integrator/logs/
    const cacheHome = process.env.XDG_CACHE_HOME || path.join(home, '.cache');
    baseDir = path.join(cacheHome, 'wave-flex-integrator', 'logs');
  }

  cachedLogPath = path.join(baseDir, 'debug.log');
  return cachedLogPath;
}

module.exports = { getDebugLogPath };
const debugLogPath = getDebugLogPath();

if (isDebug) {
  // Ensure the directory exists
  fs.mkdirSync(path.dirname(debugLogPath), { recursive: true });

  console.log(`Debug mode is enabled.`);
  console.log(`Debug log file (absolute): ${debugLogPath}`);
  console.log(`Process CWD: ${process.cwd()}`);
  console.log(`Executable: ${process.execPath}`);
} else {
  console.log('Running in normal mode');
}

// Initialize logger at the very beginning
logger = winston.createLogger({
  level: isDebug ? 'debug' : 'info', // This sets the base level for the logger
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message }) => {
      return `[${timestamp}] - ${level.toUpperCase()}: ${message}`;
    })
  ),
  transports: [
    new winston.transports.Console({
      level: 'info', // Only log 'info' and above to the console
    }),
    ...(isDebug
      ? [
          new winston.transports.File({
            filename: debugLogPath,
            level: 'debug',
            options: { flags: 'w' }, // This ensures the file is overwritten on each start
          }),
        ]
      : []),
  ],
});

function redactSensitiveInfo() {
  const sensitiveKeys = ['apiKey', 'password', 'token', 'commandsAfterLogin']; // Add other sensitive keys as needed

  function redact(obj) {
    for (let key in obj) {
      if (sensitiveKeys.includes(key)) {
        obj[key] = '[REDACTED]'; // Redact the sensitive value
      } else if (typeof obj[key] === 'object' && obj[key] !== null) {
        redact(obj[key]); // Recursively check nested objects
      }
    }
  }

  // Create a deep copy of the config object
  let safeConfig = JSON.parse(JSON.stringify(config));
  redact(safeConfig);
  return safeConfig;
}

/**
 * Customizer function for lodash.mergeWith to handle array merging
 * Ensure stored arrays are preserved (including empty arrays) and completely replace default arrays
 */
function customizer(objValue, srcValue, key) {
  // Check for the specific key 'commandsAfterLogin' and handle empty array case
  if (key === 'commandsAfterLogin' && Array.isArray(srcValue)) {
    if (srcValue.length === 0) {
      logger.debug(`Custom merge: Keeping the empty array for ${key}`);
      return srcValue; // Keep the empty array if it exists in the stored config
    }
  }

  if (Array.isArray(objValue) && Array.isArray(srcValue)) {
    logger.debug(`Custom merge: Replacing array for ${key}`);
    return srcValue; // Replace default array with stored array
  }
}

/**
 * Loads the default configuration and merges it with local configuration if available.
 */
let defaultConfig = require('./defaultConfig.js');

// Attempt to load localConfig.js if it exists
const localConfigPath = path.join(__dirname, 'localConfig.js');
if (fs.existsSync(localConfigPath)) {
  const localConfig = require('./localConfig.js');
  defaultConfig = mergeWith({}, defaultConfig, localConfig, customizer);
  console.log('Loaded local configuration.');
} else {
  console.log('Loaded default configuration.');
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets/icons/icon.png');
  const trayIcon = nativeImage.createFromPath(iconPath);

  tray = new Tray(trayIcon.resize({ width: 16, height: 16 }));
  tray.setToolTip('Wave-Flex Integrator');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Wave-Flex Integrator',
      click: () => {
        if (mainWindow) mainWindow.show();
      }
    },
    { type: 'separator' },
    {
        label: 'Restart',
        click: () => {
            app.relaunch();
            app.exit(0);
        }
    },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);

  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (mainWindow) {
        if (mainWindow.isVisible()) {
            if (!config.application.minimizeToTray) {
                 mainWindow.focus();
            } else {
                 mainWindow.hide();
            }
        } else {
            mainWindow.show();
        }
    }
  });
}

/**
 * Configures the application to launch at login based on settings.
 * Handles both Development (npm start) and Production (installed .exe) paths.
 */
function updateLoginSettings() {
  const isEnabled = config.application?.startAtLogin || false;

  if (!app.isPackaged) {
    // DEVELOPMENT MODE
    // We forcefully disable auto-start in development to prevent
    // polluting the registry/startup items with the Electron binary.
    app.setLoginItemSettings({
      openAtLogin: false, // Force Disabled
      path: process.execPath,
      args: [path.resolve(__dirname)]
    });
    logger.info('Development Mode: Auto-start registration skipped/cleared to prevent double startup entries.');
  } else {
    // PRODUCTION MODE
    // In prod, process.execPath is the actual WaveFlexIntegrator.exe.
    app.setLoginItemSettings({
      openAtLogin: isEnabled,
      path: process.execPath,
      args: []
    });
    logger.info(`Updated Login Item Settings: openAtLogin=${isEnabled}, isPackaged=${app.isPackaged}`);
  }
}

/**
 * Creates the main application window.
 */
function createWindow() {
  // Safely retrieve window configuration
  const appConfig = config.application || {};
  const winConfig = appConfig.window || {};

  logger.info(`Restoring window at: x=${winConfig.x}, y=${winConfig.y}, w=${winConfig.width}, h=${winConfig.height}`);

  const shouldShow = !appConfig.startMinimized;

  mainWindow = new BrowserWindow({
    width: winConfig.width || 900,
    height: winConfig.height || 800,
    x: Number.isInteger(winConfig.x) ? winConfig.x : undefined,
    y: Number.isInteger(winConfig.y) ? winConfig.y : undefined,
    show: false,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets/icons/icon.png')
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.removeMenu();

  // --- ROBUST WINDOW STATE SAVING ---
  let saveTimeout;

  const saveWindowState = () => {
    if (!mainWindow) return;

    // Get current position and size
    const bounds = mainWindow.getBounds();

    // Update config object in memory
    if (!config.application) config.application = {};
    config.application.window = bounds;

    // Save to disk (debounced - wait 1 second after last movement)
    // This prevents writing to disk continuously while dragging the window
    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      storage.set('config', config, (error) => {
        if (error) {
          logger.error(`Failed to save window state: ${error.message}`);
        } else {
          // logger.debug('Window state saved to disk.');
        }
      });
    }, 1000);
  };

  // Listen for both move and resize events
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);

  // Handle the "X"-click
  mainWindow.on('close', (event) => {
    if (!isQuitting && config.application.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      return false;
    }
  });

  // Auto-close QSO Assistant ---
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (qsoWindow && !qsoWindow.isDestroyed()) {
      qsoWindow.close();
    }
  });

  // Create tray if it does not exist
  if (!tray) {
      createTray();
  }

  // Handle Splash and Show
  mainWindow.once('ready-to-show', () => {
    if (shouldShow) {
        setTimeout(() => {
          closeSplashWindow();
          mainWindow.show();
        }, 3500);
    } else {
        // If we start minimized, just close splash immediately
        closeSplashWindow();
    }
  });

  uiManager = new UIManager(mainWindow, logger);

  // --- Updater Logic ---
  // Check every four hours.
  const UPDATE_CHECK_INTERVAL_MS = 14400000;

  if (process.platform === 'darwin') {
    // macOS cannot update itself here. Squirrel.Mac requires the application
    // bundle to be signed with an Apple Developer ID certificate, which this
    // project does not have, so electron-updater would fail silently. Check
    // GitHub directly and let the user install manually instead.
    logger.info('Automatic updates are unavailable on macOS; using notification-only update checks.');

    checkForNewRelease(logger);

    setInterval(() => {
      logger.info('Performing periodic update check...');
      checkForNewRelease(logger);
    }, UPDATE_CHECK_INTERVAL_MS);
  } else {
    ({ autoUpdater } = require('electron-updater'));

    // Route updater diagnostics into the application log. Without this the
    // updater fails silently: neither the user nor the maintainer can see why
    // an update never arrived.
    autoUpdater.logger = logger;

    autoUpdater.on('error', (error) => {
      const details = error ? (error.stack || error.message || String(error)) : 'unknown error';
      logger.error(`Auto-updater error: ${details}`);
    });

    // checkForUpdates() also rejects on failure. The error event above already
    // logs it, so the catch here only prevents an unhandled rejection.
    autoUpdater.checkForUpdates().catch(() => {});

    setInterval(() => {
      logger.info('Performing periodic update check...');
      autoUpdater.checkForUpdates().catch(() => {});
    }, UPDATE_CHECK_INTERVAL_MS);

    autoUpdater.on('update-available', () => {
      if (mainWindow) {
        mainWindow.webContents.send('update_available');
      }
      logger.info('A new update is available.');
    });

    autoUpdater.on('update-downloaded', () => {
      logger.info('Update downloaded. Ready to install.');

      if (mainWindow && mainWindow.isVisible()) {
        // If the window is visible, show the in-app toast notification
        mainWindow.webContents.send('update_downloaded');
      } else {
        // If the window is hidden (in tray), show a system notification
        const notification = new Notification({
          title: 'Wave-Flex Integrator Update',
          body: 'A new version has been downloaded. Click to restart and install.',
          icon: path.join(__dirname, 'assets/icons/icon.png')
        });

        notification.show();

        // If user clicks the system notification, install immediately
        notification.on('click', () => {
          isQuitting = true; // Bypass tray logic
          autoUpdater.quitAndInstall();
        });
      }
    });
  }
}

/**
 * Closes the splash window and clears the reference. Without clearing it,
 * a later close() on the already destroyed BrowserWindow throws
 * "Object has been destroyed", which aborts the shutdown sequence before
 * it completes.
 */
function closeSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
  }
  splashWindow = null;
}

function createSplashWindow() {
  const appVersion = app.getVersion();

  splashWindow = new BrowserWindow({
    width: 400, // Adjust the size as needed
    height: 300,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    webPreferences: {
      nodeIntegration: false, // For security
      contextIsolation: true, // For security
    },
  });

  // Load the splash.html with the version as a query parameter
  splashWindow.loadFile(path.join(__dirname, 'splash.html'), {
    query: { version: appVersion },
  });
  splashWindow.center();
}

/**
 * Loads the configuration from storage or uses the default configuration.
 * @returns {Promise<object>} - Resolves with the loaded configuration object.
 */
function loadConfig() {
  return new Promise((resolve, reject) => {
    storage.get('config', (error, storedConfig) => {
      if (error) {
        reject(error);
        return;
      }

      // If no stored configuration, use defaultConfig
      if (Object.keys(storedConfig).length === 0) {
        console.log(
          'No stored configuration found, using default configuration.'
        );
        storedConfig = {};
      } else {
        console.log('Loaded configuration from storage.');
      }

      // Merge storedConfig with defaultConfig using mergeWith and customizer
      config = mergeWith({}, defaultConfig, storedConfig, customizer);

      // Check for missing keys in storedConfig and update if necessary
      let configUpdated = false;

      function checkAndUpdateConfig(defaultObj, storedObj) {
        for (const key in defaultObj) {
          if (!(key in storedObj)) {
            console.log(
              `Missing key in stored configuration: ${key}. Adding default value.`
            );
            storedObj[key] = defaultObj[key];
            configUpdated = true;
          } else if (
            Array.isArray(defaultObj[key]) &&
            Array.isArray(storedObj[key])
          ) {
            // Do nothing; accept stored array as is
            // If the stored array is intentionally shorter, we respect that
          } else if (
            typeof defaultObj[key] === 'object' &&
            defaultObj[key] !== null
          ) {
            if (typeof storedObj[key] !== 'object' || storedObj[key] === null) {
              console.log(
                `Mismatched type for key ${key}. Overwriting with default value.`
              );
              storedObj[key] = defaultObj[key];
              configUpdated = true;
            } else {
              checkAndUpdateConfig(defaultObj[key], storedObj[key]);
            }
          }
        }
      }

      checkAndUpdateConfig(defaultConfig, storedConfig);

      if (configUpdated) {
        storage.set('config', storedConfig, (err) => {
          if (err) {
            console.error(`Error saving updated configuration: ${err.message}`);
          } else {
            console.log('Configuration successfully updated and saved.');
          }
        });
      }

      // Merge again to include any updates made during checkAndUpdateConfig
      config = mergeWith({}, defaultConfig, storedConfig, customizer);

      resolve(config);
    });
  });
}

/**
 * Fetches station information from Wavelog.
 * @param {boolean} suppressErrors - Whether to suppress error dialogs.
 * @param {boolean} bypassBreaker - Skip the circuit breaker check and do not record
 *   success/failure (used by the startup retry so it cannot open the breaker).
 * @returns {Promise<Error|undefined>} - The caught error, if the fetch failed.
 */
async function fetchStationDetails(suppressErrors = false, bypassBreaker = false) {
  try {
    if (!stationId || !stationProfileName || !stationGridSquare || !stationCallsign) {
      // Fetch all station details in one call
      const activeStation = await wavelogClient.getActiveStation(suppressErrors, bypassBreaker);

      if (activeStation) {
        stationId = activeStation.station_id;
        stationProfileName = activeStation.station_profile_name;
        stationGridSquare = activeStation.station_gridsquare;
        stationCallsign = activeStation.station_callsign;
      } else {
        logger.warn('Could not retrieve station information from Wavelog.');
      }
    }
  } catch (error) {
    logger.error(`Error fetching station information from Wavelog: ${error instanceof Error ? error.message : error}`);
    wavelogClient.emit('stationFetchError', error); // Trigger error event
    if (!suppressErrors) {
      dialog.showErrorBox('Error', 'Error fetching station details. Please check the configuration.');
    }
    return error;
  }
}

// Delays between startup station fetch attempts (about 60 s in total).
const STARTUP_STATION_FETCH_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000];

/**
 * Fetches station information at startup, retrying on transient network errors.
 * When autostarted at login, the network may not be up yet; a single failed
 * attempt would leave stationCallsign unset and skip all radio/server setup.
 * Retries bypass the circuit breaker so they neither open it nor get blocked by it.
 * Any other failure (HTTP error, no active profile, invalid response) is not retried.
 */
async function fetchStationDetailsWithStartupRetry() {
  const maxRetries = STARTUP_STATION_FETCH_RETRY_DELAYS_MS.length;
  for (let attempt = 0; ; attempt++) {
    const error = await fetchStationDetails(true, true); // Suppress errors during startup
    if (stationCallsign || attempt >= maxRetries || isQuitting) return;

    const code = WavelogClient.getTransientNetworkErrorCode(error);
    if (!code) return;

    const delayMs = STARTUP_STATION_FETCH_RETRY_DELAYS_MS[attempt];
    logger.info(`Wavelog not reachable at startup (${code}). Retry ${attempt + 1}/${maxRetries} in ${delayMs / 1000} s.`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

// --- Single Instance Lock Logic ---
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  logger.info('Another instance is already running. Quitting this instance.');
  app.quit();
} else {
  // We have the lock. Listen for a second instance trying to start.
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    logger.info('Second instance detected. Focusing existing window.');

    // Someone tried to run a second instance, we should focus our window.
    if (mainWindow) {
      // If minimized to tray, show it
      if (!mainWindow.isVisible()) {
          mainWindow.show();
      }
      // If minimized to taskbar, restore it
      if (mainWindow.isMinimized()) {
          mainWindow.restore();
      }
      mainWindow.focus();
    } else {
        // Edge case: If window was destroyed but app is running (e.g. macOS behavior sometimes), recreate it
        createWindow();
    }
  });
}

/**
 * Initializes the application once Electron is ready.
 */
app.on('ready', () => {
  createSplashWindow();

  loadConfig()
    .then(async (config) => {
      if (isConfigValid()) {
        // --- Configuration Logging ---
        let safeConfig = redactSensitiveInfo();
        logger.debug(
          `Final Merged Configuration: ${JSON.stringify(safeConfig, null, 2)}`
        );

        // Determine whether the app has been configured.
        // The app cannot function without a working Wavelog connection, because the
        // station identity (callsign, grid, station id) is fetched from Wavelog, not
        // entered manually. We therefore base "configured" on the Wavelog URL and API
        // key being set to real values. The DX Cluster callsign is intentionally not
        // used here, since DX Cluster is optional.
        const wlUrl = (config.wavelogAPI?.URL || '').trim();
        const wlApiKey = (config.wavelogAPI?.apiKey || '').trim();

        appConfigured =
          wlUrl !== '' &&
          wlUrl !== PLACEHOLDERS.wavelogUrl &&
          wlApiKey !== '' &&
          wlApiKey !== PLACEHOLDERS.wavelogApiKey;

        if (!appConfigured) {
          logger.warn('Application is not configured yet (Wavelog URL or API key still at default). Skipping station fetch and connections.');
        }

        setUtilLogger(logger);

        // --- System & Security Setup ---
        // Initialize SSL Certificate Manager for secure local connections (HTTPS/WSS)
        const userDataPath = app.getPath('userData');
        certManager = new CertificateManager(userDataPath, logger);
        const certs = certManager.getOrCreateCertificate();

        // Apply startup settings (Start with Windows/Mac)
        updateLoginSettings();

        // Create the main window (hidden initially based on config)
        createWindow();

        // --- Client Initialization ---
        // Initialize core service clients. FlexRadio is initialized later if configured.
        wavelogClient = new WavelogClient(config, logger, mainWindow);
        dxClusterClient = new DXClusterClient(config, logger);
        qrzClient = new QRZClient(config, logger);

        // Initialize Rotator Client (MQTT)
        mqttRotatorClient = new MqttRotatorClient(config, logger);
        if (config.rotator && config.rotator.enabled) {
          // Listen for events to update UI status bar
          mqttRotatorClient.on('connected', () => {
            uiManager.sendStatusUpdate({ event: 'rotatorConnected' });
          });
          mqttRotatorClient.on('error', (err) => {
            uiManager.sendStatusUpdate({ event: 'rotatorError', error: err.message });
          });

          // Delay connection to ensure GUI is ready to receive the event
          setTimeout(() => {
            mqttRotatorClient.connect();
          }, 2000);
        }

        // Initialize Spot Cache
        augmentedSpotCache = new AugmentedSpotCache(config.augmentedSpotCache.maxSize, logger, config, wavelogClient);

        // Cache statistics are sent after each spot (see sendCacheHealthThrottled).
        // This timer keeps the UI current when no spots arrive: once shortly
        // after start, then every 5 minutes.
        setTimeout(() => {
          if (augmentedSpotCache) {
            sendCacheHealth();
            setInterval(sendCacheHealth, 300000);
          }
        }, 5000);

        // Initialize WSJT-X integration
        if (config.wsjt.enabled) {
          logger.info('WSJT-X integration is enabled.');
          wsjtClient = new WSJTClient(config, logger);
          wsjtClient.start();
        } else {
          logger.info('WSJT-X integration is disabled.');
        }

        // Attach global event listeners
        attachEventListeners();

        // Fetch station profile from Wavelog
        if (appConfigured) {
          await fetchStationDetailsWithStartupRetry(); // Suppress errors during startup
          if (isQuitting) return;
        }

        // --- FlexRadio & Server Initialization ---
        // Only initialize radio connection if a callsign is configured
        if (stationCallsign) {
          flexRadioClient = new FlexRadioClient(config, logger, stationCallsign);
          attachFlexRadioEventListeners();

          // 1. Initialize HTTP CAT Listener (Incoming QSY commands from Wavelog)
          httpCatListener = new HttpCatListener(config, logger);
          httpCatListener.onQsy((freq, mode) => {
            if (flexRadioClient) {
              // Send command to radio (Set internal qsyLock)
              const qsyResult = flexRadioClient.setSliceFrequency(freq, mode);

              logger.debug(`[OPTIMISTIC DEBUG] qsyResult.success: ${qsyResult.success}`);
              logger.debug(`[OPTIMISTIC DEBUG] activeTXSlices exists: ${!!flexRadioClient.activeTXSlices}`);
              if (flexRadioClient.activeTXSlices) {
                  logger.debug(`[OPTIMISTIC DEBUG] activeTXSlices length: ${flexRadioClient.activeTXSlices.length}`);
              } else {
                  logger.debug(`[OPTIMISTIC DEBUG] activeTXSlices is NULL or UNDEFINED`);
              }

              // Perform Optimistic Update: Push new state to UI immediately
              if (qsyResult.success && flexRadioClient.activeTXSlices && flexRadioClient.activeTXSlices.length > 0) {
                const activeSlice = { ...flexRadioClient.activeTXSlices[0] };

                activeSlice.frequency = freq / 1000000.0;
                if (mode) activeSlice.mode = mode.toUpperCase();

                logger.info(`Optimistic QSY Update: Pushing ${freq} Hz to Wavelog via WebSocket.`);
                if (wavelogWsServer) wavelogWsServer.broadcastStatus(activeSlice);
              }
              return qsyResult;
            }
            return { success: false, error: 'FlexRadio client not initialized' };
          });

          // Listen for fatal errors (like Port busy)
          httpCatListener.on('error', (err) => {
              if (err.code === 'EADDRINUSE') {
                  const port = config.catListener?.port || 54321;
                  dialog.showErrorBox(
                      'Port Conflict Detected',
                      `Unable to start the CAT Listener on port ${port}.\n\n` +
                      `Another application (like WaveLogGate) is likely already using this port.\n\n` +
                      `Please close conflicting applications or change the port in Settings.`
                  );
              }
          });

          httpCatListener.start(certs);

          // 2. Initialize Wavelog WebSocket Server (Live Frequency/Metadata broadcast)
          wavelogWsServer = new WavelogWsServer(config, logger);

          // Event: Wavelog web client connected
          wavelogWsServer.on('client-connected', () => {
            const isConnected = flexRadioClient && flexRadioClient.isConnected();
            const hasSlice = flexRadioClient && flexRadioClient.activeTXSlices?.length > 0;

            // Send immediate status update to the new client
            if (isConnected && hasSlice) {
              wavelogWsServer.broadcastStatus(flexRadioClient.activeTXSlices[0]);
            } else {
              wavelogWsServer.broadcastStatus({
                radio: config.wavelogAPI?.radioName || 'wave-flex-integrator',
                frequency: 14.000,
                mode: 'N/A',
                power: 0
              });
            }

            uiManager.sendStatusUpdate({ event: 'connectionMode', mode: 'live' });
          });

          // Event: All Wavelog clients disconnected (Revert UI to polling mode)
          wavelogWsServer.on('all-clients-disconnected', () => {
            logger.info('All Wavelog clients disconnected. Reverting UI to Polling mode.');
            uiManager.sendStatusUpdate({ event: 'connectionMode', mode: 'polling' });
          });

          // Event: Handle Lookup Trigger from Wavelog (QSO Assistant)
          wavelogWsServer.on('lookup', (data) => {
            logger.info(`External lookup trigger from Wavelog: ${data.callsign}`);
            data.radio_connected = flexRadioClient && flexRadioClient.isConnected();
            data.test_mode = IS_TEST_MODE;
            if (qsoWindow && !qsoWindow.isDestroyed()) {
              qsoWindow.webContents.send('wavelog-lookup', data);
              qsoWindow.show();
            }
          });

          wavelogWsServer.start(certs);

          // 3. Initialize Status Server (read-only localhost JSON endpoint)
          statusServer = new StatusServer(config, logger);
          statusServer.start();

          // --- CORE LOGIC: Handle Frequency Updates ---
          // Connect FlexRadio events to Wavelog outputs
          if (flexRadioClient) {
            flexRadioClient.on('sliceStatus', (slice) => {

              // 1. Check Global TX Status
              // We check the internal array maintained by FlexRadioClient.
              const activeTxSlices = flexRadioClient.activeTXSlices || [];

              if (activeTxSlices.length === 0) {
                  // Scenario: User turned off TX on all slices.
                  // Action: Send warning to UI, do NOT update Wavelog API (keep last known).
                  if (mainWindow) {
                      mainWindow.webContents.send('slice-status-update', {
                          noTx: true, // Flag to tell UI to warn
                          frequency: 0,
                          mode: ''
                      });
                  }
                  if (statusServer) statusServer.updateState(null);
                  return;
              }

              // 2. Filter: Ignore Non-TX Slices
              // If we have active TX slices, we ONLY want to process the one that is transmitting.
              // This prevents 'sub slice all' from overwriting the log with a listener frequency.
              if (!slice.tx) {
                return;
              }

              // A newly created slice is announced before the radio reports its frequency.
              // Skip it until it is fully populated, so Wavelog never receives 0 Hz.
              if (!(slice.frequency > 0)) {
                return;
              }

              // 1. WebSocket Broadcast (Immediate GUI Update)
              if (wavelogWsServer) {
                wavelogWsServer.broadcastStatus(slice);
              }

              // Update status server with current TX slice state.
              if (statusServer) statusServer.updateState(slice);

              // Send update to the UI for the status bar
              if (mainWindow) {
                mainWindow.webContents.send('slice-status-update', slice);
              }

              // 2. Update Wavelog API (Only on change)
              const isChanged = (slice.frequency !== lastRadioState.frequency) || (slice.mode !== lastRadioState.mode);

              if (isChanged) {
                if (!sliceInFlight) {
                  sliceInFlight = true;
                  wavelogClient.sendActiveSliceToWavelog(slice).then(() => onSliceSent(slice)).catch((err) => onSliceFailed(err));
                } else {
                  pendingSlice = slice;
                }
              }
            });
          }

        } else {
          logger.warn('No station callsign found; FlexRadio client will not be initialized.');
        }

        // Start main application logic
        main();

          // Update UI status after startup delay
          setTimeout(async () => {
          try {
            // Check WSJT. The socket binds asynchronously, so config.wsjt.enabled
            // only tells us that the listener was started, not that it is running.
            // Report the actual socket state instead, otherwise a bind failure
            // such as EADDRINUSE is overwritten by an unconditional WSJTEnabled.
            if (!config.wsjt.enabled) {
              uiManager.updateWSJTStatus('WSJTDisabled');
            } else if (wsjtClient && wsjtClient.isListening()) {
              uiManager.updateWSJTStatus('WSJTEnabled');
            } else {
              const wsjtError = (wsjtClient && wsjtClient.lastError)
                ? wsjtClient.lastError
                : new Error('WSJT-X listener failed to start');
              uiManager.updateWSJTStatus('WSJTError', wsjtError);
            }

            // Check DX Cluster (Force UI update if disabled)
            if (!config.dxCluster?.enabled) {
              uiManager.updateDXClusterStatus('dxClusterDisabled');
            }

            // Check Wavelog Profile
            if (stationCallsign) {
              uiManager.updateWavelogStatus('WavelogResponsive', await (wavelogClient.getStationProfileName()));
            }
          } catch (err) {
            logger.error(`Error updating startup UI status: ${err.message}`);
          }
        }, 2000);

      } else {
        // Without a valid configuration nothing below runs, which previously
        // left the splash window on screen with no main window and no
        // explanation. Tell the user instead of hanging silently.
        logger.error('Configuration is incomplete. FlexRadio host and port and the Wavelog URL, API key and radio name must all be set.');
        closeSplashWindow();
        dialog.showErrorBox(
          'Configuration Incomplete',
          'Wave-Flex Integrator cannot start because the configuration is incomplete.\n\n' +
          'The FlexRadio host and port, and the Wavelog URL, API key and radio name must all be set.\n\n' +
          'Please edit the configuration and start the application again.'
        );
        app.quit();
      }
    })
    .catch((err) => {
      console.error(`Failed to load config: ${err.message}`);
    });
});

/**
 * Checks if the essential configuration is valid.
 */
function isConfigValid() {
  // DX Cluster config is optional now. We check validity before connecting later.

  if (
    !config.flexRadio ||
    !config.flexRadio.host ||
    !config.flexRadio.port ||
    config.flexRadio.host.trim() === ''
  ) {
    return false;
  }
  if (
    !config.wavelogAPI ||
    !config.wavelogAPI.URL ||
    !config.wavelogAPI.apiKey ||
    !config.wavelogAPI.radioName ||
    config.wavelogAPI.URL.trim() === '' ||
    config.wavelogAPI.apiKey.trim() === '' ||
    config.wavelogAPI.radioName.trim() === ''
  ) {
    return false;
  }
  return true;
}

function bigIntReplacer(key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * Attaches event listeners for WSJTClient.
 */
let activeQSO = false;

function onSliceSent(sentSlice) {
  lastApiUpdate = Date.now();
  lastRadioState = { frequency: sentSlice.frequency, mode: sentSlice.mode };
  // slice.frequency is MHz throughout the application; the Wavelog API is
  // sent Hz. Log the transmitted value so the line matches what went over
  // the wire.
  logger.info(`[API-SIDE] Sent active slice to Wavelog API: ${Math.round(sentSlice.frequency * 1e6)} Hz`);
  sliceInFlight = false;
  drainPending();
}

function onSliceFailed(err) {
  logger.error(`Error sending slice to Wavelog API: ${err.message}`);
  sliceInFlight = false;
  drainPending();
}

function drainPending() {
  if (pendingSlice === null) return;
  const toSend = pendingSlice;
  pendingSlice = null;
  if (toSend.frequency === lastRadioState.frequency && toSend.mode === lastRadioState.mode) return;
  sliceInFlight = true;
  wavelogClient.sendActiveSliceToWavelog(toSend)
    .then(() => onSliceSent(toSend))
    .catch((err) => onSliceFailed(err));
}

/**
 * Sends the current spot cache statistics to the UI.
 */
function sendCacheHealth() {
  if (!augmentedSpotCache || !uiManager) return;
  lastCacheHealthSent = Date.now();
  uiManager.sendCacheHealthUpdate(augmentedSpotCache.getHealthStatus());
}

/**
 * Sends the cache statistics at most once per CACHE_HEALTH_MIN_INTERVAL_MS.
 * The first call in a quiet period sends at once; calls inside the interval
 * are folded into one trailing send, so the UI always ends on the latest
 * numbers without redrawing for every spot on a busy cluster.
 */
function sendCacheHealthThrottled() {
  if (cacheHealthTimer) return;
  const wait = CACHE_HEALTH_MIN_INTERVAL_MS - (Date.now() - lastCacheHealthSent);
  if (wait <= 0) {
    sendCacheHealth();
    return;
  }
  cacheHealthTimer = setTimeout(() => {
    cacheHealthTimer = null;
    sendCacheHealth();
  }, wait);
}

/**
 * Attaches event listeners for DXClusterClient and FlexRadioClient.
 */
function attachEventListeners() {
  dxClusterClient.on('close', () => {
    uiManager.updateDXClusterStatus('dxClusterDisconnected');
  });

  dxClusterClient.on('timeout', () => {
    uiManager.updateDXClusterStatus('dxClusterDisconnected');
  });

  dxClusterClient.on('error', (err) => {
    uiManager.updateDXClusterStatus('dxClusterError', err);
  });

  dxClusterClient.on('loggedin', async () => {
    logger.info('Logged in to DXCluster');

    try {
      // The connection can be lost during the roughly ten seconds this takes
      if (!(await dxClusterClient.sendCommandsAfterLogin())) return;
    } catch (err) {
      logger.error(`Error sending commands after login: ${err.message}`);
    }

    // Determine connection type for UI
    const isBackup = dxClusterClient.usingBackup;
    const currentServer = dxClusterClient.currentHost;

    // Send detailed status to UI
    uiManager.sendStatusUpdate({
        event: 'dxClusterConnected',
        isBackup: isBackup,
        server: currentServer
    });
  });

  dxClusterClient.on('spot', async function processSpot(spot) {
    try {
      logger.debug('Raw Spot Data:', spot);
      await augmentedSpotCache.processSpot(spot);
      logger.debug('Enriched Spot Data:', spot);
      // FlexRadio is only initialized when a station callsign was retrieved
      // from Wavelog. Without it the client is null, and calling sendSpot
      // would throw and skip the UI update below, leaving the user with no
      // spots at all even though the cluster is working.
      if (flexRadioClient) {
        await flexRadioClient.sendSpot(spot);
      }
      uiManager.sendSpotUpdate(spot);
      sendCacheHealthThrottled();
    } catch (e) {
      logger.error(`Error processing spot: ${e.message}`);
    }
  });

  // Wavelog API listener
  wavelogClient.on('stationFetched', async () => {
    try {
      uiManager.updateWavelogStatus('WavelogResponsive', await (wavelogClient.getStationProfileName()));
    } catch (err) {
      logger.error(`Error updating Wavelog status: ${err.message}`);
      uiManager.updateWavelogStatus('WavelogUnresponsive');
    }
  });

  wavelogClient.on('stationFetchError', (error) => {
    uiManager.updateWavelogStatus('WavelogUnresponsive', error);
  });

  wavelogClient.on('breakerOpen', () => {
    uiManager.updateWavelogStatus('WavelogUnresponsive');
    logger.warn('Wavelog circuit opened - Wavelog appears unavailable');
  });

  wavelogClient.on('breakerClosed', async () => {
    try {
      uiManager.updateWavelogStatus('WavelogResponsive', await wavelogClient.getStationProfileName());
      logger.info('Wavelog circuit closed - Wavelog has recovered');
    } catch (err) {
      logger.error(`Error updating UI after Wavelog recovery: ${err.message}`);
    }
  });

  if (config.wsjt.enabled) {
    // WSJT-X listener
    wsjtClient.on('status', (message) => {
      const { enabled } = message;
      if (enabled) {
        logger.info('WSJT-X is enabled');
        uiManager.updateWSJTStatus('WSJTEnabled');
      }
    });

    wsjtClient.on('error', (error) => {
      logger.error(`WSJT-X error: ${error.message}`);
      uiManager.updateWSJTStatus('WSJTError', error);
    });

    wsjtClient.on('heartbeat', (message) => {
      logger.debug(
        `WSJT-X Heartbeat received: ${JSON.stringify(message, bigIntReplacer)}`
      );
    });

    wsjtClient.on('status', (message) => {
      const { dxCall, deCall, txEnabled } = message;
      logger.debug(
        `WSJT-X Status received: ${JSON.stringify(message, bigIntReplacer)}`
      );

      if (config.wsjt.showQSO) {
        if (dxCall && deCall && txEnabled && !activeQSO) {
          activeQSO = true;
          logger.info(`WSJT-X QSO started with ${dxCall}`);
          utils.openLogQSO(dxCall, config);
        } else if (!txEnabled && activeQSO) {
          activeQSO = false;
          logger.info(`QSO ended with ${dxCall}`);
        }
      }
    });

    wsjtClient.on('decode', (message) => {
      logger.debug(
        `WSJT-X Decode received: ${JSON.stringify(message, bigIntReplacer)}`
      );
    });

    wsjtClient.on('clear', (message) => {
      logger.debug('WSJT-X Clear message received');
    });

    wsjtClient.on('qso_logged', (message) => {
      if (config.wsjt.logQSO) {
        // Handle QSO logged message here if needed
        logger.debug(`QSO Logged with ${message.dxCall}`);
        // Do not attempt to access message.adifText here
      }
    });

    wsjtClient.on('logged_adif', (message) => {
      if (config.wsjt.logQSO) {
        const adifText = message.adifText;

        function extractField(adifText, field) {
          const regex = new RegExp(`<${field}:[^>]*>([^<]*)`, 'i');
          const match = adifText.match(regex);
          return match ? match[1].trim() : null;
        }

        const dxCallsign = extractField(adifText, 'call');
        const mode = extractField(adifText, 'mode');
        const reportSent = extractField(adifText, 'rst_sent');
        const reportReceived = extractField(adifText, 'rst_rcvd');

        // Log the QSO details
        logger.info(
          `Request from WSJT-X to log QSO with ${dxCallsign} using mode ${mode}. Sent: ${reportSent}, Received: ${reportReceived}`
        );
        logger.debug(adifText);

        wavelogClient
          .sendAdifToWavelog(adifText)
          .then(() => {
            logger.debug(
              `Successfully processed QSO with ${dxCallsign}. Sent: ${reportSent}, Received: ${reportReceived}`
            );
          })
          .catch((error) => {
            logger.error(`Error sending ADIF record: ${error.message}`);
          })
          .finally(() => {
            // Not before the upload is done, or a respot would cache the old
            // status again. A failed upload only costs one extra lookup.
            augmentedSpotCache.invalidateCallsign(dxCallsign);
          });
      }
    });

    wsjtClient.on('wspr_decode', (message) => {
      logger.debug('WSJT-X WSPR Decode message received');
    });
  } else {
    uiManager.updateWSJTStatus('WSJTDisabled');
  }
}

// Attach event listeners specific to flexRadioClient
function attachFlexRadioEventListeners() {
  if (flexRadioClient) {
    flexRadioClient.on('connected', () => {
      flexWasConnected = true;
      logger.info('Connected to FlexRadio server');
      // Send connection status AND the host IP to the UI
      uiManager.sendStatusUpdate({
          event: 'flexRadioConnected',
          host: config.flexRadio.host
      });
    });

    flexRadioClient.on('disconnected', () => {
      // Only log the transition from connected; failed reconnect attempts are already
      // reported by FlexRadioClient.
      if (flexWasConnected) {
        logger.info('Disconnected from FlexRadio server');
      }
      flexWasConnected = false;
      uiManager.updateFlexRadioStatus('flexRadioDisconnected');
      if (statusServer) statusServer.updateState(null);
    });

    flexRadioClient.on('error', (error) => {
      // Unreachable radio is expected (e.g. powered off) and already logged as a warning
      if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(error.code)) {
        logger.debug(`FlexRadio error: ${error.message}`);
      } else {
        logger.error(`FlexRadio error: ${error.message}`);
      }
      uiManager.updateFlexRadioStatus('flexRadioError', error);
    });

    flexRadioClient.on('globalProfilesList', (profiles) => {
      if (mainWindow) {
        mainWindow.webContents.send('flex-global-profiles', profiles);
      }
    });
    flexRadioClient.on('externalSpotTriggered', (callsign, slot) => {
        if (qsoWindow && !qsoWindow.isDestroyed()) {
             qsoWindow.webContents.send('external-lookup', callsign, slot);
             qsoWindow.show(); // Bring window to front if hidden
        }
    });
  }
}

/**
 * Logs the connection state to the logger and updates the UI.
 * @param {string} state - The current state of the connection.
 * @param {object} server - Server configuration details.
 * @param {Error} [error=null] - Optional error object if an error occurred.
 */
function logConnectionState(state, server = {}, error = null) {
  const serverInfo = `${server.host || 'unknown'}:${server.port || 'unknown'}`;

  if (error && error instanceof Error) {
    logger.error(`Error while connecting to ${serverInfo}: ${error.message}`);
  } else {
    logger.info(`Connection state: ${state} to ${serverInfo}`);
  }

  uiManager.sendStatusUpdate({
    event: 'connectionState',
    state,
    server: serverInfo,
    error: error ? error.message : null,
  });
}

/**
 * Gracefully shuts down the application by closing connections.
 */
async function shutdown() {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  try {
    if (logger) {
      logger.info('Received shutdown signal, closing connections...');
    } else {
      console.log('Received shutdown signal, closing connections...');
    }

    if (dxClusterClient) {
      dxClusterClient.close();
    }

    if (flexRadioClient) {
      await flexRadioClient.disconnect();
    }

    if (wsjtClient) {
      wsjtClient.stop();
    }

    if (httpCatListener) {
      httpCatListener.stop();
    }
    if (wavelogWsServer) {
      wavelogWsServer.stop();
    }
    if (statusServer) {
      statusServer.stop();
    }

    if (mainWindow) {
      mainWindow.close();
    }

    closeSplashWindow();

    if (logger) {
      logger.info('Shutdown complete.');
    } else {
      console.log('Shutdown complete.');
    }
  } catch (error) {
    if (logger) {
      logger.error(`Error during shutdown: ${error.message}`);
    } else {
      console.error(`Error during shutdown: ${error.message}`);
    }
  } finally {
    app.quit();
  }
}

app.on('before-quit', () => {
  isQuitting = true;
  shutdown();
});

/**
 * Main function to start services.
 */
function main() {
  if (appConfigured) {
    // Now check for missing station values
    const missingValues = [];
    if (!stationId) missingValues.push('Station ID');
    if (!stationProfileName) missingValues.push('Station Profile Name');
    if (!stationGridSquare) missingValues.push('Station Grid Square');
    if (!stationCallsign) missingValues.push('Station Callsign');

    if (missingValues.length > 0) {
      const message = `Some station configuration values normally retrieved from Wavelog are missing: ${missingValues.join(', ')}. Please verify the Station Setup in Wavelog.`;
      logger.warn(message);
      dialog.showErrorBox('Station Configuration Error', message);
    } else {
      // If everything is configured, start the services
      flexRadioClient.connect();

      // DX Cluster is optional. Only connect if enabled, with a real host and a
      // real callsign (not the placeholder). This prevents logging in to the cluster
      // with 'YOUR-CALLSIGN-HERE' now that appConfigured no longer depends on it.
      const dxHost = (config.dxCluster?.host || '').trim();
      const dxCallsign = (config.dxCluster?.callsign || '').trim();
      const dxCallsignConfigured =
        dxCallsign !== '' && dxCallsign !== PLACEHOLDERS.dxClusterCallsign;

      if (
        config.dxCluster &&
        config.dxCluster.enabled &&
        dxHost !== '' &&
        dxCallsignConfigured
      ) {
        dxClusterClient.connect().catch((err) => {
          logger.error(`DX Cluster connection attempt failed: ${err.message}`);
        });
      } else {
        if (!config.dxCluster?.enabled) {
            logger.info('DX Cluster is disabled in configuration. Skipping connection.');
            uiManager.updateDXClusterStatus('dxClusterDisabled');
        } else {
            logger.info('DX Cluster configuration is incomplete. Skipping connection.');
            // Optional: You could send a specific error status here too if desired
        }
      }

      // Connections seldom survive a suspend, but the sockets still look open.
      // Both calls do nothing for a client that was never started.
      powerMonitor.on('resume', () => {
        if (isShuttingDown) return;
        logger.info('System resumed from suspend. Reconnecting to DX Cluster and FlexRadio.');
        if (dxClusterClient) dxClusterClient.reconnect(RESUME_RECONNECT_DELAY_MS);
        if (flexRadioClient) flexRadioClient.reconnect(RESUME_RECONNECT_DELAY_MS);
      });

      // Auto-open QSO Assistant?
      if (config.application?.autoOpenQSO) {
          createQSOWindow();
      }

      // --- Dedicated Heartbeat Loop (Every 5 minutes) ---
      setInterval(() => {
        // Only send heartbeat if radio is actually connected and has a slice
        // activeTXSlices is null until the radio has reported its first TX slice
        if (flexRadioClient && flexRadioClient.isConnected() && flexRadioClient.activeTXSlices?.length > 0) {
            const slice = flexRadioClient.activeTXSlices[0];
            const now = Date.now();
            const timeElapsed = now - lastApiUpdate;

            // Double check to not spam if a change JUST happened
            if (timeElapsed > 250000 && !sliceInFlight) { // > 4 minutes roughly
                sliceInFlight = true;
                wavelogClient.sendActiveSliceToWavelog(slice).then(() => onSliceSent(slice)).catch((err) => onSliceFailed(err));
            }
        }
      }, 300000); // Check every 5 minutes

      logger.info('All services started successfully.');
    }
  }
}

/**
 * Handles IPC request to get the current configuration.
 */
ipcMain.handle('get-config', async (event) => {
  return new Promise((resolve, reject) => {
    storage.get('config', (error, storedConfig) => {
      if (error) {
        if (logger) {
          logger.error(`Error retrieving configuration: ${error.message}`);
        } else {
          console.error(`Error retrieving configuration: ${error.message}`);
        }
        reject(error);
      } else {
        const mergedConfig = mergeWith(
          {},
          defaultConfig,
          storedConfig,
          customizer
        );
        resolve(mergedConfig);
      }
    });
  });
});

/**
 * Handles IPC request to reset configuration to defaults.
 */
ipcMain.handle('reset-config-to-defaults', async (event) => {
  return new Promise((resolve, reject) => {
    storage.remove('config', (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
});

/**
 * Handles IPC request to update the configuration.
 * @param {object} event - The IPC event.
 * @param {object} newConfig - The new configuration object.
 * @returns {Promise<void>} - Resolves when the configuration is updated.
 */
ipcMain.handle('update-config', async (event, newConfig) => {
  // The current configuration must be part of the merge. The settings form
  // only serializes the fields it displays, so without this layer every key
  // it does not send is silently dropped, including window positions written
  // by the move handlers.
  const updatedConfig = mergeWith({}, defaultConfig, config || {}, newConfig, customizer);

  return new Promise((resolve, reject) => {
    storage.set('config', updatedConfig, (error) => {
      if (error) {
        if (logger) {
          logger.error(`Error saving configuration: ${error.message}`);
        } else {
          console.error(`Error saving configuration: ${error.message}`);
        }
        reject(error);
      } else {
        if (logger) {
          logger.info('Configuration updated successfully.');
        } else {
          console.log('Configuration updated successfully.');
        }

        // --- Update global config in memory immediately ---
        config = updatedConfig;

        // Apply auto-start setting immediately
        updateLoginSettings();

        // --- Propagate config to clients that need live updates ---
        if (qrzClient) {
            qrzClient.config = config;
        }
        if (mqttRotatorClient) {
            mqttRotatorClient.setConfig(config);
        }
        resolve();
      }
    });
  });
});

/**
 * Handles IPC request to get the application version.
 */
ipcMain.handle('get-app-version', async (event) => {
  return app.getVersion();
});

/**
 * Handles IPC request to check if the app is packaged (Production) or not (Development).
 */
ipcMain.handle('is-packaged', () => {
  return app.isPackaged;
});

/**
 * Handles IPC request to get Station Location details.
 */
ipcMain.handle('get-station-details', async (event) => {
  if (appConfigured) {
    try {
      // Check if the station variables are already fetched

      await fetchStationDetails(true); // Suppress errors

      // If we have the station details, format and return them
      if (stationId && stationProfileName && stationGridSquare && stationCallsign) {
        const stationDetails = `
          Station ID: ${stationId},
          Station Name: ${stationProfileName},
          Station Grid Square: ${stationGridSquare},
          Station Callsign: ${stationCallsign}
        `;
        return stationDetails.trim(); // Return the formatted string
      } else {
        // Identify which values are missing
        const missingValues = [];
        if (!stationId) missingValues.push('Station ID');
        if (!stationProfileName) missingValues.push('Station Name');
        if (!stationGridSquare) missingValues.push('Station Grid Square');
        if (!stationCallsign) missingValues.push('Station Callsign');

        const errorMessage = `Missing data: ${missingValues.join(', ')}`;
        logger.warn(errorMessage);
        return errorMessage; // Return a message indicating missing values
      }
    } catch (error) {
      logger.error(`Error in get-station-details handler: ${error.message}`);
      return 'Error fetching station details. Please check the configuration.';
    }
  }
});

ipcMain.handle('fetch-global-profiles', async () => {
  if (flexRadioClient && flexRadioClient.isConnected()) {
    flexRadioClient.getGlobalProfiles();
    return { success: true };
  }
  return { success: false, error: 'Not connected' };
});

ipcMain.handle('load-global-profile', async (event, profileName) => {
  if (flexRadioClient && flexRadioClient.isConnected()) {
    flexRadioClient.loadGlobalProfile(profileName);
    return { success: true };
  }
  return { success: false, error: 'Not connected' };
});

/**
 * Handles IPC request to quit and install the update.
 */
ipcMain.handle('install-update', async () => {
  if (!autoUpdater) {
    logger.warn('Install requested, but the automatic updater is not active on this platform.');
    return;
  }

  logger.info('User requested install. Quitting and installing...');
  isQuitting = true; // Bypass tray logic to allow update
  autoUpdater.quitAndInstall();
});

// --- QSO Assistant IPC Handlers ---

ipcMain.handle('open-qso-assistant', () => {
  createQSOWindow();
});

/**
 * Returns the current connection status of the FlexRadio.
 * Used by QSO Assistant to enable/disable buttons.
 */
ipcMain.handle('get-radio-status', () => {
  return flexRadioClient && flexRadioClient.isConnected();
});

// slot is the band and mode of a clicked spot. Without it, the TX slice decides.
ipcMain.handle('lookup-callsign', async (event, callsign, slot) => {
  logger.info(`Performing lookup for: ${callsign}`);

  // Check radio status
  const isRadioConnected = flexRadioClient && flexRadioClient.isConnected();

  // 1. Start requests in parallel
  const { band, mode } = slot || augmentedSpotCache.slotFromSlice(
    isRadioConnected ? flexRadioClient.activeTXSlices?.[0] : null
  );
  const wavelogPromise = wavelogClient.lookupCallsign(callsign, band, mode);

  let qrzPromise = Promise.resolve(null);
  if (config.qrz && config.qrz.enabled) {
      qrzPromise = qrzClient.lookup(callsign);
  }

  // 2. Wait for results
  const [wlData, qrzData] = await Promise.all([wavelogPromise, qrzPromise]);

  // 3. Merge Data
  let finalData = wlData || (qrzData ? { callsign: qrzData.callsign } : null);

  if (!finalData) {
      logger.warn(`Lookup failed for ${callsign} in both Wavelog and QRZ.`);
      return null;
  }

  // Inject Radio Status into response
  finalData.radio_connected = isRadioConnected;

  let dxLat = null;
  let dxLon = null;
  let precision = 'none';

  // --- Hybrid Strategy: QRZ overrides Geography ---
  // --- Hybrid Strategy: QRZ overrides Geography ---
  if (qrzData) {
      logger.info(`QRZ Data found: ${qrzData.name}, Grid: ${qrzData.grid}`);

      if (qrzData.name) finalData.name = qrzData.name;
      if (qrzData.grid) finalData.gridsquare = qrzData.grid;
      if (qrzData.image) finalData.image = qrzData.image;

      // Only overwrite if QRZ provides a valid string, otherwise keep Wavelog's value
      if (qrzData.country && qrzData.country.trim() !== '') {
          finalData.dxcc = qrzData.country;
      }

      if (qrzData.lat && qrzData.lon) {
          dxLat = parseFloat(qrzData.lat);
          dxLon = parseFloat(qrzData.lon);
          precision = 'exact (QRZ)';
      }
  }

  // Fallback to Wavelog coords
  if (dxLat === null) {
      if (finalData.latlng && Array.isArray(finalData.latlng) && finalData.latlng.length === 2) {
          dxLat = parseFloat(finalData.latlng[0]);
          dxLon = parseFloat(finalData.latlng[1]);
          precision = 'exact (Wavelog)';
      } else if (finalData.dxcc_lat) {
          dxLat = parseFloat(finalData.dxcc_lat);
          dxLon = parseFloat(finalData.dxcc_long);
          precision = 'country';
      }
  }

  // 4. Calculate Bearing
  if (dxLat !== null && dxLon !== null && !isNaN(dxLat) && !isNaN(dxLon)) {
      try {
          const myGrid = await wavelogClient.getStationGridsquare();
          if (myGrid) {
              const myCoords = wavelogClient.gridToLatLon(myGrid);
              if (myCoords) {
                  const result = wavelogClient.calculateBearingDistance(
                      myCoords.lat, myCoords.lon, dxLat, dxLon
                  );

                  finalData.bearing = result.bearing;
                  finalData.distance = result.distance;

                  finalData.bearing_lp = (result.bearing + 180) % 360;
                  finalData.distance_lp = Math.round(40075 - result.distance); // Earth circumference - SP

                  finalData.calc_precision = precision;
                  logger.info(`Calculated: ${result.bearing} deg, ${result.distance} km (${precision})`);
              }
          }
      } catch (err) {
          logger.error(`Error calculating bearing: ${err.message}`);
      }
  }

  return finalData;
});

// --- Media IPC Handlers for QSO Assistant ---

/**
 * Opens an external URL in the default system browser.
 */
ipcMain.handle('open-external-link', async (event, url) => {
  if (url) {
    await shell.openExternal(url);
  }
});

/**
 * Opens a modal window to display the profile image in full size.
 */
ipcMain.handle('open-image-window', (event, imageUrl) => {
  if (!imageUrl) return;

  const imgWin = new BrowserWindow({
    width: 800,
    height: 800,
    title: 'Profile Image',
    icon: path.join(__dirname, 'assets/icon.png'), // Optional, if you have an icon
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  imgWin.setMenu(null); // Remove menu bar completely
  imgWin.loadURL(imageUrl);
});

ipcMain.handle('rotate-rotor', (event, bearing) => {
  logger.info(`ROTATOR CONTROL: Request to rotate to ${bearing} deg`);

  if (mqttRotatorClient) {
      mqttRotatorClient.rotate(bearing);
  } else {
      logger.warn("Rotator client not initialized or disabled.");
  }
});

ipcMain.handle('log-qso', (event, callsign) => {
  utils.openLogQSO(callsign, config);
});

ipcMain.handle('send-dx-spot', async (event, { callsign, comment }) => {
    const isConnected = flexRadioClient && flexRadioClient.isConnected();
    const hasSlice = flexRadioClient && flexRadioClient.activeTXSlices && flexRadioClient.activeTXSlices.length > 0;

    if (!isConnected && !IS_TEST_MODE) {
        return { success: false, error: "Radio not connected" };
    }

    try {
        let freqKHz;

        if (isConnected && hasSlice) {
            // Real radio frequency
            const freqHz = flexRadioClient.activeTXSlices[0].frequency * 1e6;
            freqKHz = (freqHz / 1000).toFixed(1);
        } else if (IS_TEST_MODE) {
            // Fake frequency for testing
            freqKHz = "14055.0"; // Valid 20m frequency
            logger.info(`[TEST] Sending Spot for ${callsign} on ${freqKHz} kHz`);
        } else {
             return { success: false, error: "No Active TX Slice" };
        }

        // Send the spot via DX Cluster Client
        // Note: This requires the DX Cluster to be actually connected!
        dxClusterClient.sendDxSpot(freqKHz, callsign, comment);
        return { success: true };

    } catch (err) {
        return { success: false, error: err.message };
    }
});

/**
 * Handles certificate installation request from UI.
 */
ipcMain.handle('install-certificate', async () => {
    if (certManager) {
        return await certManager.installOnWindows();
    }
    return false;
});

/**
 * Formats a thrown value for the log, preferring the stack trace. The
 * message alone rarely identifies where the failure originated.
 * @param {unknown} value
 * @returns {string}
 */
function formatThrown(value) {
  if (value instanceof Error) {
    return value.stack || `${value.name}: ${value.message}`;
  }
  return String(value);
}

// Handle uncaught exceptions. The application deliberately keeps running:
// it is a long-running background integration, and a stray failure in one
// asynchronous callback should not take down cluster and QSO logging.
process.on('uncaughtException', (error) => {
  const details = formatThrown(error);
  if (logger) {
    logger.error(`Uncaught Exception: ${details}`);
  } else {
    console.error(`Uncaught Exception: ${details}`);
  }
});

// Handle unhandled promise rejections. The promise object itself carries no
// useful information in a log line, so only the rejection reason is written.
process.on('unhandledRejection', (reason) => {
  const details = formatThrown(reason);
  if (logger) {
    logger.error(`Unhandled Rejection: ${details}`);
  } else {
    console.error(`Unhandled Rejection: ${details}`);
  }
});

/**
 * Creates or Focuses the QSO Assistant Window.
 */
function createQSOWindow() {
  if (qsoWindow) {
    qsoWindow.focus();
    return;
  }

  const qsoConfig = config.application?.qsoWindow || {};

  qsoWindow = new BrowserWindow({
    width: qsoConfig.width || 400,
    height: qsoConfig.height || 500,
    x: qsoConfig.x,
    y: qsoConfig.y,
    show: false,
    frame: true, // Keep frame for moving
    autoHideMenuBar: true,
    alwaysOnTop: false, // User choice later
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  qsoWindow.loadFile(path.join(__dirname, 'qso_assistant.html'));
  qsoWindow.removeMenu();

  qsoWindow.once('ready-to-show', () => {
    qsoWindow.show();
  });

  // Save state on close
  let saveTimeout;
  const saveState = () => {
    if (!qsoWindow) return;
    const bounds = qsoWindow.getBounds();
    if (!config.application) config.application = {};
    config.application.qsoWindow = bounds;

    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
        storage.set('config', config, (err) => {
            if(err) logger.error("Failed to save QSO window state");
        });
    }, 1000);
  };

  qsoWindow.on('resize', saveState);
  qsoWindow.on('move', saveState);

  qsoWindow.on('closed', () => {
    qsoWindow = null;
  });
}