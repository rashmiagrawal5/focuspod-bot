// ttlock-integration.js - Production TTLock integration for FocusPod

const axios = require('axios');
require('dotenv').config();

const { DateTime } = require("luxon");
const { logError, getTTLockTokens } = require('./sheets');

// Import date utilities for consistency
const { toSheetFormat, fromSheetFormat, getISTTime, convertToTimestamp } = require('./date-utils');

// TTLock API Configuration
const TTLOCK_API_BASE = 'https://euapi.ttlock.com'; // Your working region
const CLIENT_ID = process.env.TTLOCK_CLIENT_ID;

// Token is loaded from Google Sheets, which is the source of truth: the
// auto-refresh writes there, and nothing ever writes back to Railway.
// TOKEN_CACHE_TTL_MS bounds how long a running process can keep serving a token
// that has since been rotated in the sheet - Railway containers run for weeks
// between deploys, so an un-expiring cache would go stale mid-lifetime.
let ACCESS_TOKEN = null;
let REFRESH_TOKEN = null;
let TOKEN_LOADED_AT = 0;

// Re-read the sheet at most hourly. Overridable so the staleness window can be
// tuned without a code change, and so tests can exercise the expiry branch.
const TOKEN_CACHE_TTL_MS = Number(process.env.TTLOCK_TOKEN_CACHE_TTL_MS) || 60 * 60 * 1000;
const SHEET_READ_ATTEMPTS = 2;
const SHEET_RETRY_DELAY_MS = 750;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Drop the cache so the next call re-reads the sheet. Called after a refresh
// writes a new token, so a long-lived process picks it up without a redeploy.
function clearTokenCache() {
  ACCESS_TOKEN = null;
  REFRESH_TOKEN = null;
  TOKEN_LOADED_AT = 0;
  console.log('🧹 TTLock token cache cleared - next call will re-read the sheet');
}

// Read the sheet, retrying transient failures. A single Sheets read that gets
// throttled (60 reads/min/user) used to be enough to fail a whole booking.
async function readTokensFromSheet() {
  for (let attempt = 1; attempt <= SHEET_READ_ATTEMPTS; attempt++) {
    try {
      const tokens = await getTTLockTokens();
      if (tokens && tokens.accessToken) return tokens;
      console.log(`⚠️  Sheet returned no TTLock token (attempt ${attempt}/${SHEET_READ_ATTEMPTS})`);
    } catch (error) {
      console.log(`⚠️  Sheet read failed (attempt ${attempt}/${SHEET_READ_ATTEMPTS}):`, error.message);
    }
    if (attempt < SHEET_READ_ATTEMPTS) await sleep(SHEET_RETRY_DELAY_MS);
  }
  return null;
}

// Resolve a usable token, in descending order of trustworthiness:
//   1. the cached value, while still inside its TTL
//   2. the sheet - source of truth, kept current by the auto-refresh
//   3. the last token that actually worked, even if the TTL has lapsed
//   4. env vars - an emergency snapshot only; nothing keeps these up to date
async function loadTTLockTokens() {
  if (ACCESS_TOKEN && (Date.now() - TOKEN_LOADED_AT) < TOKEN_CACHE_TTL_MS) {
    return { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN };
  }

  const tokens = await readTokensFromSheet();

  if (tokens) {
    const rotated = ACCESS_TOKEN && ACCESS_TOKEN !== tokens.accessToken;
    ACCESS_TOKEN = tokens.accessToken;
    REFRESH_TOKEN = tokens.refreshToken;
    TOKEN_LOADED_AT = Date.now();
    console.log(rotated
      ? '🔄 TTLock token rotated - picked up the new value from the sheet'
      : '✅ TTLock tokens loaded from Google Sheets');
    return { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN };
  }

  // Sheet unavailable. Keep using the last token that actually worked rather
  // than falling through to a snapshot that nothing keeps current.
  if (ACCESS_TOKEN) {
    console.log('⚠️  Sheet unreachable - reusing last known-good TTLock token');
    return { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN };
  }

  if (process.env.TTLOCK_ACCESS_TOKEN) {
    console.log('📝 Sheet unreachable and nothing cached - using env var snapshot');
    ACCESS_TOKEN = process.env.TTLOCK_ACCESS_TOKEN;
    REFRESH_TOKEN = process.env.TTLOCK_REFRESH_TOKEN || null;
    TOKEN_LOADED_AT = Date.now();
    return { accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN };
  }

  console.error('❌ No TTLock access token available from sheet, cache, or env');
  return { accessToken: null, refreshToken: null };
}

