'use strict';
const { EventEmitter } = require('events');
const fetch = require('node-fetch');

const WAVELOG_TIMEOUT_MS = 8000;
const BREAKER_FAILURE_THRESHOLD = 3;
const PROBE_INITIAL_DELAY_MS = 10000;
const PROBE_BACKOFF_FACTOR = 2;
const PROBE_BACKOFF_CAP_MS = 120000;
// Socket/DNS error codes that indicate the network is not (yet) available.
// Used to decide whether a failed station fetch at startup is worth retrying.
const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ECONNRESET',
  'WAVELOG_TIMEOUT', // Set by getActiveStation when its request is aborted
]);

class WavelogClient extends EventEmitter {
  /**
   * Constructor for the WavelogClient class.
   * @param {object} config - The configuration object containing Wavelog server info.
   * @param {object} logger - The logger instance to use for logging.
   * @param {BrowserWindow} mainWindow - The main Electron BrowserWindow instance.
   */
  constructor(config, logger, mainWindow) {
    super();
    this.config = config;
    this.logger = logger || console; // Default to console if no logger is provided
    this.activeStationData = null; // Cache the active station data
    this.mainWindow = mainWindow; // Store reference to main window
    this.fetchPromise = null; // Promise for ongoing fetch
    this._breakerState = 'CLOSED';
    this._failureCount = 0;
    this._probeDelay = PROBE_INITIAL_DELAY_MS;
    this._probeTimerId = null;
  }

  /**
   * Handles errors by logging them. Modal dialogs were removed in Phase 1 to
   * keep the main process event loop unblocked during Wavelog failures.
   * @param {string} errorMessage - The error message.
   * @param {boolean} throwError - Whether to throw the error or not.
   */
  handleError(errorMessage, throwError = true) {
    this.logger.error(errorMessage);
    if (throwError) {
      throw new Error(errorMessage);
    }
  }

  _checkBreaker() {
    if (this._breakerState !== 'CLOSED') {
      const err = new Error('Wavelog is currently unavailable (circuit open)');
      err.code = 'CIRCUIT_OPEN';
      throw err;
    }
  }

  _recordSuccess() {
    this._failureCount = 0;
  }

  _recordFailure(err) {
    if (err && err.code === 'CIRCUIT_OPEN') return;
    this._failureCount++;
    if (this._failureCount >= BREAKER_FAILURE_THRESHOLD && this._breakerState === 'CLOSED') {
      this._breakerState = 'OPEN';
      this.logger.warn('Wavelog circuit breaker opened after consecutive failures');
      this.emit('breakerOpen');
      this._scheduleProbe();
    }
  }

  isCircuitOpen() {
    return this._breakerState !== 'CLOSED';
  }

  /**
   * Returns the transient network error code for an error rejected by getActiveStation,
   * or null if the error is not a transient network failure.
   * node-fetch v2 puts the system error code on error.code; native fetch (undici)
   * puts it on error.cause.code, so both are checked. HTTP errors, invalid JSON
   * (e.g. a Cloudflare Access login page) and SyntaxErrors carry no such code and
   * are therefore never classified as transient.
   * @param {Error} error - The rejected error.
   * @returns {string|null} - The transient error code, or null.
   */
  static getTransientNetworkErrorCode(error) {
    if (!error) return null;
    const code = error.code ?? error.cause?.code;
    return TRANSIENT_NETWORK_ERROR_CODES.has(code) ? code : null;
  }

  /**
   * Returns an error whose message has the API key replaced with [REDACTED].
   * node-fetch includes the request URL in its error messages, and the
   * station_info URL contains the API key. name, code, errno, type and cause are
   * preserved so getTransientNetworkErrorCode still classifies the error.
   * @param {Error} error - The original error.
   * @returns {Error} - The original error if it does not contain the key, else a redacted copy.
   */
  _redactApiKey(error) {
    const apiKey = this.config.wavelogAPI.apiKey;
    if (!apiKey || typeof error?.message !== 'string' || !error.message.includes(apiKey)) {
      return error;
    }
    const redacted = new Error(
      error.message.replaceAll(apiKey, '[REDACTED]'),
      error.cause !== undefined ? { cause: error.cause } : undefined
    );
    redacted.name = error.name;
    if (error.code !== undefined) redacted.code = error.code;
    if (error.errno !== undefined) redacted.errno = error.errno;
    if (error.type !== undefined) redacted.type = error.type;
    return redacted;
  }

  _scheduleProbe() {
    if (this._probeTimerId !== null) return;
    this._probeTimerId = setTimeout(() => this._runProbe(), this._probeDelay);
  }

