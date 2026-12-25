'use strict';

const { cleanCallsign, freqToBand } = require('./utils');
const fetch = require('node-fetch'); // Ensure node-fetch is installed and imported
const { WAVELOG_TIMEOUT_MS } = require('./wavelog_client');

// Cached lookups expire so that QSOs logged and confirmations received directly
// in Wavelog, which WFI is never told about, show up on later spots.
const CACHE_TTL_MS = 30 * 60 * 1000;

// Lookups that Wavelog rejects are remembered briefly, so that a wrong setting
// does not cost a request and an error line for every repeated spot.
const FAILED_LOOKUP_TTL_MS = 60 * 1000;

// Usual FT8 dial frequencies in kHz. Signals are spotted up to 3 kHz above them.
const FT8_DIAL_KHZ = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313];

// Dial frequencies in kHz used for FT4, JS8 and FT8 DXpeditions. The mode there
// is digital but not certain, so it must not be taken for SSB or CW.
const OTHER_DIGITAL_DIAL_KHZ = [
  1845, 3567, 3575, 3578, 7047.5, 7056, 7078, 10131, 10140, 14080, 14090, 18095, 18104,
  21091, 21140, 24911, 24919, 28091, 28180, 50318, 50323,
];

const nearDial = (dials, frequencyHz) =>
  dials.some((dial) => frequencyHz >= dial * 1000 && frequencyHz <= (dial + 3) * 1000);

/**
 * AugmentedSpotCache class responsible for managing augmented spots.
 * It handles band determination, Wavelog enrichment, and cache size management.
 */
class AugmentedSpotCache {
  /**
   * Creates an instance of AugmentedSpotCache.
   * @param {number} maxSize - The maximum number of enriched data entries to retain in the cache.
   * @param {object} logger - The logger instance for logging purposes.
   * @param {object} config - The configuration object containing Wavelog API details.
   */
  constructor(maxSize, logger, config, wavelogClient) {
    this.cache = new Map(); // Renamed cache for enriched data only
    this.maxSize = maxSize;
    this.logger = logger;
    this.config = config;
    this.wavelogClient = wavelogClient;

    this.invalidations = 0; // Lets a lookup notice that a QSO was logged while it was in flight

    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.totalSpotsProcessed = 0;

    // Log cache initialization
    this.logger.info(`AugmentedSpotCache initialized with maxSize: ${this.maxSize}`);
  }

  /**
   * Generates a unique identifier for a spot based on callsign, band, and mode.
   * @param {object} spot - The spot object.
   * @returns {string} - The unique identifier.
   */
  generateSpotId(spot) {
    const spotId = `${spot.spotted}-${spot.band}-${spot.mode}`;
    // Log the generated Spot ID
    this.logger.debug(`Generated Spot ID: ${spotId}`);
    return spotId;
  }

  /**
   * Determines the radio band based on frequency in Hertz.
   * @param {number} frequencyHz - The frequency in Hertz.
   * @returns {string} - The determined band.
   */
  qrgToBand(frequencyHz) {
    if (typeof frequencyHz !== 'number' || isNaN(frequencyHz)) {
      this.logger.error(`Invalid frequency: ${frequencyHz}`);
      return 'Unknown';
    }
    return freqToBand(frequencyHz) || 'Unknown';
  }

  /**
   * Finds the modes named in a spot comment, with USB and LSB counted as SSB.
   * AM and FM are left out: in comments they are mostly words ("Good AM", "73 FM").
   * @param {string} message - The spot comment.
   * @returns {Set<string>} - The distinct modes.
   */
  statedModes(message) {
    const words = String(message || '').toUpperCase()
      .match(/\b(CW|FT8|RTTY|SSB|USB|LSB|FT4|JS8|JT65|JT9|[BQ]?PSK\d*|MSK144|Q65|SSTV|DIGI)\b/g) || [];
    return new Set(words.map((word) => (['USB', 'LSB'].includes(word) ? 'SSB' : word)));
  }

