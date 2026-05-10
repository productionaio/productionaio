/**
 * src/secrets.example.js — template for src/secrets.js
 *
 * Copy this file to src/secrets.js and fill in the values. src/secrets.js
 * is .gitignored; it must NEVER be committed.
 *
 * In CI, the release workflow writes src/secrets.js automatically from
 * a GitHub Actions repository secret (PAIO_RELAY_TOKEN). Local development
 * is the only context that should ever create this file by hand.
 */

module.exports = {
    // 64-char hex relay shared secret (matches the VPS RELAY_SECRET env var)
    RELAY_TOKEN: 'PUT_YOUR_RELAY_TOKEN_HERE',
};