// Fallback API regions if primary fails
const FALLBACK_REGIONS = [
  'https://api.ttlock.com',
  'https://api.sciener.com'
];

// Helper function to make TTLock API calls with fallback
async function makeTTLockRequest(endpoint, data = {}, retries = 2) {
  // Ensure tokens are loaded
  const { accessToken } = await loadTTLockTokens();

  // Without a token every region rejects the call before it reaches the lock.
  // Fail fast with a message that names the cause, instead of spending three
  // round-trips to arrive at a generic "all regions failed".
  if (!accessToken) {
    const error = 'No TTLock access token available (sheet, cache and env all empty)';
    console.error(`❌ ${error}`);
    logError('TTLock', '', `${endpoint}: ${error}`);
    return { success: false, error, errcode: null };
  }

  const payload = {
    clientId: CLIENT_ID,
    accessToken,
    date: Date.now(),
    ...data
  };

  console.log(`🔐 TTLock API Call: ${endpoint}`);
  console.log(`📤 Request data:`, { ...payload, accessToken: '[HIDDEN]' });

  // Try primary region first, then fallbacks
  const regionsToTry = [TTLOCK_API_BASE, ...FALLBACK_REGIONS];

  // Collect each region's real reason. The previous version discarded these and
  // logged only "All regions failed", which made an expired token, a missing
  // token and a bad lock id indistinguishable in the error sheet.
  const failures = [];
  let lastErrcode = null;

  for (const apiBase of regionsToTry) {
    try {
      const response = await axios.post(`${apiBase}${endpoint}`, payload, {
        timeout: 15000,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      console.log(`📥 TTLock Response from ${apiBase}:`, response.data);

      if (response.data.errcode === 0 || !response.data.errcode) {
        console.log(`✅ TTLock API Success via ${apiBase}`);
        return { success: true, data: response.data, region: apiBase };
      }

      const { errcode, errmsg } = response.data;
      lastErrcode = errcode;
      console.log(`⚠️ TTLock API Error from ${apiBase}: [${errcode}] ${errmsg}`);
      failures.push(`${apiBase} [${errcode}] ${errmsg}`);

      // 10003 is "invalid token" - an account-wide rejection, so the other
      // regions would refuse the same token. Drop the cache so the next call
      // re-reads the sheet (this self-heals a token rotated mid-process), and
      // stop trying regions that cannot possibly succeed.
      if (errcode === 10003) {
        console.log('🔑 Token rejected - clearing cache so the next call re-reads the sheet');
        clearTokenCache();
        break;
      }
    } catch (error) {
      console.error(`❌ TTLock Request Failed for ${apiBase}:`, error.message);
      failures.push(`${apiBase} request failed: ${error.message}`);
    }
  }

  // All regions failed
  const detail = failures.join(' | ') || 'no response from any region';
  logError('TTLock', '', `${endpoint} failed - ${detail}`);
  return {
    success: false,
    error: detail,
    errcode: lastErrcode,
    regions_tried: regionsToTry
  };
}

// Generate random timed passcode for booking (YOUR WORKING METHOD)
async function generateBookingPIN(lockId, startTime, endTime, bookingId, bookingDate = null) {
  console.log(`🎲 Generating random PIN for booking: ${bookingId}`);
  console.log(`🔒 Lock ID: ${lockId}`);
  console.log(`⏰ Duration: ${startTime} - ${endTime}`);
  console.log(`📅 Received booking date: "${bookingDate}"`);
  
 // FIXED: Properly convert the booking date using IST
let targetDate;
 
if (bookingDate) {
  // Convert from sheet format to Date object
  targetDate = fromSheetFormat(bookingDate);
  
  // If conversion failed, try direct parsing
  if (!targetDate || !targetDate.isValid) {
  console.log(`⚠️ Sheet format conversion failed, trying direct parsing...`);
  targetDate = DateTime.fromJSDate(new Date(bookingDate), { zone: "Asia/Kolkata" });
}
  
  // Final fallback to IST today
  if (!targetDate || !targetDate.isValid) {
  console.log(`❌ All date parsing failed for "${bookingDate}", using IST today`);
  targetDate = getISTTime();
}
} else {
  console.log(`📅 No booking date provided, using IST today`);
  targetDate = getISTTime();
}
// Always work with sheet-format string for date-utils
const targetDateSheet = toSheetFormat(targetDate);

console.log(`📅 Final target date (sheet format): ${targetDateSheet}`);

// Convert times to TTLock format (timestamps in milliseconds)
const startTimestamp = convertToTimestamp(startTime, targetDateSheet);
const endTimestamp = convertToTimestamp(endTime, targetDateSheet);
 
  console.log(`🕐 Start timestamp: ${startTimestamp} (${new Date(startTimestamp)})`);
  console.log(`🕐 End timestamp: ${endTimestamp} (${new Date(endTimestamp)})`);
  
  const result = await makeTTLockRequest('/v3/keyboardPwd/get', {
    lockId: parseInt(lockId),
    keyboardPwdVersion: 4,
    keyboardPwdType: 3, // Timed passcode
    startDate: startTimestamp,
    endDate: endTimestamp
  });

  if (result.success) {
    const generatedPIN = result.data.keyboardPwd;
    const keyboardPwdId = result.data.keyboardPwdId;
    
    console.log(`✅ Random PIN generated successfully for ${bookingId}`);
    console.log(`🔢 Generated PIN: ${generatedPIN}`);
    console.log(`🆔 Keyboard PWD ID: ${keyboardPwdId}`);
    
    return {
      success: true,
      pin: generatedPIN,
      keyboardPwdId: keyboardPwdId,
      message: 'Random booking PIN generated successfully',
      validFrom: new Date(startTimestamp),
      validUntil: new Date(endTimestamp)
    };
  }

  console.error(`❌ Failed to generate PIN for ${bookingId}:`, result.error);
  logError('TTLock', '', `PIN generation failed for ${bookingId}: ${result.error}`);
  return {
    success: false,
    error: result.error || 'Failed to generate random PIN'
  };
}

// Get default PIN from Society_Pod sheet for fallback
async function getDefaultPIN(lockId) {
  try {
    const { google } = require('googleapis');
    const path = require('path');

    // FIXED: Handle both local and Railway deployment
let auth;
if (process.env.GOOGLE_CREDENTIALS) {
  // Production: Use environment variable
  auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_CREDENTIALS),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
} else {
  // Development: Use local file
  auth = new google.auth.GoogleAuth({
    keyFile: path.join(__dirname, 'credentials.json'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
}

    const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });
    const SPREADSHEET_ID = '1TOQ9QT2zYj7uH0Y32OIHDY-iUC0gvYMRnLNJLaYhfwY';

    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: SPREADSHEET_ID,
      range: 'Society_Pod!A2:G', // Include DefaultLockPin column
    });

    const rows = res.data.values || [];
    
    for (const row of rows) {
      const [societyId, societyName, podId, podName, podAddress, lockDeviceId, defaultLockPin] = row;
      
      if (lockDeviceId && lockDeviceId === lockId.toString()) {
        console.log(`🔍 Found default PIN for lock ${lockId}: ${defaultLockPin}`);
        return defaultLockPin;
      }
    }

    console.log(`⚠️ No default PIN found for lock ${lockId}`);
    return null;

  } catch (error) {
    console.error('❌ Error getting default PIN:', error);
    return null;
  }
}