  /**
   * Predicts or guesses the mode of operation based on the message content and frequency.
   * CW is the default mode. Other modes are USB, LSB, AM, FM, and DIGU.
   * If "CW" is in the message, it's CW.
   * If the frequency is in the CW-only part of the band, it's CW.
   * If the frequency is in the digital mode part of the band, it's DIGU.
   * If it is an FT8 frequency, or the message reports a digital mode, it's DIGU.
   * LSB is for frequencies below 10 MHz, and USB is for frequencies from 10 MHz and above.
   * @param {string} message - The message content to check for mode.
   * @param {number} frequencyHz - The frequency in Hertz to determine the band.
   * @returns {string} - The predicted mode.
   */
  guessMode(message, frequencyHz) {
    // Check if the message contains "CW"
    // Ensure message is a string before using .includes
    if (typeof message === 'string' && message.includes("CW")) {
      return "CW";
    }

    if (typeof frequencyHz !== 'number' || isNaN(frequencyHz)) {
      this.logger.error(`Invalid frequency: ${frequencyHz}`);
      return 'Unknown';
    }

    // Checked before the CW segments, since some digital dial frequencies lie inside them.
    const stated = this.statedModes(message);
    const statesDigital = stated.size === 1 && !['CW', 'SSB', 'RTTY', 'SSTV'].some((mode) => stated.has(mode));
    const onFt8Dial = nearDial(FT8_DIAL_KHZ, frequencyHz);
    if ((onFt8Dial && stated.size === 0) ||
        (statesDigital && (onFt8Dial || nearDial(OTHER_DIGITAL_DIAL_KHZ, frequencyHz)))) {
      return "DIGU";
    }

    // CW-only segments from the Swedish band plan (in Hz)
    const cwSegments = [
      { band: '160m', start: 1810000, end: 1838000 },  // Example: 160m CW section
      { band: '80m', start: 3500000, end: 3570000 },   // 80m CW
      { band: '40m', start: 7000000, end: 7040000 },   // 40m CW
      { band: '30m', start: 10100000, end: 10130000 }, // 30m CW
      { band: '20m', start: 14000000, end: 14070000 }, // 20m CW
      { band: '17m', start: 18068000, end: 18095000 }, // 17m CW
      { band: '15m', start: 21000000, end: 21070000 }, // 15m CW
      { band: '12m', start: 24890000, end: 24915000 }, // 12m CW
      { band: '10m', start: 28000000, end: 28070000 }  // 10m CW
    ];

    // Check if the frequency falls in a CW-only segment
    for (const segment of cwSegments) {
      if (frequencyHz >= segment.start && frequencyHz <= segment.end) {
        return "CW";
      }
    }

    // Digital mode segments from the Swedish band plan (in Hz)
    const digiSegments = [
      { band: '80m', start: 3580000, end: 3600000 },    // 80m Digital
      { band: '40m', start: 7040000, end: 7050000 },    // 40m Digital
      { band: '30m', start: 10130000, end: 10150000 },  // 30m Digital
      { band: '20m', start: 14070000, end: 14099000 },  // 20m Digital
      { band: '17m', start: 18095000, end: 18110000 },  // 17m Digital
      { band: '15m', start: 21070000, end: 21090000 },  // 15m Digital
      { band: '12m', start: 24915000, end: 24929000 },  // 12m Digital
      { band: '10m', start: 28070000, end: 28120000 }   // 10m Digital
    ];

    // Check if the frequency falls in a digital mode segment
    for (const segment of digiSegments) {
      if (frequencyHz >= segment.start && frequencyHz <= segment.end) {
        return "DIGU";
      }
    }

    // Away from the digital frequencies a mode in the message is mostly chat ("not FT8!").
    // Only trust it alone or in a skimmer report such as "FT8 -12 dB".
    if (statesDigital && /^\s*\w+(\s+[+-]?\d+\s*dB\b.*)?\s*$/i.test(message)) {
      return "DIGU";
    }

    // 60m uses USB by convention, unlike the other bands below 10 MHz
    if (freqToBand(frequencyHz) === '60m') {
      return "USB";
    }

    // If frequency is below 10 MHz, it's LSB; otherwise, it's USB
    if (frequencyHz < 10000000) {
      return "LSB";
    } else {
      return "USB";
    }
  }

  /**
   * Determines the mode to look up in Wavelog, which compares it literally with
   * the logged ADIF mode. The mode from guessMode is meant for the radio and
   * would never match a logged SSB or FT8 QSO.
   * @param {string} message - The spot comment.
   * @param {number} frequencyHz - The frequency in Hertz.
   * @param {string} radioMode - The mode from guessMode.
   * @returns {string|null} - The ADIF mode, or null if it cannot be determined.
   */
  wavelogMode(message, frequencyHz, radioMode) {
    const stated = this.statedModes(message);
    if (stated.has('CW') && radioMode === 'CW') return 'CW';
    if (stated.size > 0) {
      const [mode] = stated;
      // Several modes contradict each other, and the rest are logged under differing names
      return stated.size === 1 && ['CW', 'FT8', 'RTTY', 'SSB'].includes(mode) ? mode : null;
    }
    if (nearDial(OTHER_DIGITAL_DIAL_KHZ, frequencyHz)) return null;
    if (nearDial(FT8_DIAL_KHZ, frequencyHz)) return 'FT8';
    if (radioMode === 'CW') return 'CW';
    if (radioMode === 'USB' || radioMode === 'LSB') return 'SSB';
    return null;
  }

