const { createHash } = require('node:crypto');
function validCategory(value) { return value === 'NORMAL' || value === 'PRIORITARIA'; }
function requestHash(postoId, categoria) {
  return createHash('sha256').update(JSON.stringify({posto_id: Number(postoId), categoria})).digest('hex');
}
function estimateMinutes(ahead, activeDesks, avgMinutes) {
  if (!Number.isInteger(activeDesks) || activeDesks < 1) return null;
  return Math.ceil((Math.max(0, ahead) * avgMinutes) / activeDesks);
}
function samePosto(token, postoId) { return token && token.role === 'ATENDENTE' && token.posto_id === Number(postoId); }
// Recuo exponencial com "full jitter": espera aleatória entre metade e o total de base*2^tentativa, até o limite.
// O jitter evita que várias réplicas reconectem no mesmo instante (efeito manada).
function backoffMs(attempt, baseMs = 500, maxMs = 8000, random = Math.random) {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}
module.exports = { validCategory, requestHash, estimateMinutes, samePosto, backoffMs };