// Main function to handle booking lock access
async function handleBookingLockAccess(bookingData) {
  const {
    lockId,
    startTime,
    endTime,
    bookingId,
    societyName,
    bookingDate,
    podId
  } = bookingData;

  console.log(`🎯 Processing lock access for booking: ${bookingId}`);
  console.log(`🔒 Lock ID: ${lockId}, Pod: ${podId}, Time: ${startTime}-${endTime}`);

  try {
    // Generate random timed PIN
    const pinResult = await generateBookingPIN(lockId, startTime, endTime, bookingId, bookingDate);

    if (pinResult.success) {
      return {
        success: true,
        pin: pinResult.pin,
        keyboardPwdId: pinResult.keyboardPwdId,
        pinStatus: 'active',
        message: `Access PIN generated: ${pinResult.pin}`,
        validFrom: pinResult.validFrom,
        validUntil: pinResult.validUntil,
        fallback: false
      };
    } else {
      // TTLock failed - use default PIN as fallback
      console.log(`⚠️ TTLock PIN generation failed for ${bookingId}, using fallback`);
      
      const defaultPIN = await getDefaultPIN(lockId);
      
      if (defaultPIN) {
        return {
          success: true,
          pin: defaultPIN,
          keyboardPwdId: null,
          pinStatus: 'fallback_default',
          message: `Using default PIN: ${defaultPIN}`,
          fallback: true,
          fallbackReason: pinResult.error
        };
      } else {
        return {
          success: false,
          pin: null,
          keyboardPwdId: null,
          pinStatus: 'failed',
          message: 'Lock access will be manually configured',
          fallback: true,
          error: pinResult.error
        };
      }
    }

  } catch (error) {
    console.error(`❌ Error handling booking lock access:`, error);
    logError('TTLock', '', `Lock access failed: ${error.message}`);
    
    // Final fallback - try to get default PIN
    const defaultPIN = await getDefaultPIN(lockId);
    
    return {
      success: defaultPIN ? true : false,
      pin: defaultPIN,
      keyboardPwdId: null,
      pinStatus: defaultPIN ? 'fallback_default' : 'failed',
      message: defaultPIN ? 
        `Using default PIN: ${defaultPIN}` : 
        'Booking confirmed - lock access will be manually configured',
      fallback: true,
      error: error.message
    };
  }
}


