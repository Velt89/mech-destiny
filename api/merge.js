'use strict';
const { sendJson, readJsonBody, methodNotAllowed } = require('./_lib/http');
const store = require('./_lib/store');
const { requireIdentity } = require('./_lib/auth');

/**
 * POST /api/merge — merge 2 identical parts into 1 part, one rarity up.
 * Body: { uid, username?, partIds: [id, id], mergeId }
 * mergeId is an idempotency key: replaying it is rejected. Merge caps at
 * Legendary — Legendary/Ethereal cannot merge (Ethereal is forged, never merged).
 */
module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const body = await readJsonBody(req);
  if (body._parseError) return sendJson(res, 400, { error: 'invalid JSON body' });
  if (!body.uid) return sendJson(res, 400, { error: 'uid is required' });
  if (!(await requireIdentity(res, body))) return;
  if (!(await store.requireLoad(res))) return;
  const result = store.mergeParts(body.uid, body.username, { partIds: body.partIds, mergeId: body.mergeId });
  if (!(await store.requireSave(res))) return;
  if (result.error) return sendJson(res, 400, result);
  sendJson(res, 200, result);
};