  async _runProbe() {
    this._breakerState = 'HALF_OPEN'; // synchronous, before any await
    this._probeTimerId = null;
    // Clear cache so the probe forces a real network call, not a cache hit.
    // Fields cleared: activeStationData (cache), fetchPromise (in-flight dedup), fetchFailed (stale flag).
    this.activeStationData = null;
    this.fetchPromise = null;
    this.fetchFailed = false;
    try {
      await this.getActiveStation(false, true);
      this._breakerState = 'CLOSED';
      this._failureCount = 0;
      this._probeDelay = PROBE_INITIAL_DELAY_MS;
      this.emit('breakerClosed');
    } catch (err) {
      this._breakerState = 'OPEN';
      this._probeDelay = Math.min(this._probeDelay * PROBE_BACKOFF_FACTOR, PROBE_BACKOFF_CAP_MS);
      this._scheduleProbe();
    }
  }

  /**
   * Sends the active TX slice information to the Wavelog server.
   * @param {Slice} activeTXSlice - The active TX slice object.
   * @returns {Promise<void>} - Resolves when the data is sent.
   */
  async sendActiveSliceToWavelog(activeTXSlice) {
    try {
      this._checkBreaker();
      const xitAdjustment = activeTXSlice.xit_on ? activeTXSlice.xit_freq : 0;
      const adjustedFrequencyHz = Math.round(
        activeTXSlice.frequency * 1e6 + xitAdjustment
      );

      const payload = {
        key: this.config.wavelogAPI.apiKey,
        radio: this.config.wavelogAPI.multiFlexEnabled && activeTXSlice.stationName !== ''
          ? `${this.config.wavelogAPI.radioName} (${activeTXSlice.stationName})`
          : `${this.config.wavelogAPI.radioName}`,
        frequency: adjustedFrequencyHz,
        mode: activeTXSlice.mode,
      };

      const baseURL = this.config.wavelogAPI.URL.replace(/\/$/, '');
      const fullURL = `${baseURL}/api/radio`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), WAVELOG_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(fullURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        throw fetchErr.name === 'AbortError' || fetchErr.type === 'aborted'
          ? new Error('Wavelog request timed out')
          : fetchErr;
      }

      if (!response.ok) {
        // Throw directly so the outer catch handles this error exactly once.
        throw new Error(`Failed to send active TX slice to Wavelog: HTTP ${response.status}`);
      }
      this.logger.info(
        `Successfully sent active TX slice to Wavelog: Frequency ${adjustedFrequencyHz} Hz, Mode ${activeTXSlice.mode}`
      );
      this._recordSuccess();
    } catch (error) {
      this._recordFailure(error);
      const errorMessage = `Error in sendActiveSliceToWavelog: ${error.message}`;
      this.handleError(errorMessage);
    }
  }

  /**
   * Fetches and caches the active station data from Wavelog API.
   * Implements promise caching to prevent multiple simultaneous fetches.
   * @param {boolean} suppressErrors - Whether to suppress error dialogs (legacy, unused inside method).
   * @param {boolean} _probeMode - Internal flag; skips breaker check and record calls. True when called from
   *   _runProbe or from the startup retry in main.js, whose attempts must not feed the breaker.
   * @returns {Promise<object>} - The active station data object.
   */
  async getActiveStation(suppressErrors = false, _probeMode = false) {
    if (!_probeMode) {
      this._checkBreaker();
    }
    // Return cached data if available
    if (this.activeStationData !== null) {
      return this.activeStationData;
    }

    // If a fetch is already in progress, return the existing promise
    if (this.fetchPromise) {
      return this.fetchPromise;
    }

    // Start a new fetch and store the promise
    this.fetchPromise = new Promise(async (resolve, reject) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), WAVELOG_TIMEOUT_MS);

      try {
        const apiKey = this.config.wavelogAPI.apiKey;
        const baseURL = this.config.wavelogAPI.URL.replace(/\/$/, '');
        const fullURL = `${baseURL}/api/station_info/${apiKey}`;

        const response = await fetch(fullURL, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
          },
          signal: controller.signal,
        });
        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorMessage = new Error(`Failed to fetch station profile info: HTTP ${response.status}`);
          this.handleError(errorMessage, false);
          this.fetchFailed = true;
          this.fetchPromise = null; // Reset the fetchPromise
          if (!_probeMode) this._recordFailure(errorMessage);
          reject(errorMessage);
          this.emit('stationFetchError', errorMessage);
          return;
        }

        const data = await response.json();
        if (Array.isArray(data)) {
          const activeStation = data.find((station) => station.station_active == '1');
          if (activeStation) {
            this.activeStationData = activeStation;
            this.emit('stationFetched');
            this.logger.info(`Active Station ID: ${activeStation.station_id}`);
            this.logger.info(`Station Callsign: ${activeStation.station_callsign}`);
            this.logger.info(`Station Profile Name: ${activeStation.station_profile_name}`);
            this.logger.info(`Station Grid Square: ${activeStation.station_gridsquare}`);
            this.fetchPromise = null; // Reset the fetchPromise
            if (!_probeMode) this._recordSuccess();
            resolve(this.activeStationData);
          } else {
            const errorMessage = 'No active station profile found.';
            this.handleError(errorMessage, false);
            this.fetchFailed = true;
            this.fetchPromise = null; // Reset the fetchPromise
            if (!_probeMode) this._recordSuccess();
            resolve(null);
          }
        } else {
          const errorMessage = 'Invalid response format.';
          this.handleError(errorMessage, false);
          this.fetchFailed = true;
          this.fetchPromise = null; // Reset the fetchPromise
          if (!_probeMode) this._recordSuccess();
          resolve(null);
        }
      } catch (error) {
        clearTimeout(timeoutId);
        const wrappedError = this._redactApiKey(error.name === 'AbortError' || error.type === 'aborted'
          ? Object.assign(new Error('Wavelog request timed out'), { code: 'WAVELOG_TIMEOUT' })
          : error);
        const errorMessage = `Error in getActiveStation: ${wrappedError.message}`;
        this.handleError(errorMessage, false);
        this.fetchFailed = true;
        this.fetchPromise = null; // Reset the fetchPromise
        if (!_probeMode) this._recordFailure(wrappedError);
        this.emit('stationFetchError', wrappedError);
        reject(wrappedError);
      }
    });

    return this.fetchPromise;
  }

  /**
   * Gets the active station ID.
   * @returns {Promise<string>} - The station ID.
   */
  async getStationId() {
    if (this.activeStationData === null) {
      await this.getActiveStation();
    }
    return this.activeStationData.station_id;
  }

  /**
   * Gets the active station profile name.
   * @returns {Promise<string>} - The station profile name.
   */
  async getStationProfileName() {
    if (this.activeStationData === null) {
      await this.getActiveStation();
    }
    if (this.activeStationData === null) {
      return null;
    }
    return this.activeStationData.station_profile_name;
  }

  /**
   * Gets the active station gridsquare.
   * @returns {Promise<string>} - The station gridsquare.
   */
  async getStationGridsquare() {
    if (this.activeStationData === null) {
      await this.getActiveStation();
    }
    return this.activeStationData.station_gridsquare;
  }

  /**
   * Gets the active station callsign.
   * @returns {Promise<string>} - The station callsign.
   */
  async getStationCallsign() {
    if (this.activeStationData === null) {
      await this.getActiveStation();
    }
    return this.activeStationData.station_callsign;
  }

  /**
   * Fetches the active station profile ID from Wavelog API.
   * Caches the result to avoid redundant calls.
   * @returns {Promise<number>} - The active station profile ID.
   */
  async getActiveStationProfileId() {
    return await this.getStationId();
  }

  /**
   * Sends an ADIF record to Wavelog server for logging.
   * @param {string} adifString - The ADIF record as a string.
   * @returns {Promise<void>} - Resolves when the data is sent.
   */
  async sendAdifToWavelog(adifString) {
    try {
      this._checkBreaker();
      // Parse the ADIF string
      const parsedAdif = this.parseAdif(adifString);
      this.logger.debug('Parsed ADIF:', parsedAdif);

      // Get the station_callsign from the ADIF record, if present
      const adifStationCallsign = parsedAdif['station_callsign']
        ? parsedAdif['station_callsign'].trim()
        : null;

      // Get the gridsquare from the ADIF record, if present
      const adifMyGridsquare = parsedAdif['my_gridsquare']
        ? parsedAdif['my_gridsquare'].trim()
        : null;

      // Get the active station callsign and gridsquare from Wavelog
      const activeStationCallsign = (await this.getStationCallsign()).trim();
      const activeStationGridsquare = (await this.getStationGridsquare()).trim();

      // Compare the station callsigns, if present, ignoring case
      if (
        adifStationCallsign !== null &&
        adifStationCallsign.toLowerCase() !== activeStationCallsign.toLowerCase()
      ) {
        const errorMessage = `Cannot send ADIF record to Wavelog: The station callsign in the ADIF record (${adifStationCallsign}) does not match the active station callsign in Wavelog (${activeStationCallsign}).`;
        this.handleError(errorMessage, false); // Don't throw the error again
        return; // Stop execution to prevent double error
      } else {
        this.logger.debug('Station callsigns match or not present.');
      }

      // Compare the gridsquares, if present, ignoring case
      if (
        adifMyGridsquare !== null &&
        adifMyGridsquare.toLowerCase() !== activeStationGridsquare.toLowerCase()
      ) {
        const errorMessage = `Cannot send ADIF record to Wavelog: The gridsquare in the ADIF record (${adifMyGridsquare}) does not match the active station gridsquare in Wavelog (${activeStationGridsquare}).`;
        this.handleError(errorMessage, false); // Don't throw the error again
        return; // Stop execution to prevent double error
      } else {
        this.logger.debug('Gridsquares match or not present.');
      }

      // Clean up the ADIF string by trimming whitespace or excess newlines
      const cleanAdifString = adifString.replace(/\n/g, ' ').trim();
      this.logger.debug(`Cleaned ADIF String: ${cleanAdifString}`);

      // Validate the ADIF string before proceeding
      const validatedAdif = this.validateAdif(cleanAdifString);
      this.logger.debug('Validated ADIF:', validatedAdif);

      // Get the active station profile ID
      const stationProfileId = await this.getStationId();

      const payload = {
        key: this.config.wavelogAPI.apiKey,
        station_profile_id: stationProfileId,
        type: 'adif',
        string: cleanAdifString,
      };

      // Log the payload before sending it
      this.logger.debug(
        `Sending ADIF payload to Wavelog: ${JSON.stringify({ ...payload, key: '[REDACTED]' })}`
      );

      const baseURL = this.config.wavelogAPI.URL.replace(/\/$/, '');
      const fullURL = `${baseURL}/api/qso`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), WAVELOG_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(fullURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        throw fetchErr.name === 'AbortError' || fetchErr.type === 'aborted'
          ? new Error('Wavelog request timed out')
          : fetchErr;
      }

      if (!response.ok) {
        const errorText = await response.text();
        const errorMessage = `Failed to send ADIF record to Wavelog: HTTP ${response.status} - ${errorText}`;
        this._recordFailure(new Error(errorMessage));
        this.handleError(errorMessage, false); // Don't throw, just handle the error
        return; // Stop execution
      } else {
        this._recordSuccess();
        const responseData = await response.json();
        this.logger.debug(`Wavelog response: ${JSON.stringify(responseData)}`); // Log full response data

        // Check if the response contains the adif_errors field
        if (responseData.hasOwnProperty('adif_errors')) {
          if (responseData.adif_errors === 0) {
            // ADIF was successfully processed
            this.logger.debug(
              `Successfully sent ADIF record to Wavelog with no errors.`
            );
          } else {
            // There were errors in ADIF processing
            const errorMessage = `Wavelog returned adif_errors: ${responseData.adif_errors}. The ADIF record was not processed successfully.`;
            this.handleError(errorMessage, false); // Handle the error, don't throw
            return; // Stop execution
          }
        } else if (
          responseData.status === 'OK' ||
          responseData.status === 'created'
        ) {
          // Fallback if adif_errors is not present, but status is OK/created
          this.logger.debug(`Successfully sent ADIF record to Wavelog.`);
        } else {
          const errorMessage = `Wavelog returned an error: ${JSON.stringify(
            responseData
          )}`;
          this.handleError(errorMessage, false); // Handle the error, don't throw
          return; // Stop execution
        }
      }
    } catch (error) {
      this._recordFailure(error);
      const errorMessage = `Error in sendAdifToWavelog: ${error.message}`;
      this.handleError(errorMessage);
    }
  }

  parseAdif(adifString) {
    const adifPattern = /<([^:>]+)(?::(\d+))?>([^<]*)/gi;
    const result = {};

    let match;
    while ((match = adifPattern.exec(adifString)) !== null) {
      const field = match[1].toLowerCase();
      const length = match[2] ? parseInt(match[2], 10) : null;
      let value = match[3];
      if (length !== null) {
        value = value.substring(0, length);
      }
      result[field] = value.trim();
    }
    return result;
  }

  validateAdif(adifString) {
    const requiredFields = ['call', 'qso_date', 'time_on', 'eor'];
    const parsedAdif = this.parseAdif(adifString);

    for (const field of requiredFields) {
      if (!Object.prototype.hasOwnProperty.call(parsedAdif, field)) {
        const errorMessage = `Missing required ADIF field: ${field}`;
        this.handleError(errorMessage);
      }
    }

    return parsedAdif;
  }

  // --- NEW METHODS FOR QSO ASSISTANT ---

  /**
   * Look up callsign via Wavelog Private Lookup API.
   * @param {string} callsign - The callsign to lookup
   * @param {string|null} band - The band (e.g. '20m'), if known
   * @param {string|null} mode - The mode as logged in Wavelog (e.g. 'SSB'), if known
   */
  async lookupCallsign(callsign, band = null, mode = null) {
    try {
      this._checkBreaker();
      const baseURL = this.config.wavelogAPI.URL.replace(/\/$/, '');
      const fullURL = `${baseURL}/api/private_lookup`;

      const payload = {
        key: this.config.wavelogAPI.apiKey,
        callsign: callsign,
      };
      if (band) payload.band = band;
      if (mode) payload.mode = mode;

      this.logger.debug(`Looking up callsign: ${callsign}`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), WAVELOG_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(fullURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        throw fetchErr.name === 'AbortError' || fetchErr.type === 'aborted'
          ? new Error('Wavelog request timed out')
          : fetchErr;
      }

      if (!response.ok) {
        this._recordFailure(new Error(`Lookup failed: HTTP ${response.status}`));
        this.logger.warn(`Lookup failed: HTTP ${response.status}`);
        return null;
      }

      const data = await response.json();
      this._recordSuccess();
      // Wavelog reports some failures with HTTP 200, without any status fields
      if (!data || data.status === 'failed' || data.error) {
        this.logger.warn(`Lookup failed: ${data?.reason || data?.error || 'no reason given'}`);
        return null;
      }
      // Without a resolved entity (e.g. /MM) Wavelog still answers "not confirmed".
      // Drop the status so that it is shown as unknown and not as needed.
      if (!(Number(data.dxcc_id) > 0)) {
        delete data.dxcc_confirmed;
        delete data.dxcc_confirmed_on_band;
        delete data.dxcc_confirmed_on_band_mode;
      }
      // Without a band or mode to look up, "not confirmed" says nothing either
      if (!band) delete data.dxcc_confirmed_on_band;
      if (!band || !mode) delete data.dxcc_confirmed_on_band_mode;
      return data;

    } catch (error) {
      this._recordFailure(error);
      this.logger.error(`Error in lookupCallsign: ${error.message}`);
      return null;
    }
  }