  /**
   * Determines the band and Wavelog mode a slice is set to. Unlike a spot, the
   * slice has a known mode, so only voice and digital settings are ambiguous.
   * @param {object} slice - The slice, with frequency in MHz.
   * @returns {{band: string|null, mode: string|null}} - Null where unknown.
   */
  slotFromSlice(slice) {
    if (!slice || !(slice.frequency > 0)) return { band: null, mode: null };
    const frequencyHz = Math.round(slice.frequency * 1e6);
    const radioMode = String(slice.mode || '').toUpperCase();
    let mode;
    if (['CW', 'RTTY', 'AM', 'FM'].includes(radioMode)) {
      mode = radioMode;
    } else if (radioMode === 'LSB') {
      mode = 'SSB'; // Never used for FT8, unlike USB
    } else {
      mode = this.wavelogMode('', frequencyHz, radioMode);
    }
    return { band: freqToBand(frequencyHz), mode };
  }

  /**
   * Capitalizes the first letter of a string.
   * @param {string} str - The string to capitalize.
   * @returns {string} - The capitalized string.
   */
  toUcWord(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
  }

  /**
   * Enriches the spotted callsign with additional data from Wavelog.
   * @param {string} spotId - The unique Spot ID to use as the cache key.
   * @param {string} call - The callsign to enrich.
   * @param {string} band - The band to look up.
   * @param {string|null} mode - The mode from wavelogMode, null if unknown.
   * @returns {Promise<object|null>} - The enriched spot data or null if the lookup fails.
   */
  async wavelogEnrichSpot(spotId, call, band, mode) {
    try {
      // Clean the callsign before doing the lookup
      const cleanedCallsign = cleanCallsign(call);

      // Indicate enrichment process start
      this.logger.debug(`Enriching callsign: ${cleanedCallsign} for Spot ID: ${spotId}`);

      // Check if enriched data is already in the cache using Spot ID
      const cached = this.cache.get(spotId);
      if (cached && Date.now() - cached.cachedAt < (cached.data ? CACHE_TTL_MS : FAILED_LOOKUP_TTL_MS)) {
        this.logger.debug(`Augmented Spot Data Cache HIT for Spot ID: ${spotId}`);
        this.cacheHits++;
        return cached.data;
      } else {
        this.cache.delete(spotId); // Drop an expired entry; a refresh is then stored as the newest
        this.logger.debug(`Cache MISS for Spot ID: ${spotId}`);
        this.cacheMisses++;
      }

      if (this.wavelogClient && this.wavelogClient.isCircuitOpen()) {
        this.logger.debug(`Skipping Wavelog enrichment for Spot ID: ${spotId} - circuit breaker is open`);
        return null;
      }

      const payload = {
        key: this.config.wavelogAPI.apiKey,
        callsign: cleanedCallsign,
        band: band,
      };
      if (mode) payload.mode = mode;

      // Wavelog treats an empty list as "no stations" and fails the lookup.
      // Leaving the field out makes it use all stations of the user.
      const stationIds = this.config.wavelogAPI.station_location_ids;
      if (Array.isArray(stationIds) && stationIds.length > 0) {
        payload.station_ids = stationIds;
      }

      // Ensure the URL ends without a trailing slash
      const baseURL = this.config.wavelogAPI.URL.replace(/\/$/, '');
      const fullURL = `${baseURL}/api/private_lookup`;

      const invalidationsBefore = this.invalidations;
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
        this.logger.error(`Wavelog enrichment failed for Spot ID: ${spotId} (${cleanedCallsign}): HTTP ${response.status}`);
        this.logger.error(`URL : ${fullURL} Payload: ${JSON.stringify({ ...payload, key: '[REDACTED]' })}`);
        return null;
      }

      const result = await response.json();
      if (!result || typeof result !== 'object') {
        this.logger.error(`Invalid response from Wavelog for Spot ID: ${spotId} (${cleanedCallsign})`);
        return null;
      }

      // Wavelog reports some failures with HTTP 200. Such a reply has no status
      // fields and must not be read as "not worked, not confirmed".
      if (result.status === 'failed' || result.error) {
        this.logger.error(`Wavelog lookup failed for Spot ID: ${spotId} (${cleanedCallsign}): ${result.reason || result.error || 'no reason given'}`);
        this.cache.set(spotId, { data: null, cachedAt: Date.now() });
        this.ensureSizeLimit();
        return null;
      }

      // DXCC status is null (unknown) rather than false when Wavelog could not
      // resolve the entity, or when the band is not one WFI knows. Only an
      // explicit false means "needed".
      const dxccKnown = Number(result.dxcc_id) > 0;
      const dxccStatus = (value, known) => (known && typeof value === 'boolean' ? value : null);
      const bandKnown = dxccKnown && band !== 'Unknown';

      // Get maxDaysConsideredTrue from configuration
      const maxDaysConsideredTrue = this.config.loTW.max_days_lotw_considered_true;

      // Initialize lotwMember
      let lotwMember;

      // Determine if the lotwMember should be true or false
      if (result.lotw_member === false) {
        // When lotw_member is explicitly false
        lotwMember = false;
      } else {
        // Convert lotw_member to a number
        const lotwMemberValue = Number(result.lotw_member);

        // Check if the value is a valid number
        if (!isNaN(lotwMemberValue)) {
          // Set lotwMember based on the value
          if (lotwMemberValue === 0) {
            lotwMember = true;
          } else if (lotwMemberValue > 0 && lotwMemberValue < maxDaysConsideredTrue) {
            lotwMember = true;
          } else {
            lotwMember = false;
          }
        } else {
          // If not a valid number, set to false
          lotwMember = false;
        }
      }

      let returner = {
        bearing: result.bearing || '',                                            // Compass bearing (optional)
        callsign: result.callsign || cleanedCallsign,                             // Callsign
        call_confirmed: result.call_confirmed || false,                           // Whether the callsign has been worked before on any band, any mode (boolean)
        call_confirmed_band: result.call_confirmed_band || false,                 // Whether the callsign has been worked before on actual band, any mode (boolean)
        call_confirmed_band_mode: result.call_confirmed_band_mode || false,       // Whether the callsign has been worked before on actual band and actual mode (boolean)
        call_worked: result.call_worked || false,                                 // Worked before status
        call_worked_band: result.call_worked_band || false,                       // Worked before on band status
        call_worked_band_mode: result.call_worked_band_mode || false,             // Worked before on band and mode status
        cont: result.cont || '',                                                  // The continent (optional)
        dxcc_confirmed: dxccStatus(result.dxcc_confirmed, dxccKnown),             // DXCC confirmed status (boolean, null if unknown)
        dxcc_confirmed_on_band: dxccStatus(result.dxcc_confirmed_on_band, bandKnown), // DXCC confirmed on band (boolean, null if unknown)
        dxcc_confirmed_on_band_mode: dxccStatus(result.dxcc_confirmed_on_band_mode, bandKnown && Boolean(mode)), // DXCC confirmed on band and mode (boolean, null if unknown)
        dxcc_cqz: result.dxcc_cqz || '',                                          // CQ zone for the DXCC entity
        dxcc_id: result.dxcc_id || '',                                            // DXCC ID (empty string if not provided)
        entity: result.dxcc ? this.toUcWord(result.dxcc) : '',                    // DXCC entity (uppercase first letter)
        flag: result.dxcc_flag || '',                                             // Flag emoji or image
        gridsquare: result.gridsquare || '',                                      // Add the gridsquare
        iota_ref: result.iota_ref || '',                                          // IOTA reference (optional)
        lat: result.dxcc_lat || '',                                               // Latitude (empty string if not provided)
        latlng: result.latlng || [],                                              // Latitude and Longitude as array or empty array
        lng: result.dxcc_long || '',                                              // Longitude (empty string if not provided)
        location: result.location || '',                                          // Location (optional)
        lotw_member: lotwMember,                                                  // If active LoTW uploader. Boolean.
        name: result.name || '',                                                  // Add the name (default to empty string if not available)
        qsl_manager: result.qsl_manager || '',                                    // QSL manager (optional)
        state: result.state || '',                                                // State (if available, optional)
        suffix_slash: result.suffix_slash || '',                                  // Suffix after slash e.g. Portable etc
        us_county: result.us_county || '',                                        // US county (if available, optional)
      };
  
      // Log the enriched data
      //console.log(`Enriched data for Spot ID: ${spotId} (${cleanedCallsign}):`, returner);

      // The reply may predate a QSO logged during the lookup, so do not keep it
      if (this.invalidations !== invalidationsBefore) {
        return returner;
      }

      // Cache the enriched data using Spot ID as the key
      this.cache.set(spotId, { data: returner, cachedAt: Date.now() });
      this.logger.debug(`Cached enriched spot for Spot ID: ${spotId}. Current cache size: ${this.cache.size}/${this.maxSize}`);

      // Ensure cache size is within limits
      this.ensureSizeLimit();

      return returner;
    } catch (e) {
      this.logger.error(`Failed to enrich spot data for Spot ID: ${spotId} (${call}) with Wavelog information: ${e.message}`);
      return null;
    }
  }

  /**
   * Processes a new spot by determining its band, enriching it,
   * and managing cache entries.
   * @param {object} spot - The incoming spot object.
   * @returns {Promise<object>} - An object containing the processed spot and its worked-before status.
   */
  async processSpot(spot) {
    try {
      //this.logger.debug(`Processing new spot: ${JSON.stringify(spot)}`);

      this.totalSpotsProcessed++;

      // Assign a default message if it's missing
      spot.message = spot.message || "";

      // Determine the band based on the frequency
      spot.band = this.qrgToBand(spot.frequency * 1000);
      spot.mode = this.guessMode(spot.message, spot.frequency * 1000);

      // Generate a unique spot ID
      const spotId = this.generateSpotId(spot);
      spot.id = spotId;

      // Enrich the spotted callsign using the Spot ID
      // The cache key uses the looked up mode: FT8 and SSB spots can share a radio mode
      const lookupMode = this.wavelogMode(spot.message, spot.frequency * 1000, spot.mode);
      spot.wavelog_mode = lookupMode;
      const cacheKey = `${spot.spotted}-${spot.band}-${lookupMode}`;
      spot.wavelog_augmented_data = await this.wavelogEnrichSpot(cacheKey, spot.spotted, spot.band, lookupMode);

      // Clean the spotter's callsign without enrichment
      spot.dxcc_spotter = cleanCallsign(spot.spotter);

      // Log whether enriched data was retrieved from cache or fetched anew
      if (spot.wavelog_augmented_data) {
        this.logger.debug(`Enriched data applied to spot with Spot ID: ${spotId}`);
      } else {
        this.logger.debug(`No enriched data available for spot with Spot ID: ${spotId}`);
      }

      // Return the processed spot
      return spot;
    } catch (error) {
      this.logger.error(`Error in processing spot: ${error.message}`);
      throw error;
    }
  }

  /**
   * Ensures the cache does not exceed the maximum size.
   * Removes the oldest entry if necessary.
   */
  ensureSizeLimit() {
    while (this.cache.size > this.maxSize) {
      // Remove the oldest entry
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
      this.logger.debug(`Cache size exceeded. Removed oldest enriched data with Spot ID: ${firstKey}. Current cache size: ${this.cache.size}/${this.maxSize}`);
    }
  }

  /**
   * Retrieves all enriched data from the cache.
   * @returns {Array} - An array of enriched spot data objects.
   */
  getAllEnrichedData() {
    return Array.from(this.cache.values(), (entry) => entry.data).filter(Boolean);
  }

  /**
   * Removes all cached entries for a callsign, on every band and mode. Called
   * after a QSO is logged so the next spot gets a fresh worked status.
   * @param {string} call - The callsign that was logged.
   */
  invalidateCallsign(call) {
    if (!call) return;
    this.invalidations++;
    const prefix = `${call.toUpperCase()}-`;
    for (const spotId of this.cache.keys()) {
      if (spotId.toUpperCase().startsWith(prefix)) {
        this.cache.delete(spotId);
      }
    }
  }

  /**
   * Clears the cache.
   */
  clear() {
    this.cache.clear();
    this.logger.info('AugmentedSpotCache has been cleared.');
  }

  /**
   * Returns the health status of the AugmentedSpotCache.
   * @returns {object} - An object containing cache statistics.
   */
  getHealthStatus() {
    const totalCacheAccesses = this.cacheHits + this.cacheMisses;
    const hitRate = totalCacheAccesses > 0 ? (this.cacheHits / totalCacheAccesses) * 100 : 0;
    const cacheSize = this.cache.size;
    const threshold = Math.min(this.maxSize / 2, 250);  // Threshold for "Building" status

    // Determine cache health status
    let isHealthy = 'Building';
    if (cacheSize >= threshold) {
      isHealthy = hitRate > 10 ? 'Healthy' : 'Unhealthy';
    }

    // Return the cache health statistics
    return {
      cacheSize,
      maxSize: this.maxSize,
      totalSpotsProcessed: this.totalSpotsProcessed,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cacheHitRate: `${hitRate.toFixed(2)}%`,
      isHealthy
    };
  }


}

module.exports = AugmentedSpotCache;