// Test TTLock connection
async function testTTLockConnection() {
  console.log('🧪 Testing TTLock API connection...');

  // Tokens load lazily, so resolve them before judging whether we have any.
  // This used to test the module-level ACCESS_TOKEN directly, which is null
  // until some other call populates it - as the first call it always reported
  // "missing credentials" even when the sheet held a perfectly good token.
  const { accessToken } = await loadTTLockTokens();

  if (!CLIENT_ID || !accessToken) {
    return {
      success: false,
      error: !CLIENT_ID
        ? 'Missing TTLOCK_CLIENT_ID'
        : 'No TTLock access token available (sheet, cache and env all empty)'
    };
  }

  try {
    const result = await makeTTLockRequest('/v3/lock/list', {
      pageNo: 1,
      pageSize: 20
    });

    if (result.success) {
      console.log(`✅ TTLock API connection successful via ${result.region}!`);
      console.log(`🔒 Found ${result.data.list?.length || 0} locks`);
      
      return {
        success: true,
        message: 'TTLock API connection successful',
        locks: result.data.list || [],
        region: result.region
      };
    } else {
      return {
        success: false,
        error: result.error
      };
    }

  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

// List all current PINs on a lock (for debugging)
async function listLockPINs(lockId) {
  console.log(`📋 Listing all PINs for lock: ${lockId}`);
  
  const result = await makeTTLockRequest('/v3/lock/listKeyboardPwd', {
    lockId: parseInt(lockId),
    pageNo: 1,
    pageSize: 50
  });

  if (result.success) {
    return {
      success: true,
      pins: result.data.list || []
    };
  }

  return {
    success: false,
    error: result.error || 'Failed to list lock PINs'
  };
}

// Initialize lock verification (optional)
async function verifyLockAccess(lockId) {
  console.log(`🔍 Verifying lock access: ${lockId}`);

  try {
    const result = await makeTTLockRequest('/v3/lock/detail', {
      lockId: parseInt(lockId)
    });

    if (result.success) {
      const lock = result.data;
      return {
        success: true,
        lockInfo: {
          name: lock.lockName,
          battery: lock.electricQuantity,
          status: lock.lockSound ? 'online' : 'unknown',
          mac: lock.lockMac
        }
      };
    }

    return {
      success: false,
      error: result.error
    };

  } catch (error) {
    return {
      success: false,
      error: error.message
    };
  }
}

module.exports = {
  handleBookingLockAccess,
  generateBookingPIN,
  getDefaultPIN,
  testTTLockConnection,
  listLockPINs,
  verifyLockAccess,
  clearTokenCache
};