/**
   * Converts a Maidenhead Gridsquare to Latitude and Longitude.
   * @param {string} grid - The gridsquare (e.g., "JO67LC").
   * @returns {object|null} - { lat: number, lon: number } or null if invalid.
   */
  gridToLatLon(grid) {
    if (!grid || grid.length < 4) return null;
    
    grid = grid.toUpperCase();
    
    const latChar1 = grid.charCodeAt(1) - 65;
    const lonChar1 = grid.charCodeAt(0) - 65;
    const latChar2 = parseInt(grid.charAt(3));
    const lonChar2 = parseInt(grid.charAt(2));
    
    // Basic calculation for 4-char grid (Center of the square)
    let lat = -90 + (latChar1 * 10) + latChar2 + 0.5;
    let lon = -180 + (lonChar1 * 20) + (lonChar2 * 2) + 1;

    // Refine if 6 chars provided
    if (grid.length >= 6) {
      const latChar3 = grid.charCodeAt(5) - 65;
      const lonChar3 = grid.charCodeAt(4) - 65;
      lat += (latChar3 / 24) - 0.5 + (1.0/48); // Adjust center
      lon += (lonChar3 / 12) - 1 + (1.0/24);   // Adjust center
    }

    return { lat, lon };
  }

  /**
   * Calculates bearing and distance between two points.
   * @param {number} lat1 - Start Latitude
   * @param {number} lon1 - Start Longitude
   * @param {number} lat2 - End Latitude
   * @param {number} lon2 - End Longitude
   */
  calculateBearingDistance(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const toDeg = (rad) => (rad * 180) / Math.PI;
    const R = 6371; // Earth radius in km

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const rLat1 = toRad(lat1);
    const rLat2 = toRad(lat2);

    // Haversine Distance
    const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.sin(dLon/2) * Math.sin(dLon/2) * Math.cos(rLat1) * Math.cos(rLat2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    const distance = Math.round(R * c);

    // Bearing
    const y = Math.sin(dLon) * Math.cos(rLat2);
    const x = Math.cos(rLat1) * Math.sin(rLat2) -
              Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon);
    let bearing = toDeg(Math.atan2(y, x));
    bearing = (bearing + 360) % 360;

    return { bearing: Math.round(bearing), distance: distance };
  }
}

module.exports = WavelogClient;
module.exports.WAVELOG_TIMEOUT_MS = WAVELOG_TIMEOUT_MS;