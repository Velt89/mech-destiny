'use strict';
/**
 * Mech Destiny — identity gate for state-changing endpoints.
 *
 * A Pi uid in a request body is a CLAIM, not proof. Before this gate, every
 * game endpoint trusted body.uid, so anyone who learned a uid (the public
 * leaderboard printed them) could check in, battle, surrender, merge, forge
 * and shop-list as that user with no credentials at all.
 *
 * Rules:
 *   - Guest preview uids ("guest-…", minted in the browser's localStorage)
 *     are allowed where allowGuest is true. A guest uid is a bearer secret:
 *     it is never printed by any public endpoint (leaderboard strips uids
 *     and excludes guests), so knowing one means owning that browser.
 *   - Any other uid must present the Pi access token from Pi.authenticate;
 *     the server verifies it against the Platform API /me and requires the
 *     verified uid to equal body.uid. Fails closed (401) otherwise.
 *   - Payment endpoints pass allowGuest:false — Pi payments need a real,
 *     verified Pi identity; a guest can never pay or be granted draws.
 */
const { sendJson } = require('./http');
const pi = require('./pi');

function isGuestUid(uid) {
  return typeof uid === 'string' && uid.startsWith('guest-');
}

/**
 * Returns true when the request may act as body.uid; otherwise sends the
 * error response (400/401/502) and returns false.
 */
async function requireIdentity(res, body, { allowGuest = true } = {}) {
  if (!body.uid || typeof body.uid !== 'string') {
    sendJson(res, 400, { error: 'uid is required' });
    return false;
  }
  if (isGuestUid(body.uid)) {
    if (allowGuest) return true;
    sendJson(res, 401, { error: 'guest preview cannot do this — sign in with Pi first' });
    return false;
  }
  let verified;
  try {
    verified = await pi.verifyAccessToken(body.accessToken);
  } catch (e) {
    sendJson(res, 502, { error: `Pi identity verification failed: ${e.message}` });
    return false;
  }
  if (!verified.verified) {
    sendJson(res, 401, { error: 'Pi identity not verified — sign in with Pi and retry' });
    return false;
  }
  if (verified.uid !== body.uid) {
    sendJson(res, 401, { error: 'access token does not match uid' });
    return false;
  }
  return true;
}

module.exports = { requireIdentity, isGuestUid };
